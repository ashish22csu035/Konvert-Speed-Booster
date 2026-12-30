// T-29 / T-30: the recurring jobs' registration and handlers, with fakes
// (no Redis, no database).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RECURRING_JOBS, registerRecurringJobs } from "../app/jobs/schedulers.server.js";
import { createHandlers, JOB_NAMES } from "../app/jobs/handlers.server.js";

test("recurring jobs are registered by fixed scheduler IDs, so restarts replace instead of duplicating", async () => {
  const calls = [];
  const queue = { upsertJobScheduler: async (...args) => calls.push(args) };
  assert.deepEqual(await registerRecurringJobs(queue), ["schedule-tick", "rum-aggregate", "monitoring-cleanup"]);
  await registerRecurringJobs(queue);
  assert.equal(calls.length, 6);
  const ids = calls.map(([id]) => id);
  assert.equal(new Set(ids).size, 3, "the same three IDs each time");
  for (const [id, repeat, template] of calls) {
    assert.equal(template.name, id);
    assert.deepEqual(template.data, {}, "no shop data or secrets in recurring jobs");
    assert.equal(template.opts.attempts, 1);
    assert.ok(repeat.every >= 5 * 60 * 1000);
  }
  assert.equal(RECURRING_JOBS.SCHEDULE_TICK.every, 300000);
});

// A database that answers the queries the recurring jobs make with nothing.
function emptyDb(log) {
  const record = (name, result) => async (args) => (log.push([name, args]), result);
  return {
    auditSchedule: { findMany: record("auditSchedule.findMany", []) },
    rumSample: { groupBy: record("rumSample.groupBy", []), deleteMany: record("rumSample.deleteMany", { count: 2 }) },
    rumDaily: { deleteMany: record("rumDaily.deleteMany", { count: 1 }) },
    cruxSnapshot: { deleteMany: record("cruxSnapshot.deleteMany", { count: 0 }) },
  };
}

test("the schedule tick only looks at enabled, due schedules of installed shops", async () => {
  const log = [];
  const now = new Date("2026-12-22T10:00:00Z");
  const handlers = createHandlers({ db: emptyDb(log), now: () => now });
  assert.deepEqual(await handlers[JOB_NAMES.SCHEDULE_TICK]({}), { started: 0, skipped: 0, failed: 0 });
  const [[, query]] = log;
  assert.deepEqual(query.where, { enabled: true, nextRunAt: { lte: now }, shop: { status: "INSTALLED" } });
});

test("aggregation covers yesterday and today (UTC); cleanup reports what it removed", async () => {
  const log = [];
  const now = new Date("2026-12-22T00:30:00Z");
  const handlers = createHandlers({ db: emptyDb(log), now: () => now });
  assert.deepEqual(await handlers[JOB_NAMES.RUM_AGGREGATE]({}), { yesterday: 0, today: 0 });
  const ranges = log.map(([, args]) => args.where.createdAt.gte.toISOString());
  assert.deepEqual(ranges, ["2026-12-21T00:00:00.000Z", "2026-12-22T00:00:00.000Z"]);
  assert.deepEqual(await handlers[JOB_NAMES.MONITORING_CLEANUP]({}), { samples: 2, daily: 1, crux: 0 });
});

test("recurring jobs need a database client", async () => {
  const handlers = createHandlers();
  for (const name of [JOB_NAMES.SCHEDULE_TICK, JOB_NAMES.RUM_AGGREGATE, JOB_NAMES.MONITORING_CLEANUP]) {
    await assert.rejects(handlers[name]({}), /database client/);
  }
});
