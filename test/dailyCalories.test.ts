import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyCalories } from "../src/dailyCalories.ts";
import { GarminPersonal } from "../src/garminPersonal.ts";
import { addDays } from "../src/loadCheck.ts";

const today = "2026-03-31";
const day = (ago: number, total: number, resting = 2000, steps = 8000) => ({
  calendarDate: addDays(today, -ago),
  calories: { burnedTotal: total, burnedActive: total - resting, burnedResting: resting },
  movement: { steps: { value: steps } },
});
const run = (summaries: any[], n = 4) =>
  dailyCalories({ today, dates: Array.from({ length: n }, (_, i) => addDays(today, i - n + 1)), summaries });

test("today, hardly worn and half-synced days are low and stay out of the average", () => {
  const r = run([day(0, 900, 800, 2000), day(1, 2050, 2000, 300), day(2, 1500, 1200), day(3, 2600), day(4, 2800)], 5);
  assert.deepEqual(r.days.map((d) => d.reliability.level), ["medium", "medium", "low", "low", "low"]);
  assert.equal(r.average.total_kcal, 2700);
  assert.equal(r.average.days_used, 2);
  assert.equal(r.average.reliability.level, "low");
});

test("a missing or zero day is reported as none, never as zero calories", () => {
  const r = run([day(1, 0, 0, 0)], 3);
  assert.deepEqual(r.days.map((d) => [d.total_kcal, d.reliability.level]), [[null, "none"], [null, "none"], [null, "none"]]);
  assert.equal(r.average.total_kcal, null);
  assert.equal(r.average.reliability.level, "none");
});

const jwt = (exp: number) => `h.${btoa(JSON.stringify({ exp }))}.s`;
function fake(answers: [number, string][]) {
  const calls: { url: string; method: string; auth: string }[] = [];
  const send = (async (url: string, init: any) => {
    calls.push({ url, method: init.method ?? "GET", auth: init.headers.Authorization });
    const [status, body] = answers.shift()!;
    return new Response(body, { status });
  }) as unknown as typeof fetch;
  return { calls, send };
}

test("the key is exchanged once, the token is reused and the range is passed on", async () => {
  const token = jwt(Date.now() / 1000 + 86400);
  const { calls, send } = fake([[200, `${token}\n`], [200, JSON.stringify({ data: [day(1, 2600)] })], [200, `{"data":[]}`]]);
  const garmin = new GarminPersonal(" key ", send);
  assert.equal((await garmin.dailySummaries("2026-03-25", today)).length, 1);
  await garmin.dailySummaries("2026-03-25", today);
  assert.deepEqual(calls.map((c) => [c.method, c.auth]), [["POST", "ApiKey key"], ["GET", `Bearer ${token}`], ["GET", `Bearer ${token}`]]);
  assert.match(calls[1].url, /\/v2\/dailysummaries\?startDate=2026-03-25&endDate=2026-03-31$/);
});

test("a refused token is renewed once", async () => {
  const token = jwt(Date.now() / 1000 + 86400);
  const { calls, send } = fake([[200, token], [401, ""], [200, token], [200, `{"data":[]}`]]);
  assert.deepEqual(await new GarminPersonal("key", send).dailySummaries(today, today), []);
  assert.equal(calls.length, 4);
});

test("a missing or expired key gives a clear error without the key in it", async () => {
  await assert.rejects(new GarminPersonal(undefined).dailySummaries(today, today), /No Garmin Personal API key/);
  const { send } = fake([[401, "secret-key"]]);
  await assert.rejects(new GarminPersonal("secret-key", send).dailySummaries(today, today), (e: Error) => /expired/.test(e.message) && !/secret-key/.test(e.message));
});
