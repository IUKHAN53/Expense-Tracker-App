// Month helpers. Dates are stored as UTC ISO strings ("…Z") so they sort
// lexicographically; month boundaries are taken in the phone's local time.
//
// A "month" can start on any day 1–28 (payday). Its key "YYYY-MM" names the
// calendar month the cycle STARTS in: with start day 25, "2026-11" is
// 25 Nov – 24 Dec. With start day 1 everything is plain calendar months.

let startDay = 1;

/** Set the day months start on (from settings.month_start_day). Clamped to 1–28. */
export function setMonthStartDay(day) {
  const n = Math.floor(Number(day));
  startDay = n >= 1 && n <= 28 ? n : 1;
}

export const getMonthStartDay = () => startDay;

/** "YYYY-MM" of the cycle that contains the given date (local time). */
export function monthKey(d = new Date()) {
  const s = d.getDate() >= startDay ? d : new Date(d.getFullYear(), d.getMonth() - 1, 1);
  return `${s.getFullYear()}-${String(s.getMonth() + 1).padStart(2, '0')}`;
}

/** [from, to) of a cycle key as local Dates (or the current cycle). */
export function monthBounds(key) {
  const [, y, m] = /^(\d{4})-(\d{2})$/.exec(/^\d{4}-\d{2}$/.test(key || '') ? key : monthKey()).map(Number);
  return [new Date(y, m - 1, startDay), new Date(y, m, startDay)];
}

/** [fromIso, toIsoExclusive] for a "YYYY-MM" key (or current cycle). */
export function monthRange(key) {
  return monthBounds(key).map((d) => d.toISOString());
}

/** "YYYY-MM-DD" in local time (calendar day, never the cycle). */
export function dayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Normalise anything the screens send ("YYYY-MM-DD HH:mm:ss" local, ISO, Date,
 * or nothing) to a UTC ISO string. Throws on garbage instead of storing it.
 */
export function toIso(value) {
  if (value == null || value === '') return new Date().toISOString();
  const d = value instanceof Date ? value : new Date(String(value).replace(' ', 'T'));
  if (Number.isNaN(d.getTime())) throw new Error(`Invalid date: ${value}`);
  return d.toISOString();
}
