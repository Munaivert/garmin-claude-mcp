// How far an outcome can be trusted. The levels are rules of thumb, not a statistical margin of error.

export type Level = "high" | "medium" | "low" | "none";
/** measured = read from a sensor, calculated = arithmetic on measurements, estimated = needs an assumption. */
export type Basis = "measured" | "calculated" | "estimated";
export type Reliability = { level: Level; basis: Basis; reasons: string[] };

const ORDER: Level[] = ["none", "low", "medium", "high"];

/** Starts at high; the worst finding decides the level, and every finding is reported. */
export function rate(basis: Basis, findings: ([Level, string] | false | null | undefined)[]): Reliability {
  let level: Level = "high";
  const reasons: string[] = [];
  for (const f of findings) {
    if (!f) continue;
    if (ORDER.indexOf(f[0]) < ORDER.indexOf(level)) level = f[0];
    reasons.push(f[1]);
  }
  return { level, basis, reasons };
}
