// Works out which sensor recorded the heart rate of an activity, and whether it kept working.
//
// The original FIT file is the only place that names the sensor: device_info (message 23) lists the
// devices that were connected while recording. intervals.icu does not expose this in its JSON.

export type FitDevice = {
  index: number | null;
  deviceType: number | null;
  sourceType: number | null;
  manufacturer: number | null;
  product: number | null;
  productName: string | null;
  batteryStatus: number | null;
};

const DEVICE_INFO = 23;
const SOURCE = { antplus: 1, bluetoothLowEnergy: 3, local: 5 };
const ANTPLUS_HEART_RATE = 120;
const BLE_HEART_RATE = 1;
const LOCAL_WRIST_HR = 10;
const BATTERY = [null, "new", "good", "ok", "low", "critical", "charging", null];

type Field = { num: number; size: number };
type Definition = { global: number; little: boolean; fields: Field[]; size: number };

/** Reads only the device_info messages; everything else is skipped by size. Throws if this is not a valid FIT file. */
export function readFitDevices(bytes: Uint8Array): FitDevice[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const devices: FitDevice[] = [];
  let start = 0;

  // A FIT file may hold several FIT files back to back.
  while (start < bytes.length) {
    const headerSize = bytes[start];
    if (headerSize < 12 || start + headerSize > bytes.length || ascii(bytes, start + 8, 4) !== ".FIT") {
      if (start > 0) break;
      throw new Error("not a FIT file");
    }
    const end = start + headerSize + view.getUint32(start + 4, true);
    if (end > bytes.length) throw new Error("FIT file is cut off");

    const definitions: (Definition | undefined)[] = [];
    let pos = start + headerSize;
    while (pos < end) {
      const header = bytes[pos++];
      const compressed = (header & 0x80) !== 0;
      if (!compressed && header & 0x40) {
        const little = bytes[pos + 1] === 0;
        const global = view.getUint16(pos + 2, little);
        const count = bytes[pos + 4];
        pos += 5;
        const fields: Field[] = [];
        let size = 0;
        for (let i = 0; i < count; i++, pos += 3) {
          fields.push({ num: bytes[pos], size: bytes[pos + 1] });
          size += bytes[pos + 1];
        }
        if (header & 0x20) {
          const devCount = bytes[pos++];
          for (let i = 0; i < devCount; i++, pos += 3) size += bytes[pos + 1];
        }
        definitions[header & 0x0f] = { global, little, fields, size };
        continue;
      }
      const def = definitions[compressed ? (header >> 5) & 0x03 : header & 0x0f];
      if (!def) throw new Error("FIT file is damaged");
      if (def.global === DEVICE_INFO) devices.push(readDevice(bytes, view, pos, def));
      pos += def.size;
    }
    start = end + 2; // file CRC
  }
  return devices;
}

function readDevice(bytes: Uint8Array, view: DataView, pos: number, def: Definition): FitDevice {
  const at = new Map<number, { pos: number; size: number }>();
  for (const f of def.fields) {
    at.set(f.num, { pos, size: f.size });
    pos += f.size;
  }
  const u8 = (num: number) => {
    const f = at.get(num);
    return f && bytes[f.pos] !== 0xff ? bytes[f.pos] : null;
  };
  const u16 = (num: number) => {
    const f = at.get(num);
    if (!f || f.size < 2) return null;
    const v = view.getUint16(f.pos, def.little);
    return v === 0xffff ? null : v;
  };
  const name = at.get(27);
  return {
    index: u8(0),
    deviceType: u8(1),
    manufacturer: u16(2),
    product: u16(4),
    batteryStatus: u8(11),
    sourceType: u8(25),
    productName: name ? ascii(bytes, name.pos, name.size) || null : null,
  };
}

function ascii(bytes: Uint8Array, pos: number, length: number) {
  let s = "";
  for (let i = pos; i < pos + length && bytes[i]; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

function isExternalHeartRate(d: FitDevice) {
  if (d.sourceType === SOURCE.bluetoothLowEnergy) return d.deviceType === BLE_HEART_RATE;
  // Some files leave source_type out; 120 only exists as an ANT+ device type.
  return d.deviceType === ANTPLUS_HEART_RATE && (d.sourceType === SOURCE.antplus || d.sourceType === null);
}

/** intervals.icu returns the original file, gzipped or not. */
export async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes as any]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

type Samples = Record<string, (number | null)[]>;

/** Share of recorded time with a value, and the longest stretch without one. Pauses (steps over 10 s) do not count. */
function coverage(time: (number | null)[], values: (number | null)[] | undefined) {
  if (!values?.length) return null;
  let total = 0;
  let present = 0;
  let gap = 0;
  let longestGap = 0;
  let same = 0;
  let longestSame = 0;
  for (let i = 1; i < time.length; i++) {
    const dt = Number(time[i]) - Number(time[i - 1]);
    if (!(dt > 0 && dt <= 10)) {
      gap = same = 0;
      continue;
    }
    total += dt;
    if (Number(values[i] ?? 0) > 0) {
      present += dt;
      gap = 0;
      same = values[i] === values[i - 1] ? same + dt : 0;
    } else {
      gap += dt;
      same = 0;
    }
    longestGap = Math.max(longestGap, gap);
    longestSame = Math.max(longestSame, same);
  }
  if (!total) return null;
  return { pct: Math.round((present / total) * 1000) / 10, longestGap, longestSame };
}

export function assessHeartRateSource(input: { devices: FitDevice[] | null; fileError?: string | null; streams: Samples }) {
  const { devices, streams } = input;
  const time = streams.time ?? [];
  const hr = coverage(time, streams.heartrate);
  const respiration = coverage(time, streams.respiration);
  const hasRespiration = (respiration?.pct ?? 0) > 0;

  // The same sensor is listed more than once (start and end of the file); later entries may add details.
  const strap = (devices ?? []).filter(isExternalHeartRate).reduce<FitDevice | null>((a, d) => {
    if (!a) return d;
    const merged = { ...a };
    for (const k of Object.keys(d) as (keyof FitDevice)[]) if (d[k] != null) (merged as any)[k] = d[k];
    return merged;
  }, null);

  const reasons: string[] = [];
  let connected: "yes" | "probably" | "no" | "unknown";
  if (strap) {
    connected = "yes";
    reasons.push("The FIT file lists an external heart rate sensor.");
  } else if (hasRespiration) {
    connected = "probably";
    reasons.push("Respiration was recorded, which usually needs a chest strap, but the FIT file does not confirm a sensor.");
  } else if (devices?.length) {
    connected = "no";
    reasons.push("The FIT file lists no external heart rate sensor and there is no respiration data.");
  } else {
    connected = "unknown";
    reasons.push("The FIT file gave no device list and there is no respiration data. That does not prove the strap was off.");
  }
  if (input.fileError) reasons.push(`FIT file not read: ${input.fileError}`);

  let worked: "yes" | "partly" | "no" | "unknown" = "unknown";
  if (connected === "no") {
    worked = "no";
  } else if (connected !== "unknown") {
    const problems: string[] = [];
    if (!hr || hr.pct === 0) {
      worked = "no";
      reasons.push("No heart rate was recorded.");
    } else {
      if (hr.pct < 95) problems.push(`Heart rate is present for only ${hr.pct}% of the time.`);
      if (hr.longestGap > 30) problems.push(`Heart rate is missing for ${hr.longestGap} s in a row.`);
      if (hr.longestSame >= 120) problems.push(`Heart rate is frozen on one value for ${hr.longestSame} s.`);
      if (hasRespiration && respiration!.pct < 80) {
        problems.push(`Respiration is present for only ${respiration!.pct}% of the time, so the strap may have dropped out.`);
      }
      worked = problems.length ? "partly" : "yes";
      reasons.push(...(problems.length ? problems : ["Heart rate is complete, without long gaps or frozen values."]));
      if (!hasRespiration) {
        reasons.push("Without respiration data a silent switch to the wrist sensor during the activity cannot be ruled out.");
      }
    }
  }

  return {
    strap_connected: connected,
    strap_worked: worked,
    reasons,
    sensor: strap && {
      connection: strap.sourceType === SOURCE.bluetoothLowEnergy ? "bluetooth" : "ant+",
      name: strap.productName,
      manufacturer_id: strap.manufacturer,
      product_id: strap.product,
      battery: BATTERY[strap.batteryStatus ?? 0] ?? null,
    },
    wrist_sensor_listed: devices ? devices.some((d) => d.sourceType === SOURCE.local && d.deviceType === LOCAL_WRIST_HR) : null,
    fit_file_read: devices !== null,
    heart_rate: hr && { present_pct: hr.pct, longest_gap_s: hr.longestGap, longest_same_value_s: hr.longestSame },
    respiration: respiration && { present_pct: respiration.pct, longest_gap_s: respiration.longestGap },
  };
}
