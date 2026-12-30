/**
 * @file When a scheduled audit runs next (T-30). Pure and browser-safe.
 *
 * Schedules are set in the shop's local time ("daily at 03:00", "weekly on
 * Monday at 03:00") using its IANA time zone from Shopify. Times are
 * converted with Intl, so daylight-saving changes are followed: a local hour
 * that does not exist on a spring-forward day runs an hour later that day.
 */

export const FREQUENCIES = ["DAILY", "WEEKLY"];
export const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

const formatters = new Map();
function partsIn(timeZone, date) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday),
  };
}

/**
 * @param {string} timeZone
 * @returns {boolean} Whether Intl knows the zone.
 */
export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== "string" || timeZone.length === 0 || timeZone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

// Milliseconds the zone is ahead of UTC at `date`.
function offsetAt(timeZone, date) {
  const p = partsIn(timeZone, date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

// The UTC moment of a wall-clock time in the zone.
function zonedTime(timeZone, year, month, day, hour) {
  const guess = Date.UTC(year, month - 1, day, hour);
  let utc = guess - offsetAt(timeZone, new Date(guess));
  // Second pass for moments next to an offset change.
  utc = guess - offsetAt(timeZone, new Date(utc));
  return new Date(utc);
}

/**
 * The first run strictly after `after`.
 *
 * @param {{ frequency: "DAILY" | "WEEKLY", hour: number, weekday?: number | null,
 *   timezone: string }} schedule
 * @param {Date} after
 * @returns {Date}
 * @throws {RangeError} For an unknown time zone or invalid fields.
 */
export function computeNextRun({ frequency, hour, weekday = null, timezone }, after) {
  if (!FREQUENCIES.includes(frequency)) throw new RangeError("Unknown frequency.");
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new RangeError("Hour must be 0-23.");
  if (frequency === "WEEKLY" && !(Number.isInteger(weekday) && weekday >= 0 && weekday <= 6)) {
    throw new RangeError("Weekday must be 0-6.");
  }
  if (!isValidTimeZone(timezone)) throw new RangeError("Unknown time zone.");

  const today = partsIn(timezone, after);
  // Walk local calendar days from today; at most 8 are needed for weekly.
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + offset));
    const year = day.getUTCFullYear();
    const month = day.getUTCMonth() + 1;
    const date = day.getUTCDate();
    if (frequency === "WEEKLY" && day.getUTCDay() !== weekday) continue;
    const candidate = zonedTime(timezone, year, month, date, hour);
    if (candidate.getTime() > after.getTime()) return candidate;
  }
  throw new RangeError("No next run found.");
}

/**
 * "Daily at 03:00" / "Every Monday at 03:00", in the schedule's zone.
 *
 * @param {{ frequency: string, hour: number, weekday?: number | null, timezone: string }} schedule
 * @returns {string}
 */
export function describeSchedule({ frequency, hour, weekday, timezone }) {
  const time = `${String(hour).padStart(2, "0")}:00`;
  const when = frequency === "WEEKLY" ? `Every ${WEEKDAYS[weekday] ?? "week"} at ${time}` : `Daily at ${time}`;
  return `${when} (${timezone})`;
}
