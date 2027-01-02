// Calories burned per day as Garmin Connect shows them, each with a reliability rating.

import { rate } from "./reliability.ts";
import { mean, median, round } from "./stats.ts";

const FEW_STEPS = 1500;
const number = (v: unknown) => (typeof v === "number" && isFinite(v) && v >= 0 ? v : null);

/** `today` is the athlete's own date; `summaries` are rows of Garmin's daily summaries. */
export function dailyCalories(input: { today: string; dates: string[]; summaries: any[] }) {
  const { today, dates } = input;
  const byDate = new Map(input.summaries.map((s) => [String(s?.calendarDate ?? "").slice(0, 10), s]));
  const resting = (date: string) => number(byDate.get(date)?.calories?.burnedResting) || null;
  const normalResting = median(dates.filter((d) => d < today).map(resting).filter((v) => v != null));

  const days = dates.map((date) => {
    const s = byDate.get(date);
    const total = number(s?.calories?.burnedTotal) || null;
    const rest = resting(date);
    const steps = number(s?.movement?.steps?.value);
    const partial = date >= today;
    const findings: Parameters<typeof rate>[1] =
      total == null
        ? [["none", "Garmin has no calories for this day."]]
        : [
            ["medium", "Garmin estimates calories from heart rate, movement and the profile; it does not measure them."],
            partial && ["low", "The day is not over; this is the total up to the last sync."],
            !partial && rest != null && normalResting != null && rest < normalResting * 0.95 &&
              ["low", "The resting part is lower than on other days, so the day is probably not fully synced."],
            !partial && (steps == null || steps < FEW_STEPS) &&
              ["low", `${steps == null ? "No" : `Only ${steps}`} steps, so the watch was probably hardly worn and the active part is too low.`],
          ];
    return {
      date,
      total_kcal: round(total, 0),
      resting_kcal: round(rest, 0),
      active_kcal: round(number(s?.calories?.burnedActive), 0),
      steps,
      reliability: rate("estimated", findings),
    };
  });

  const usable = days.filter((d) => d.reliability.level === "medium");
  return {
    source: "Garmin Connect (Personal API)",
    days,
    average: {
      total_kcal: round(mean(usable.map((d) => d.total_kcal)), 0),
      days_used: usable.length,
      days_left_out: days.length - usable.length,
      reliability: rate("estimated", [
        !usable.length && ["none", "There are no complete days to average."],
        ["medium", "An average of estimates. A structural error of the watch stays in it."],
        usable.length > 0 && usable.length < 7 && ["low", `Only ${usable.length} complete day(s); use at least 7.`],
      ]),
    },
    note: "total = resting + active. Workouts are already included in active, so do not add them again. Compare with the weight trend over several weeks for the real use.",
  };
}
