/* eslint-env node */
// T-11 against a real Redis server: jobs survive a producer restart,
// duplicates are ignored, retries follow `retryable`, and the worker closes
// gracefully. Skipped unless TEST_REDIS_DB is set (a Redis database number
// different from REDIS_DB). Every run uses its own key prefix and removes its
// keys afterwards, so the development queue is never touched.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { QueueEvents } from "bullmq";

import { QUEUE_NAME, getRedisOptions } from "../app/jobs/config.server.js";
import { createQueue, enqueueJob } from "../app/jobs/queue.server.js";
import { closeWorker, createWorker } from "../app/jobs/worker.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";

const testDb = process.env.TEST_REDIS_DB;
const baseOptions = getRedisOptions();
const skipReason =
  testDb === undefined
    ? "TEST_REDIS_DB is not set"
    : Number(testDb) === baseOptions.db
      ? "TEST_REDIS_DB must differ from REDIS_DB"
      : false;

describe("Background jobs on Redis", { skip: skipReason }, () => {
  const redis = { ...baseOptions, db: Number(testDb) };
  const prefix = `konvert-test-${randomUUID().slice(0, 8)}`;
  let queue;
  let events;
  const workers = [];

  // Closes earlier workers first, so a job is never taken by a worker that
  // lacks its handler.
  const startWorker = async (handlers) => {
    for (const old of workers.splice(0)) await old.close();
    const worker = createWorker({ redis, prefix, handlers, log: () => {} });
    workers.push(worker);
    return worker;
  };
  const finished = async (id, timeout = 10_000) => (await queue.getJob(id)).waitUntilFinished(events, timeout);

  before(async () => {
    queue = createQueue({ redis, prefix });
    events = new QueueEvents(QUEUE_NAME, { connection: { ...redis, maxRetriesPerRequest: null }, prefix });
    await events.waitUntilReady();
  });

  after(async () => {
    await Promise.allSettled(workers.map((worker) => worker.close(true)));
    await queue.obliterate({ force: true });
    await Promise.allSettled([queue.close(), events.close()]);
  });

  test("a job added before a restart is processed by a worker started later", async () => {
    // The "web app" adds a job and goes away before any worker exists.
    const producer = createQueue({ redis, prefix });
    const { id } = await enqueueJob("echo", { value: 7 }, { jobId: "echo-restart", queue: producer });
    await producer.close();
    assert.equal(await queue.getJobState(id), "waiting");

    await startWorker({ echo: async (data) => ({ doubled: data.value * 2 }) });
    assert.deepEqual(await finished(id), { doubled: 14 });
  });

  test("a second job with the same ID is not created", async () => {
    // No worker may take this job (the previous test's worker is still running).
    for (const old of workers.splice(0)) await old.close();
    const first = await enqueueJob("never-run", { n: 1 }, { jobId: "dup-check", queue });
    const second = await enqueueJob("never-run", { n: 2 }, { jobId: "dup-check", queue });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.id, first.id);
    assert.deepEqual((await queue.getJob("dup-check")).data, { n: 1 });
    await (await queue.getJob("dup-check")).remove();
  });

  test("retryable failures are retried; non-retryable and unknown jobs are not", async () => {
    let calls = 0;
    await startWorker({
      flaky: async () => {
        calls += 1;
        if (calls === 1) throw new AuditError("busy", { code: ERROR_CODES.RATE_LIMITED, retryable: true });
        return { calls };
      },
      broken: async () => {
        throw new AuditError("bad", { code: ERROR_CODES.INVALID_URL });
      },
    });
    const fast = { attempts: 3, backoff: { type: "fixed", delay: 50 } };
    await queue.add("flaky", {}, { jobId: "retry-flaky", ...fast });
    await queue.add("broken", {}, { jobId: "retry-broken", ...fast });
    await queue.add("unknown-type", {}, { jobId: "retry-unknown", ...fast });

    assert.deepEqual(await finished("retry-flaky"), { calls: 2 });
    await assert.rejects(finished("retry-broken"));
    await assert.rejects(finished("retry-unknown"));
    assert.equal((await queue.getJob("retry-broken")).attemptsMade, 1);
    assert.equal((await queue.getJob("retry-unknown")).attemptsMade, 1);
  });

  test("closing the worker waits for the running job to finish", async () => {
    let release;
    const started = new Promise((resolve) => {
      release = resolve;
    });
    const worker = await startWorker({
      slow: async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { done: true };
      },
    });
    await enqueueJob("slow", {}, { jobId: "slow-close", queue });
    await started;
    assert.equal(await closeWorker(worker, 5_000), true);
    assert.equal(await queue.getJobState("slow-close"), "completed");
  });
});
