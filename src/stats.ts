export function round(v: unknown, digits: number) {
  if (v == null || v === "" || !isFinite(Number(v))) return null;
  const f = 10 ** digits;
  return Math.round(Number(v) * f) / f;
}

export function paceText(speed: unknown) {
  const v = Number(speed);
  if (!isFinite(v) || v <= 0) return null;
  const secs = Math.round(1000 / v);
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

export function mean(values: (number | null | undefined)[]) {
  const ok = values.filter((v): v is number => v != null && isFinite(v));
  return ok.length ? ok.reduce((a, b) => a + b, 0) / ok.length : null;
}

export function median(values: number[]) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
