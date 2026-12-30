/* eslint-env node */
// T-12 end to end: startAudit (web) → Redis → BullMQ worker → MySQL, with
// PageSpeed mocked. Needs both TEST_DATABASE_URL (see tests/helpers/test-db.js)
// and TEST_REDIS_DB (a Redis database other than REDIS_DB); skipped otherwise.
// Uses its own Redis key prefix and removes its keys afterwards.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { createTestDatabase, skipReason as dbSkip } from "./helpers/test-db.js";
import { getRedisOptions } from "../app/jobs/config.server.js";
import { createQueue, enqueueJob } from "../app/jobs/queue.server.js";
import { createWorker } from "../app/jobs/worker.js";
import { createHandlers } from "../app/jobs/handlers.server.js";
import { startAudit } from "../app/services/run-audit.server.js";
import { findAuditStatus } from "../app/services/audit-store.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";
import { MEDIAN_RUNS } from "../app/audits/median.js";

const redisDb = process.env.TEST_REDIS_DB;
const base = getRedisOptions();
const skipReason =
  dbSkip ||
  (redisDb === undefined
    ? "TEST_REDIS_DB is not set"
    : Number(redisDb) === base.db
      ? "TEST_REDIS_DB must differ from REDIS_DB"
      : false);

describe("Audits through Redis and the worker", { skip: skipReason }, () => {
  const redis = { ...base, db: Number(redisDb) };
  const prefix = `konvert-test-${randomUUID().slice(0, 8)}`;
  let testDb;
  let db;
  let queue;
  let worker = null;
  let restoreLog;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    queue = createQueue({ redis, prefix });
    const original = console.error;
    console.error = () => {};
    restoreLog = () => {
      console.error = original;
    };
  });
  after(async () => {
    restoreLog();
    if (worker) await worker.close(true);
    await queue.obliterate({ force: true });
    await queue.close();
    await testDb.cleanup();
  });

  const startWorker = async (fetchPageSpeed) => {
    if (worker) await worker.close();
    const steps = {
      validatePublicUrl: async (url) => url,
      checkPageIsReachable: async (url) => url,
      fetchPageSpeed,
    };
    worker = createWorker({ redis, prefix, handlers: createHandlers({ db, getApiKey: () => "k", steps, fieldData: null }), log: () => {} });
    await worker.waitUntilReady();
  };

  const start = (shopDomain, enqueue = (name, data, options) => enqueueJob(name, data, { ...options, queue })) =>
    startAudit({
      db,
      shopDomain,
      url: "https://shop.example.com/",
      device: "mobile",
      steps: { validatePublicUrl: async (url) => url },
      enqueue,
    });

  // Polls the status the way the page does, until the audit has finished.
  async function waitForFinish(shopDomain, auditId, timeoutMs = 15_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const status = await findAuditStatus(db, shopDomain, auditId);
      if (status && !["QUEUED", "RUNNING"].includes(status.status)) return status;
      if (Date.now() > deadline) throw new Error(`still ${status?.status}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  test("an audit queued while no worker runs is processed once a worker starts", async () => {
    const shop = testDb.newShopDomain();
    const started = Date.now();
    const result = await start(shop);
    assert.ok(Date.now() - started < 1000, "the web request returns quickly");
    assert.equal(result.status, "QUEUED");
    assert.equal(await queue.getJobState(`audit-${result.auditId}`), "waiting");

    await startWorker(async () => mockPsiResponse());
    const finished = await waitForFinish(shop, result.auditId);
    assert.equal(finished.status, "COMPLETED");
    assert.equal(finished.performanceScore, 62);
    // The job finishes just after the audit row: the handler then runs the
    // follow-up (regression alerts, fix verification).
    let state;
    for (let tries = 0; tries < 100 && state !== "completed"; tries += 1) {
      state = await queue.getJobState(`audit-${result.auditId}`);
      if (state !== "completed") await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(state, "completed");
  });

  test("BullMQ retries a retryable PageSpeed failure and the audit completes", async () => {
    let calls = 0;
    await startWorker(async () => {
      calls += 1;
      if (calls === 1) throw new AuditError("Google is busy.", { code: ERROR_CODES.RATE_LIMITED, retryable: true });
      return mockPsiResponse();
    });
    const shop = testDb.newShopDomain();
    // Same job as startAudit queues, with a short backoff for the test.
    const result = await start(shop, (name, data, options) =>
      queue.add(name, data, { ...options, backoff: { type: "fixed", delay: 100 } }),
    );
    const finished = await waitForFinish(shop, result.auditId);
    assert.equal(finished.status, "COMPLETED");
    assert.equal(finished.attempts, 2);
    // T-16: the failed first request, then the retry's three runs.
    assert.equal(calls, 1 + MEDIAN_RUNS);
  });

  test("a non-retryable failure ends the job and the audit after one attempt", async () => {
    let calls = 0;
    await startWorker(async () => {
      calls += 1;
      throw new AuditError("The PageSpeed API key was rejected.", { code: ERROR_CODES.CONFIGURATION_ERROR });
    });
    const shop = testDb.newShopDomain();
    const result = await start(shop);
    const finished = await waitForFinish(shop, result.auditId);
    assert.equal(finished.status, "FAILED");
    assert.equal(finished.errorMessage, "The PageSpeed API key was rejected.");
    assert.equal(calls, 1);
    const job = await queue.getJob(`audit-${result.auditId}`);
    assert.equal(await job.getState(), "failed");
    assert.equal(job.attemptsMade, 1);
  });

  test("queueing the same audit twice runs it once", async () => {
    let calls = 0;
    await startWorker(async () => {
      calls += 1;
      return mockPsiResponse();
    });
    const shop = testDb.newShopDomain();
    let duplicate = null;
    const result = await start(shop, async (name, data, options) => {
      const first = await enqueueJob(name, data, { ...options, queue });
      duplicate = await enqueueJob(name, data, { ...options, queue });
      return first;
    });
    await waitForFinish(shop, result.auditId);
    assert.equal(duplicate.duplicate, true);
    // One audit: its three runs (T-16), not six.
    assert.equal(calls, MEDIAN_RUNS);
  });
});
