import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { assessHeartRateSource, gunzipIfNeeded, readFitDevices } from "../src/heartRateSource.ts";

type Device = { index: number; type: number; source: number; name?: string; battery?: number };

const def = (local: number, global: number, fields: number[][], big = false, dev: number[][] = []) => [
  0x40 | local | (dev.length ? 0x20 : 0), 0, big ? 1 : 0,
  ...(big ? [global >> 8, global & 255] : [global & 255, global >> 8]),
  fields.length, ...fields.flat(), ...(dev.length ? [dev.length, ...dev.flat()] : []),
];

function fit(devices: Device[], { big = false } = {}) {
  const u16 = (v: number) => (big ? [v >> 8, v & 255] : [v & 255, v >> 8]);
  const body = [
    // record message with a developer field, once normal and once with a compressed timestamp header
    ...def(1, 20, [[3, 1, 2]], false, [[0, 2, 0]]), 1, 140, 9, 9, 0x80 | (1 << 5) | 3, 141, 9, 9,
    ...def(0, 23, [[0, 1, 2], [1, 1, 2], [2, 2, 0x84], [4, 2, 0x84], [11, 1, 2], [25, 1, 0], [27, 8, 7]], big),
  ];
  for (const d of devices) {
    const name = [...(d.name ?? "").padEnd(8, "\0")].map((c) => c.charCodeAt(0));
    body.push(0, d.index, d.type, ...u16(1), ...u16(500), d.battery ?? 255, d.source, ...name);
  }
  const n = body.length;
  return new Uint8Array([14, 0x20, 0, 0, n & 255, n >> 8, 0, 0, 0x2e, 0x46, 0x49, 0x54, 0, 0, ...body, 0, 0]);
}

const WRIST = { index: 1, type: 10, source: 5 };
const ANT = { index: 2, type: 120, source: 1, name: "HRM" };
const time = Array.from({ length: 1000 }, (_, i) => i);
const heartrate = time.map((i) => 140 + (i % 5));
const good = { time, heartrate, respiration: time.map(() => 30) };
const assess = (devices: Device[] | null, streams: any) =>
  assessHeartRateSource({ devices: devices && readFitDevices(fit(devices)), streams });

test("reads ANT+ strap, in both byte orders and gzipped", async () => {
  for (const big of [false, true]) {
    const devices = readFitDevices(await gunzipIfNeeded(new Uint8Array(gzipSync(fit([WRIST, ANT], { big })))));
    assert.equal(devices.length, 2);
    assert.deepEqual([devices[1].manufacturer, devices[1].product, devices[1].productName], [1, 500, "HRM"]);
  }
});

test("strap connected and working; battery from a later entry", () => {
  const r = assess([WRIST, ANT, { ...ANT, name: "", battery: 2 }], good);
  assert.equal(r.strap_connected, "yes");
  assert.equal(r.strap_worked, "yes");
  assert.deepEqual([r.sensor?.name, r.sensor?.battery, r.sensor?.connection], ["HRM", "good", "ant+"]);
});

test("Bluetooth strap; a local device with the same type number is not a strap", () => {
  assert.equal(assess([{ index: 2, type: 1, source: 3 }], good).sensor?.connection, "bluetooth");
  assert.equal(assess([{ index: 2, type: 1, source: 5 }], { time, heartrate }).strap_connected, "no");
});

test("wrist only", () => {
  const r = assess([WRIST], { time, heartrate });
  assert.deepEqual([r.strap_connected, r.strap_worked], ["no", "no"]);
});

test("strap that drops out, freezes or records nothing", () => {
  const cut = (v: number[], to: number | null) => v.map((x, i) => (i > 500 ? to : x));
  assert.equal(assess([ANT], { ...good, heartrate: cut(heartrate, null) }).strap_worked, "partly");
  assert.equal(assess([ANT], { ...good, heartrate: cut(heartrate, 150) }).strap_worked, "partly");
  assert.equal(assess([ANT], { ...good, respiration: cut(good.respiration, null) }).strap_worked, "partly");
  assert.equal(assess([ANT], { time }).strap_worked, "no");
});

test("a pause is not a gap", () => {
  const paused = { ...good, time: time.map((i) => (i > 500 ? i + 600 : i)) };
  assert.equal(assess([ANT], paused).strap_worked, "yes");
});

test("without the file: respiration means probably, nothing means unknown", () => {
  assert.equal(assess(null, good).strap_connected, "probably");
  assert.deepEqual([assess(null, { time, heartrate }).strap_connected, assess(null, { time, heartrate }).strap_worked], ["unknown", "unknown"]);
});

test("rejects files that are not FIT or are cut off", () => {
  assert.throws(() => readFitDevices(new TextEncoder().encode("<gpx></gpx> not fit")), /not a FIT/);
  assert.throws(() => readFitDevices(fit([ANT]).slice(0, 40)), /cut off/);
});
