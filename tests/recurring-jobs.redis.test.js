/* eslint-env node */
// T-29 / T-30 recurring jobs against a real Redis server: registration on
// every worker start never duplicates schedulers, scheduled jobs reach a
// worker, and a worker whose Redis connection is cut reconnects and keeps
// processing. Skipped unless TEST_REDIS_DB is set (a database other than
// REDIS_DB); a unique key prefix is used and removed afterwards, and only
// this test's own connections are cut.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import IORedis from "ioredis";

import { getRedisOptions } from "../app/jobs/config.server.js";
import { createQueue, enqueueJob } from "../app/jobs/queue.server.js";
import { createWorker } from "../app/jobs/worker.js";
import { RECURRING_JOBS, registerRecurringJobs } from "../app/jobs/schedulers.server.js";

const testDb = process.env.TEST_REDIS_DB;
const baseOptions = getRedisOptions();
const skipReason =
  testDb === undefined
    ? "TEST_REDIS_DB is not set"
    : Number(testDb) === baseOptions.db
      ? "TEST_REDIS_DB must differ from REDIS_DB"
      : false;

async function waitFor(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("Recurring jobs on Redis", { skip: skipReason }, () => {
  const redis = { ...baseOptions, db: Number(testDb) };
  const prefix = `konvert-test-${randomUUID().slice(0, 8)}`;
  let queue;
  let admin;
  const workers = [];

  before(async () => {
    queue = createQueue({ redis, prefix });
    await queue.waitUntilReady();
    admin = new IORedis(redis);
  });

  after(async () => {
    await Promise.allSettled(workers.map((worker) => worker.close(true)));
    await queue.obliterate({ force: true });
    await Promise.allSettled([queue.close(), admin.quit()]);
  });

  test("registering on every worker start keeps exactly one scheduler per recurring job", async () => {
    // Three "restarts", each with its own queue connection, as worker.js does.
    for (let start = 0; start < 3; start += 1) {
      const startupQueue = createQueue({ redis, prefix });
      await startupQueue.waitUntilReady();
      await registerRecurringJobs(startupQueue);
      await startupQueue.close();
    }
    const schedulers = await queue.getJobSchedulers();
    assert.deepEqual(schedulers.map((item) => item.key).sort(), ["monitoring-cleanup", "rum-aggregate", "schedule-tick"]);
    const tick = schedulers.find((item) => item.key === RECURRING_JOBS.SCHEDULE_TICK.name);
    assert.equal(Number(tick.every), RECURRING_JOBS.SCHEDULE_TICK.every);
  });

  test("scheduled jobs reach a worker, which runs each recurring handler", async () => {
    const ran = [];
    const handler = (name) => async () => (ran.push(name), { ok: true });
    workers.push(
      createWorker({
        redis,
        prefix,
        handlers: Object.fromEntries(Object.values(RECURRING_JOBS).map(({ name }) => [name, handler(name)])),
        log: () => {},
      }),
    );
    await waitFor(() => ran.length >= 3);
    assert.deepEqual([...new Set(ran)].sort(), ["monitoring-cleanup", "rum-aggregate", "schedule-tick"]);
  });

  test("a worker whose Redis connection is cut reconnects and processes the next job", async () => {
    // Only this worker may take the job (the previous test's has no echo handler).
    for (const old of workers.splice(0)) await old.close();
    await queue.removeJobScheduler(RECURRING_JOBS.SCHEDULE_TICK.name);
    await queue.removeJobScheduler(RECURRING_JOBS.RUM_AGGREGATE.name);
    await queue.removeJobScheduler(RECURRING_JOBS.MONITORING_CLEANUP.name);
    const worker = createWorker({ redis, prefix, handlers: { echo: async (data) => ({ echo: data.value }) }, log: () => {} });
    workers.push(worker);
    await worker.waitUntilReady();

    // Cut every connection named with this test's prefix (only ours).
    const clients = (await admin.client("LIST")).split("\n");
    const ids = clients
      .filter((line) => (/ name=(\S*)/.exec(line)?.[1] ?? "").startsWith(prefix))
      .map((line) => / id=(\d+)|^id=(\d+)/.exec(line))
      .map((match) => match?.[1] ?? match?.[2])
      .filter(Boolean);
    assert.ok(ids.length > 0, "found this test's connections");
    for (const id of ids) await admin.client("KILL", "ID", id);

    const { id } = await enqueueJob("echo", { value: 42 }, { jobId: "after-interruption", queue });
    let state;
    const job = await waitFor(async () => {
      const current = await queue.getJob(id);
      state = await current?.getState();
      return state === "completed" ? current : null;
    }).catch((error) => {
      throw new Error(`${error.message}; job state ${state}`);
    });
    assert.deepEqual(job.returnvalue, { echo: 42 });
  });
});
