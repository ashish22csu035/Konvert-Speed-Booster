// T-30: next-run times in the shop's time zone and regression detection.
import test from "node:test";
import assert from "node:assert/strict";
import { computeNextRun, describeSchedule, isValidTimeZone } from "../app/schedules/schedule-time.js";
import { detectRegressions, MIN_BASELINES } from "../app/schedules/regression.js";
import { validateScheduleInput } from "../app/services/schedules.server.js";

const at = (iso) => new Date(iso);

test("daily: the next local hour, today or tomorrow", () => {
  const schedule = { frequency: "DAILY", hour: 3, timezone: "America/New_York" };
  // 2026-12-22 is EST (UTC-5): 03:00 local = 08:00 UTC.
  assert.equal(computeNextRun(schedule, at("2026-12-22T07:00:00Z")).toISOString(), "2026-12-22T08:00:00.000Z");
  assert.equal(computeNextRun(schedule, at("2026-12-22T08:00:00Z")).toISOString(), "2026-12-23T08:00:00.000Z", "strictly after");
  assert.equal(computeNextRun({ ...schedule, timezone: "Asia/Kolkata" }, at("2026-12-22T00:00:00Z")).toISOString(), "2026-12-22T21:30:00.000Z");
});

test("weekly: the next chosen weekday", () => {
  // 2026-12-22 is a Tuesday. Monday 09:00 in Berlin (UTC+1) = 08:00 UTC.
  const next = computeNextRun({ frequency: "WEEKLY", weekday: 1, hour: 9, timezone: "Europe/Berlin" }, at("2026-12-22T12:00:00Z"));
  assert.equal(next.toISOString(), "2026-12-28T08:00:00.000Z");
  const sameDay = computeNextRun({ frequency: "WEEKLY", weekday: 2, hour: 23, timezone: "UTC" }, at("2026-12-22T12:00:00Z"));
  assert.equal(sameDay.toISOString(), "2026-12-22T23:00:00.000Z");
});

test("daylight saving changes keep the local hour", () => {
  const schedule = { frequency: "DAILY", hour: 3, timezone: "America/New_York" };
  // Before and after the 2027-03-14 spring-forward: 08:00 UTC (EST) then 07:00 UTC (EDT).
  assert.equal(computeNextRun(schedule, at("2027-03-13T09:00:00Z")).toISOString(), "2027-03-14T07:00:00.000Z");
  assert.equal(computeNextRun(schedule, at("2027-03-15T00:00:00Z")).toISOString(), "2027-03-15T07:00:00.000Z");
});

test("a missed run is not repeated: the next run is computed from now", () => {
  const schedule = { frequency: "DAILY", hour: 3, timezone: "UTC" };
  // Worker was down for three days.
  assert.equal(computeNextRun(schedule, at("2026-12-25T10:00:00Z")).toISOString(), "2026-12-26T03:00:00.000Z");
});

test("invalid fields and zones are refused", () => {
  assert.throws(() => computeNextRun({ frequency: "HOURLY", hour: 1, timezone: "UTC" }, new Date()), RangeError);
  assert.throws(() => computeNextRun({ frequency: "DAILY", hour: 24, timezone: "UTC" }, new Date()), RangeError);
  assert.throws(() => computeNextRun({ frequency: "WEEKLY", hour: 1, weekday: 7, timezone: "UTC" }, new Date()), RangeError);
  assert.throws(() => computeNextRun({ frequency: "DAILY", hour: 1, timezone: "Mars/Olympus" }, new Date()), RangeError);
  assert.equal(isValidTimeZone("Europe/London"), true);
  assert.equal(isValidTimeZone(""), false);
});

test("form validation", () => {
  assert.deepEqual(validateScheduleInput({ frequency: "WEEKLY", hour: "5", weekday: "0", device: "desktop" }).value, { frequency: "WEEKLY", hour: 5, weekday: 0, device: "DESKTOP" });
  assert.equal(validateScheduleInput({ frequency: "DAILY", hour: "3", weekday: "9", device: "mobile" }).value.weekday, null);
  const bad = validateScheduleInput({ frequency: "MONTHLY", hour: "x", device: "tv" });
  assert.ok(bad.errors.frequency && bad.errors.hour && bad.errors.device);
  assert.ok(validateScheduleInput({ frequency: "WEEKLY", hour: "1", device: "mobile" }).errors.weekday);
  assert.equal(describeSchedule({ frequency: "WEEKLY", weekday: 1, hour: 9, timezone: "UTC" }), "Every Monday at 09:00 (UTC)");
});

// Audits as the regression check reads them.
const audit = (id, performanceScore, lcpMs, tbtMs = 300, cls = 0.02) => ({ id, performanceScore, report: { metrics: { lcpMs, tbtMs, cls } } });

test("regression: a clear drop alerts, with an explanation", () => {
  const result = detectRegressions(audit("now", 48, 4200), [audit("a", 62, 3000), audit("b", 60, 3100), audit("c", 65, 2900)]);
  assert.equal(result.status, "REGRESSED");
  const metrics = result.regressions.map((item) => item.metric).sort();
  assert.deepEqual(metrics, ["lcpMs", "performance"]);
  const lcp = result.regressions.find((item) => item.metric === "lcpMs");
  assert.equal(lcp.details.baseline, 3000);
  assert.equal(lcp.details.current, 4200);
  assert.equal(lcp.details.threshold, 600, "max(500 ms, 20% of 3000)");
  assert.deepEqual(lcp.details.baselineAuditIds, ["a", "b", "c"]);
  assert.match(lcp.message, /median of the previous 3 audits/);
});

test("regression: ordinary variation does not alert", () => {
  const result = detectRegressions(audit("now", 55, 3400, 420, 0.06), [audit("a", 62, 3000, 300, 0.02), audit("b", 60, 3100, 280, 0.03)]);
  assert.equal(result.status, "OK");
  assert.deepEqual(result.regressions, []);
  // Improvements never alert.
  assert.equal(detectRegressions(audit("now", 90, 1500), [audit("a", 60, 3000), audit("b", 61, 3000)]).status, "OK");
});

test("regression: needs enough history and real numbers", () => {
  assert.equal(detectRegressions(audit("now", 10, 9000), [audit("a", 90, 1000)]).status, "NOT_ENOUGH_HISTORY");
  assert.equal(MIN_BASELINES, 2);
  const missing = detectRegressions({ id: "now", performanceScore: null, report: { metrics: {} } }, [audit("a", 90, 1000), audit("b", 90, 1000)]);
  assert.equal(missing.status, "OK");
});
