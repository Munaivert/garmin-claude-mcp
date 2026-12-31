import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, checkLoad } from "../src/loadCheck.ts";

const today = "2026-03-31";
const act = (ago: number, distance: number, extra = {}) => ({
  type: "Run", start_date_local: `${addDays(today, -ago)}T08:00:00`, distance, moving_time: distance / 2.5,
  total_elevation_loss: 20, icu_training_load: 30, ...extra,
});
const night = (ago: number, rhr: number, slept = true) => ({
  id: addDays(today, -ago), restingHR: rhr, hrv: slept ? 60 : null, sleepSecs: slept ? 27000 : null, ctl: 20, atl: 22, rampRate: 1,
});
const check = (x: any = {}) => checkLoad({ today, activities: [], wellness: [], events: [], ...x });

test("weeks do not overlap and count all sports in the load", () => {
  const r = check({ activities: [act(0, 5000), act(6, 5000), act(7, 8000), act(1, 0, { type: "Tennis", icu_training_load: 50 })] });
  assert.equal(r.weeks[0].runs, 2);
  assert.equal(r.weeks[0].load_all_sports, 110);
  assert.equal(r.weeks[0].descent_m, 40);
  assert.equal(r.weeks[1].run_km, 8);
});

test("the 10% limit ignores runs older than 30 days", () => {
  const r = check({ activities: [act(31, 12000), act(30, 6000), act(3, 5000)] });
  assert.equal(r.longest_run_30_days.km, 6);
  assert.equal(r.longest_run_30_days.limit_next_run_km, 6.6);
});

test("planned runs without a distance are estimated and rated as such", () => {
  const plan = (moving_time: number, extra = {}) => ({ category: "WORKOUT", type: "Run", start_date_local: `${addDays(today, 2)}T00:00:00`, moving_time, ...extra });
  const activities = [act(1, 6000), act(3, 5000), act(5, 5000)];
  const r = check({ activities, events: [plan(3600), plan(2700), plan(3600, { distance: 5000 }), plan(3600, { paired_activity_id: "x" })] });
  assert.equal(r.planned_runs.length, 3);
  assert.deepEqual(r.planned_runs.map((p) => p.over_limit), [true, true, false]);
  assert.deepEqual(r.planned_runs.map((p) => p.reliability.level), ["medium", "low", "high"]);
});

test("resting HR is only compared when last night was measured", () => {
  const nights = Array.from({ length: 21 }, (_, i) => night(i + 1, 48));
  const good = check({ wellness: [...nights, night(0, 53)] });
  assert.equal(good.recovery.resting_hr.difference, 5);
  assert.equal(good.recovery.resting_hr.reliability.level, "high");
  const daytime = check({ wellness: [...nights, night(0, 57, false)] });
  assert.equal(daytime.recovery.resting_hr.today, 57);
  assert.equal(daytime.recovery.resting_hr.difference, null);
  assert.equal(daytime.recovery.resting_hr.reliability.level, "low");
  assert.equal(daytime.recovery.sleep_reliability.level, "none");
});

test("too few measured nights give no comparison", () => {
  const r = check({ wellness: [night(0, 50), night(1, 48), night(2, 48)] });
  assert.equal(r.recovery.resting_hr.difference, null);
  assert.equal(r.recovery.resting_hr.reliability.level, "low");
});

test("empty data does not crash", () => {
  const r = check();
  assert.equal(r.longest_run_30_days.km, null);
  assert.equal(r.fitness.reliability.level, "none");
});
