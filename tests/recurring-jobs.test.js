// The recurring jobs' registration and handlers, with fakes (no Redis, no
// database).
import { test } from "node:test";
import assert from "node:assert/strict";
import { RETIRED_JOB_SCHEDULERS, registerRecurringJobs } from "../app/jobs/schedulers.server.js";
import { createHandlers, JOB_NAMES } from "../app/jobs/handlers.server.js";

test("recurring jobs are registered by fixed scheduler IDs, and schedulers of removed features are deleted", async () => {
  const calls = [];
  const removed = [];
  const queue = {
    upsertJobScheduler: async (...args) => calls.push(args),
    removeJobScheduler: async (id) => removed.push(id),
  };
  assert.deepEqual(await registerRecurringJobs(queue), ["field-data-cleanup"]);
  assert.deepEqual(removed, [...RETIRED_JOB_SCHEDULERS]);
  await registerRecurringJobs(queue);
  assert.equal(calls.length, 2);
  for (const [id, repeat, template] of calls) {
    assert.equal(id, "field-data-cleanup", "the same ID each time, so restarts replace instead of duplicating");
    assert.equal(template.name, id);
    assert.deepEqual(template.data, {}, "no shop data or secrets in recurring jobs");
    assert.equal(template.opts.attempts, 1);
    assert.equal(repeat.every, 24 * 60 * 60 * 1000);
  }
});

test("no handler is left for the removed jobs", () => {
  assert.deepEqual(Object.keys(createHandlers()).sort(), ["audit-run", "field-data-cleanup", "system-ping"]);
});

test("the cleanup deletes only CrUX cache entries older than 7 days and reports how many", async () => {
  const log = [];
  const db = { cruxSnapshot: { deleteMany: async (args) => (log.push(args), { count: 2 }) } };
  const handlers = createHandlers({ db, now: () => new Date("2026-12-22T00:30:00Z") });
  assert.deepEqual(await handlers[JOB_NAMES.FIELD_DATA_CLEANUP]({}), { crux: 2 });
  assert.equal(log[0].where.fetchedAt.lt.toISOString(), "2026-12-15T00:30:00.000Z");
});

test("recurring jobs need a database client", async () => {
  await assert.rejects(createHandlers()[JOB_NAMES.FIELD_DATA_CLEANUP]({}), /database client/);
});
