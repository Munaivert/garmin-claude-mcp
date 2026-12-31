import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeRun, findFastStart } from "../src/runAnalysis.ts";

const source = (connected: string, worked: string) => ({ strap_connected: connected, strap_worked: worked, reasons: [] }) as any;
const strap = source("yes", "yes");
const wrist = source("no", "no");

function run(seconds: number, hr: (t: number) => number, { speed = 2.5, cadence = 77 } = {}) {
  const time = Array.from({ length: seconds + 1 }, (_, t) => t);
  return {
    time,
    heartrate: time.map(hr),
    cadence: time.map(() => cadence),
    distance: time.map((t) => t * speed),
    velocity_smooth: time.map(() => speed),
  };
}
const flat = { type: "Run", gap: 2.5, pace: 2.5 };

test("EF, decoupling and high reliability for a steady run with a strap", () => {
  const r = analyzeRun({ activity: flat, laps: [], streams: run(3300, (t) => (t < 1800 ? 140 : 147)), source: strap });
  assert.equal(r.steady_block.from_s, 600);
  assert.equal(r.steady_block.to_s, 3300);
  assert.equal(r.blocks[0].ef, 1.071);
  assert.equal(r.results.decoupling.pct, 4.8);
  assert.equal(r.results.ef.reliability.level, "high");
  assert.equal(r.results.heart_rate.reliability.level, "high");
});

test("grade factor comes from gap / pace", () => {
  const r = analyzeRun({ activity: { ...flat, gap: 2.6 }, laps: [], streams: run(2400, () => 150), source: strap });
  assert.equal(r.results.ef.value, 1.04);
  assert.equal(r.results.ef.reliability.level, "medium");
});

test("wrist sensor lowers reliability, and more so when heart rate follows step rate", () => {
  assert.equal(analyzeRun({ activity: flat, laps: [], streams: run(2400, () => 140), source: wrist }).results.ef.reliability.level, "medium");
  assert.equal(analyzeRun({ activity: flat, laps: [], streams: run(2400, () => 154), source: wrist }).results.ef.reliability.level, "low");
  assert.equal(analyzeRun({ activity: flat, laps: [], streams: run(2400, () => 154), source: strap }).results.ef.reliability.level, "high");
});

test("missing heart rate lowers reliability", () => {
  const r = analyzeRun({ activity: flat, laps: [], streams: run(2400, (t) => (t % 10 < 3 ? 0 : 140)), source: strap });
  assert.equal(r.results.heart_rate.avg, 140);
  assert.equal(r.results.heart_rate.reliability.level, "low");
});

test("the steady block stops at strides and leaves out the whole-run grade factor", () => {
  const laps = [
    { start_time: 0, end_time: 2100, distance: 5250 },
    { start_time: 2100, end_time: 2120, distance: 80 },
  ];
  const r = analyzeRun({ activity: { ...flat, gap: 2.4 }, laps, streams: run(2700, () => 140), source: strap });
  assert.equal(r.steady_block.to_s, 2100);
  assert.equal(r.results.ef.value, 1.071);
  assert.equal(r.results.ef.reliability.level, "medium");
});

test("steady running after a walk is not mistaken for a fast lap", () => {
  const laps = [
    { start_time: 0, end_time: 300, distance: 450 },
    { start_time: 300, end_time: 600, distance: 660 },
    { start_time: 600, end_time: 990, distance: 1000 },
  ];
  assert.equal(findFastStart(laps), null);
});

test("intervals right after the warm-up give no EF instead of a wrong one", () => {
  const laps = [
    { start_time: 0, end_time: 600, distance: 1500 },
    { start_time: 600, end_time: 780, distance: 560 },
  ];
  const r = analyzeRun({ activity: flat, laps, streams: run(2400, () => 150), source: strap });
  assert.equal(r.results.ef.value, null);
  assert.equal(r.results.ef.reliability.level, "none");
  assert.equal(r.results.decoupling.pct, null);
});

test("no streams at all does not crash", () => {
  const r = analyzeRun({ activity: flat, laps: [], streams: {}, source: source("unknown", "unknown") });
  assert.equal(r.results.pace.min_km, null);
  assert.equal(r.results.heart_rate.reliability.level, "none");
});
