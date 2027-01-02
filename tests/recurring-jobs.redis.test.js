/* eslint-env node */
// Recurring jobs against a real Redis server: registration on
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
import { RECURRING_JOBS, RETIRED_JOB_SCHEDULERS, registerRecurringJobs } from "../app/jobs/schedulers.server.js";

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

  test("schedulers left by earlier versions are removed when the worker starts", async () => {
    for (const id of RETIRED_JOB_SCHEDULERS) await queue.upsertJobScheduler(id, { every: 3600000 }, { name: id, data: {} });
    assert.equal((await queue.getJobSchedulers()).length, RETIRED_JOB_SCHEDULERS.length);
    await registerRecurringJobs(queue);
    assert.deepEqual((await queue.getJobSchedulers()).map((item) => item.key), ["field-data-cleanup"]);
    const delayed = await queue.getJobs(["delayed"]);
    assert.ok(delayed.every((job) => job.name === "field-data-cleanup"), "no future run of a removed scheduler is left");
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
    assert.deepEqual(schedulers.map((item) => item.key), ["field-data-cleanup"]);
    assert.equal(Number(schedulers[0].every), RECURRING_JOBS.FIELD_DATA_CLEANUP.every);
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
    await waitFor(() => ran.length >= 1);
    assert.deepEqual([...new Set(ran)], ["field-data-cleanup"]);
  });

  test("a worker whose Redis connection is cut reconnects and processes the next job", async () => {
    // Only this worker may take the job (the previous test's has no echo handler).
    for (const old of workers.splice(0)) await old.close();
    await queue.removeJobScheduler(RECURRING_JOBS.FIELD_DATA_CLEANUP.name);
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
      // State first: a job read before it finished has no result yet.
      state = await queue.getJobState(id);
      return state === "completed" ? queue.getJob(id) : null;
    }).catch((error) => {
      throw new Error(`${error.message}; job state ${state}`);
    });
    assert.deepEqual(job.returnvalue, { echo: 42 });
  });
});
