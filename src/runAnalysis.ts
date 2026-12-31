// Aerobic efficiency (EF) and decoupling of the steady part of a run, each with a reliability rating.

import type { assessHeartRateSource } from "./heartRateSource.ts";
import { rate, type Level } from "./reliability.ts";
import { mean, paceText, round } from "./stats.ts";

type Streams = Record<string, (number | null)[]>;
type Lap = { start_time?: number | null; end_time?: number | null; distance?: number | null };
type HeartRateSource = ReturnType<typeof assessHeartRateSource>;

const SPLIT = 300;
const WARMUP = 600;
const MIN_SPLIT = 60;
const MIN_SPEED = 1.85;

/**
 * Start of the first lap that is clearly faster than everything before it: strides, intervals or a final sprint.
 * A long lap must be much faster, because steady running after a slow warm-up is also faster than what came before.
 * Walking does not count as what came before.
 */
export function findFastStart(laps: Lap[]) {
  let secs = 0;
  let meters = 0;
  for (const lap of laps) {
    const start = Number(lap.start_time ?? 0);
    const duration = Number(lap.end_time ?? 0) - start;
    const distance = Number(lap.distance ?? 0);
    if (!(duration > 0)) continue;
    if (duration >= 15 && start >= 300 && secs > 0 && distance / duration >= (duration < 300 ? 1.2 : 1.4) * (meters / secs)) return start;
    if (distance / duration < MIN_SPEED) continue;
    secs += duration;
    meters += distance;
  }
  return null;
}

type Split = { from: number; to: number; secs: number; meters: number; hr: number[]; cadence: number[] };

export function analyzeRun(input: {
  activity: any;
  laps: Lap[];
  streams: Streams;
  source: HeartRateSource;
  minSpeed?: number;
  steadyUntil?: number;
}) {
  const { activity, streams, source, minSpeed = MIN_SPEED } = input;
  const time = streams.time ?? [];
  const hr = streams.heartrate ?? [];
  const cad = streams.cadence ?? [];
  const dist = streams.distance ?? [];
  const vel = streams.velocity_smooth ?? [];

  const fastStart = findFastStart(input.laps);
  const until = input.steadyUntil ?? fastStart ?? Infinity;

  const splits: Split[] = [];
  let recorded = 0;
  let withHr = 0;
  let locked = 0;
  for (let i = 1; i < time.length; i++) {
    const t = Number(time[i]);
    const dt = t - Number(time[i - 1]);
    const k = Math.floor(t / SPLIT);
    if (t < WARMUP || (k + 1) * SPLIT > until || !(dt > 0 && dt <= 10) || Number(vel[i] ?? 0) < minSpeed) continue;
    const s = (splits[k] ??= { from: k * SPLIT, to: (k + 1) * SPLIT, secs: 0, meters: 0, hr: [], cadence: [] });
    s.secs += dt;
    s.meters += Math.max(0, Number(dist[i] ?? 0) - Number(dist[i - 1] ?? 0));
    recorded += dt;
    const beat = Number(hr[i] ?? 0);
    const steps = Number(cad[i] ?? 0) * 2;
    if (steps > 0) s.cadence.push(steps);
    if (beat > 0) {
      s.hr.push(beat);
      withHr += dt;
      if (Math.abs(beat - steps) <= 2) locked += dt;
    }
  }
  const used = splits.filter((s) => s && s.secs >= MIN_SPLIT && s.meters > 0 && s.hr.length > 0);

  // The whole-run grade factor only describes the steady block if the block is the whole run after the warm-up.
  const cut = until !== Infinity;
  const rawFactor = Number(activity?.gap) / Number(activity?.pace);
  const hasFactor = !cut && isFinite(rawFactor) && rawFactor > 0;
  const factor = hasFactor ? rawFactor : 1;

  const ef = (part: Split[]) => {
    const secs = part.reduce((a, s) => a + s.secs, 0);
    const beat = mean(part.flatMap((s) => s.hr));
    return secs && beat ? ((part.reduce((a, s) => a + s.meters, 0) / secs) * 60 * factor) / beat : null;
  };
  const enough = used.length >= 2;
  const half = Math.floor(used.length / 2);
  const total = enough ? ef(used) : null;
  const first = enough ? ef(used.slice(0, half)) : null;
  const second = enough ? ef(used.slice(half)) : null;
  const decoupling = first && second ? (1 - second / first) * 100 : null;

  const secs = used.reduce((a, s) => a + s.secs, 0);
  const meters = used.reduce((a, s) => a + s.meters, 0);
  const beats = used.flatMap((s) => s.hr);
  const minutes = secs / 60;
  const hrPct = recorded ? (withHr / recorded) * 100 : 0;
  const lockPct = withHr ? (locked / withHr) * 100 : 0;

  const hrFindings: ([Level, string] | false)[] = [
    !beats.length && ["none", "There is no heart rate in the steady block."],
    source.strap_worked === "partly" && ["low", "The strap did not work the whole time."],
    source.strap_connected === "yes" && source.strap_worked === "yes" && ["high", "A chest strap was connected and heart rate is complete."],
    source.strap_connected === "probably" && source.strap_worked === "yes" && ["medium", "A chest strap was probably used, but the file does not confirm it."],
    source.strap_connected === "no" && ["medium", "Heart rate came from the wrist sensor, which is usually less accurate during running than a strap."],
    source.strap_connected === "unknown" && ["medium", "It is unknown which sensor measured heart rate."],
    beats.length > 0 && hrPct < 95 && [hrPct < 80 ? "low" : "medium", `Heart rate is present for ${Math.round(hrPct)}% of the steady block.`],
    source.strap_connected !== "yes" && lockPct >= 50 && ["low", `Heart rate equals step rate for ${Math.round(lockPct)}% of the block, so the wrist sensor may have counted steps.`],
  ];
  const gradeFindings: ([Level, string] | false)[] = [
    !hasFactor && ["medium", cut ? "Hills are not corrected for, because the correction is only known for the whole run." : "No grade adjusted pace is available, so hills are not corrected for."],
    hasFactor && Math.abs(factor - 1) > 0.03 && ["medium", "The route was hilly, so the result leans on the grade adjustment model."],
  ];
  const none: [Level, string] | false = !enough && ["none", "Fewer than two usable 5-minute blocks of steady running after minute 10."];

  return {
    activity: {
      id: activity?.id ?? null,
      name: activity?.name ?? null,
      type: activity?.type ?? null,
      start: activity?.start_date_local ?? null,
    },
    method: "EF = speed (m/min) x grade factor / heart rate. Steady running only: 5-minute blocks from minute 10. Decoupling compares the first half of the blocks with the rest; positive = less efficient later on.",
    steady_block: {
      from_s: used[0]?.from ?? null,
      to_s: used[used.length - 1]?.to ?? null,
      minutes: round(minutes, 1),
      ended_early_because: input.steadyUntil != null ? "steadyUntilSeconds was given" : fastStart != null ? `a much faster lap starts at ${fastStart} s` : null,
    },
    results: {
      heart_rate: { avg: round(mean(beats), 0), reliability: rate("measured", hrFindings) },
      pace: {
        min_km: paceText(secs ? meters / secs : 0),
        reliability: rate("measured", [!used.length ? ["none", "There is no usable steady running."] : ["medium", "Speed and distance come from the watch; the GPS quality of this run was not checked."]]),
      },
      cadence: { spm: round(mean(used.flatMap((s) => s.cadence)), 0), reliability: rate("measured", [!used.some((s) => s.cadence.length) && ["none", "No cadence was recorded in the steady block."]]) },
      ef: {
        value: round(total, 3),
        grade_factor: round(factor, 3),
        reliability: rate("calculated", [none, ...hrFindings, ...gradeFindings, enough && minutes < 20 && [minutes < 15 ? "low" : "medium", `The steady block is short (${Math.round(minutes)} min).`]]),
      },
      decoupling: {
        pct: round(decoupling, 1),
        reliability: rate("calculated", [
          none,
          ...hrFindings,
          enough && used.length < 4 && ["low", "Fewer than four 5-minute blocks: one hill or gust can decide the outcome."],
          enough && used.length >= 4 && minutes < 40 && ["medium", `Only ${Math.round(minutes)} min of steady running, so a difference of a few percent can be chance.`],
          enough && ["medium", "Hills within the run are not corrected for: both halves use the same grade factor."],
        ]),
      },
    },
    compare_only_with: "Runs with the same heart rate sensor, similar route, duration and conditions. A trend needs at least three comparable runs.",
    blocks: used.map((s) => ({
      from_s: s.from,
      to_s: s.to,
      seconds: Math.round(s.secs),
      pace_min_km: paceText(s.meters / s.secs),
      hr_avg: round(mean(s.hr), 0),
      cadence_spm: round(mean(s.cadence), 0),
      ef: round(ef([s]), 3),
    })),
    heart_rate_source: { strap_connected: source.strap_connected, strap_worked: source.strap_worked, reasons: source.reasons },
  };
}
