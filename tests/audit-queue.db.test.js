/* eslint-env node */
// T-12: queued audits against a real MySQL test database. The queue is
// replaced by a recording function and PageSpeed is mocked; the Redis path is
// covered by audit-queue.redis.test.js. Skipped unless TEST_DATABASE_URL is
// set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  completeAudit,
  failStaleAudits,
  findAudit,
  findAuditStatus,
  findOrCreateShop,
  listAudits,
} from "../app/services/audit-store.server.js";
import { AUDIT_JOB, processAuditJob, startAudit } from "../app/services/run-audit.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";
import { AUDIT_MAX_ATTEMPTS } from "../app/audits/progress.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const realResponse = JSON.parse(
  readFileSync(new URL("./fixtures/psi-lh13-insights.json", import.meta.url), "utf8"),
);

describe("Queued audits", { skip: skipReason }, () => {
  let testDb;
  let db;
  let restoreLog;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    // Failure logs are expected in these tests.
    const original = console.error;
    console.error = () => {};
    restoreLog = () => {
      console.error = original;
    };
  });
  after(async () => {
    restoreLog();
    await testDb.cleanup();
  });

  const steps = (fetchPageSpeed = async () => mockPsiResponse()) => ({
    validatePublicUrl: async (url) => url,
    checkPageIsReachable: async (url) => url,
    fetchPageSpeed,
  });

  async function start(shopDomain, { enqueue, target = null } = {}) {
    const jobs = [];
    const result = await startAudit({
      db,
      shopDomain,
      url: "https://shop.example.com/",
      device: "mobile",
      target,
      steps: steps(),
      enqueue:
        enqueue ??
        (async (name, data, options) => {
          jobs.push({ name, data, options });
          return { id: options.jobId, duplicate: false };
        }),
    });
    return { result, jobs };
  }

  const process = (auditId, { attempt = 1, fetchPageSpeed, maxAttempts = AUDIT_MAX_ATTEMPTS } = {}) =>
    processAuditJob({
      db,
      data: { auditId },
      attempt,
      maxAttempts,
      apiKey: "test-key",
      steps: steps(fetchPageSpeed),
    });

  test("starting an audit records it as QUEUED and queues one job, without waiting", async () => {
    const shop = testDb.newShopDomain();
    const started = Date.now();
    const { result, jobs } = await start(shop, { target: { pageType: "home", theme: null, keepRequestedUrl: true } });
    assert.ok(Date.now() - started < 1000, "returns quickly");

    assert.equal(result.status, "QUEUED");
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "QUEUED");
    assert.ok(audit.runningLock, "holds the lock while queued");
    assert.equal(audit.attempts, 0);

    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].name, AUDIT_JOB);
    assert.deepEqual(jobs[0].data, { auditId: result.auditId, keepRequestedUrl: true });
    assert.equal(jobs[0].options.jobId, `audit-${result.auditId}`);
    assert.equal(jobs[0].options.attempts, AUDIT_MAX_ATTEMPTS);
  });

  test("a second request while one is queued creates no audit and no job", async () => {
    const shop = testDb.newShopDomain();
    const first = await start(shop);
    const second = await start(shop);
    assert.match(second.result.error, /already running/);
    assert.equal(second.jobs.length, 0);
    assert.equal((await listAudits(db, shop)).length, 1);
    assert.equal(first.result.status, "QUEUED");
  });

  test("when the queue is unavailable the audit fails with a clear reason and frees the lock", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop, {
      enqueue: async () => {
        throw new AuditError("The background job service is unavailable. Try again shortly.", {
          code: ERROR_CODES.QUEUE_UNAVAILABLE,
          retryable: true,
        });
      },
    });
    assert.equal(result.status, "FAILED");
    assert.match(result.errorMessage, /background job service/);
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.runningLock, null);
    // The shop can start again.
    assert.equal((await start(shop)).result.status, "QUEUED");
  });

  test("the worker saves the result with the T-13 evidence", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    const outcome = await process(result.auditId, { fetchPageSpeed: async () => realResponse });
    assert.deepEqual(outcome, { status: "COMPLETED" });

    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.runningLock, null);
    assert.equal(audit.attempts, 1);
    assert.ok(audit.startedAt && audit.completedAt);
    assert.equal(audit.report.insights.lcp.phases.length, 4);
    assert.equal(audit.report.insights.renderBlocking[0].durationMs, 316);
  });

  test("a retryable failure is queued again, keeps the lock, and can then succeed", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    const busy = async () => {
      throw new AuditError("Google is busy.", { code: ERROR_CODES.RATE_LIMITED, retryable: true });
    };
    await assert.rejects(process(result.auditId, { attempt: 1, fetchPageSpeed: busy }), { code: ERROR_CODES.RATE_LIMITED });

    let audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "QUEUED");
    assert.ok(audit.runningLock);
    assert.equal(audit.attempts, 1);
    assert.match((await start(shop)).result.error, /already running/);

    await process(result.auditId, { attempt: 2 });
    audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.attempts, 2);
  });

  test("a retryable failure on the last attempt fails the audit", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    const timeout = async () => {
      throw new AuditError("PageSpeed took too long to respond. Try again.", { code: ERROR_CODES.TIMEOUT, retryable: true });
    };
    await assert.rejects(process(result.auditId, { attempt: AUDIT_MAX_ATTEMPTS, fetchPageSpeed: timeout }));
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.errorMessage, "PageSpeed took too long to respond. Try again.");
    assert.equal(audit.runningLock, null);
  });

  test("a non-retryable failure fails at once with a meaningful message", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    const badKey = async () => {
      throw new AuditError("The PageSpeed API key was rejected.", { code: ERROR_CODES.CONFIGURATION_ERROR });
    };
    await assert.rejects(process(result.auditId, { attempt: 1, fetchPageSpeed: badKey }), { code: ERROR_CODES.CONFIGURATION_ERROR });
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.errorMessage, "The PageSpeed API key was rejected.");
    assert.equal(audit.attempts, 1);
  });

  test("a duplicate or late job for a finished audit does nothing", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    await process(result.auditId);
    let calls = 0;
    const outcome = await process(result.auditId, {
      fetchPageSpeed: async () => {
        calls += 1;
        return mockPsiResponse();
      },
    });
    assert.deepEqual(outcome, { status: "SKIPPED" });
    assert.equal(calls, 0);
    assert.deepEqual(await process("no-such-audit"), { status: "SKIPPED" });
  });

  test("a job delivered again after a worker crash completes the audit", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    // The first worker took the audit and died before saving anything.
    await db.auditRun.update({ where: { id: result.auditId }, data: { status: "RUNNING", startedAt: new Date(), attempts: 1 } });
    await process(result.auditId, { attempt: 1 });
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.attempts, 2);
  });

  test("stale audits fail and free the lock; a late result does not overwrite them", async () => {
    const shop = testDb.newShopDomain();
    const now = new Date();
    const running = (await start(shop)).result.auditId;
    await db.auditRun.update({
      where: { id: running },
      data: { status: "RUNNING", startedAt: new Date(now.getTime() - 6 * 60 * 1000) },
    });
    await failStaleAudits(db, shop, now);
    let audit = await findAudit(db, shop, running);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.runningLock, null);
    assert.equal(await completeAudit(db, running, { scores: { performance: 99 }, finalUrl: null }), false);
    assert.equal((await findAudit(db, shop, running)).status, "FAILED");

    // Queued for over 30 minutes: no worker picked it up.
    const queued = (await start(shop)).result.auditId;
    await db.auditRun.update({ where: { id: queued }, data: { createdAt: new Date(now.getTime() - 31 * 60 * 1000) } });
    await failStaleAudits(db, shop, now);
    audit = await findAudit(db, shop, queued);
    assert.equal(audit.status, "FAILED");
    assert.match(audit.errorMessage, /background worker/);
    // A worker that turns up later skips it.
    assert.deepEqual(await process(queued), { status: "SKIPPED" });
  });

  test("a recently started audit is not treated as stale", async () => {
    const shop = testDb.newShopDomain();
    const { result } = await start(shop);
    // Created long ago (waited in the queue) but started just now.
    await db.auditRun.update({
      where: { id: result.auditId },
      data: { status: "RUNNING", startedAt: new Date(), createdAt: new Date(Date.now() - 20 * 60 * 1000) },
    });
    await failStaleAudits(db, shop);
    assert.equal((await findAudit(db, shop, result.auditId)).status, "RUNNING");
  });

  test("progress polling returns status fields for the shop's own audit only", async () => {
    const owner = testDb.newShopDomain();
    const stranger = testDb.newShopDomain();
    await findOrCreateShop(db, stranger);
    const { result } = await start(owner);

    const queued = await findAuditStatus(db, owner, result.auditId);
    assert.equal(queued.status, "QUEUED");
    assert.equal("report" in queued, false);
    assert.equal("runningLock" in queued, false);
    assert.equal(await findAuditStatus(db, stranger, result.auditId), null);

    await process(result.auditId);
    const done = await findAuditStatus(db, owner, result.auditId);
    assert.equal(done.status, "COMPLETED");
    assert.equal(done.performanceScore, 62);
  });

  test("one shop's active audit does not block another shop", async () => {
    const a = testDb.newShopDomain();
    const b = testDb.newShopDomain();
    assert.equal((await start(a)).result.status, "QUEUED");
    assert.equal((await start(b)).result.status, "QUEUED");
  });
});
