// Training load, the longest-run limit and recovery baselines, each with a reliability rating.

import { rate } from "./reliability.ts";
import { median, round } from "./stats.ts";

const DAY = 86400000;
export const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const isRun = (a: any) => /Run$/.test(String(a?.type ?? ""));
const dayOf = (a: any) => String(a?.start_date_local ?? "").slice(0, 10);
const sum = (list: any[], key: string) => list.reduce((n, a) => n + Number(a?.[key] ?? 0), 0);
const km = (m: number) => round(m / 1000, 2);

/** `today` is the athlete's own date, YYYY-MM-DD. */
export function checkLoad(input: { today: string; activities: any[]; wellness: any[]; events: any[] }) {
  const { today } = input;
  const activities = input.activities.filter((a) => dayOf(a) && dayOf(a) <= today);
  const runs = activities.filter(isRun);

  const weeks = [0, 1, 2, 3].map((w) => {
    const to = addDays(today, -7 * w);
    const from = addDays(to, -6);
    const all = activities.filter((a) => dayOf(a) >= from && dayOf(a) <= to);
    const r = all.filter(isRun);
    const noLoad = all.filter((a) => a.icu_training_load == null).length;
    return {
      from,
      to,
      runs: r.length,
      run_km: km(sum(r, "distance")),
      run_minutes: Math.round(sum(r, "moving_time") / 60),
      descent_m: Math.round(sum(r, "total_elevation_loss")),
      load_all_sports: Math.round(sum(all, "icu_training_load")),
      reliability: rate("calculated", [
        ["medium", "Load is a model based on heart rate. Sessions that were not recorded are missing."],
        noLoad > 0 && ["low", `${noLoad} recorded session(s) have no load value.`],
      ]),
    };
  });

  const since = addDays(today, -30);
  const recent = runs.filter((a) => dayOf(a) >= since && Number(a.distance) > 0);
  const longest = recent.reduce<any>((a, b) => (!a || b.distance > a.distance ? b : a), null);
  const limit = longest ? longest.distance * 1.1 : null;

  // Pace for turning a planned duration into a distance: the median of the recent runs.
  const speeds = recent.slice().sort((a, b) => (dayOf(a) < dayOf(b) ? 1 : -1)).slice(0, 5).map((a) => a.distance / a.moving_time).filter((v) => isFinite(v) && v > 0);
  const speed = median(speeds);
  const planned = input.events
    .filter((e) => e?.category === "WORKOUT" && isRun(e) && dayOf(e) >= today && !e.paired_activity_id)
    .map((e) => {
      const given = Number(e.distance) > 0 ? Number(e.distance) : null;
      const meters = given ?? (speed && Number(e.moving_time) > 0 ? e.moving_time * speed : null);
      return {
        date: dayOf(e),
        name: e.name ?? null,
        minutes: e.moving_time ? Math.round(e.moving_time / 60) : null,
        expected_km: meters && km(meters),
        over_limit: meters && limit ? meters > limit : null,
        reliability: given
          ? rate("calculated", [])
          : meters
            ? rate("estimated", [
                ["medium", `The plan has no distance; it is estimated from the median pace of the last ${speeds.length} run(s).`],
                limit != null && Math.abs(meters / limit - 1) < 0.05 && ["low", "The estimate is within 5% of the limit, so it can fall on either side."],
                speeds.length < 3 && ["low", "Fewer than three recent runs to estimate from."],
              ])
            : rate("estimated", [["none", "The plan has neither a distance nor a usable duration."]]),
      };
    });

  const days = input.wellness.filter((w) => w?.id <= today).sort((a, b) => (a.id < b.id ? -1 : 1));
  const measuredNight = (w: any) => Number(w?.sleepSecs) > 0;
  const todayRow = days.find((w) => w.id === today);
  const nightMeasured = measuredNight(todayRow);

  const baseline = (key: "restingHR" | "hrv") => {
    const nights = days.filter((w) => w.id < today && measuredNight(w) && Number(w[key]) > 0);
    const normal = median(nights.map((w) => Number(w[key])));
    const now = Number(todayRow?.[key]) > 0 ? Number(todayRow[key]) : null;
    const usable = now != null && nightMeasured && nights.length >= 7;
    const newest = nights[nights.length - 1]?.id;
    return {
      today: now,
      normal: round(normal, 1),
      measured_nights: nights.length,
      difference: usable ? round(now - normal!, 1) : null,
      reliability: rate("measured", [
        now == null && ["none", "There is no value for today."],
        now != null && !nightMeasured && ["low", "Last night's sleep was not measured, so today's value is probably a daytime value and is not compared."],
        nights.length < 7 && ["low", `Only ${nights.length} measured nights; a baseline needs at least 7.`],
        nights.length >= 7 && nights.length < 21 && ["medium", `The baseline is provisional: ${nights.length} of 21 measured nights.`],
        newest && newest < addDays(today, -7) && ["low", `The last measured night before today is ${newest}, so the baseline is old.`],
      ]),
    };
  };

  const last7 = Array.from({ length: 7 }, (_, i) => addDays(today, -i));
  const nights7 = days.filter((w) => last7.includes(w.id) && measuredNight(w));
  const fitnessRow = [...days].reverse().find((w) => w.ctl != null);
  const first = activities.map(dayOf).sort()[0];
  const historyDays = first ? Math.round((Date.parse(today) - Date.parse(first)) / DAY) + 1 : 0;

  return {
    today,
    weeks,
    longest_run_30_days: {
      km: longest && km(longest.distance),
      date: longest && dayOf(longest),
      limit_next_run_km: limit && km(limit),
      rule: "No run more than 10% longer than the longest run of the past 30 days. The rule lowers risk on average; it does not guarantee anything.",
      reliability: rate("calculated", [!longest && ["none", "There are no runs in the past 30 days."], !!longest && ["medium", "Distance comes from the watch; runs without the watch are missing."]]),
    },
    planned_runs: planned,
    fitness: {
      ctl: round(fitnessRow?.ctl, 1),
      atl: round(fitnessRow?.atl, 1),
      ramp_per_week: round(fitnessRow?.rampRate, 1),
      reliability: rate("estimated", [
        !fitnessRow && ["none", "There are no fitness values."],
        ["medium", "Fitness and fatigue are models, not measurements."],
        historyDays < 42 && ["low", `The first activity in the past 60 days was ${historyDays} days ago; fitness needs about 42 days of history.`],
      ]),
    },
    recovery: {
      sleep_hours: nightMeasured ? round(todayRow.sleepSecs / 3600, 1) : null,
      sleep_reliability: rate("measured", [nightMeasured ? ["medium", "The watch estimates sleep from movement and heart rate."] : ["none", "Last night's sleep was not measured or not synced."]]),
      measured_nights_last_7: nights7.length,
      resting_hr: baseline("restingHR"),
      hrv: baseline("hrv"),
    },
    not_included: "Pain scores, soreness and how the athlete feels. Ask for these before giving advice about training.",
  };
}
