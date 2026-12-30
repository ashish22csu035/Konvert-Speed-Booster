/* eslint-env node */
// T-16: three PageSpeed runs per queued audit, resumed after failures,
// against a real MySQL test database (PageSpeed mocked). Skipped unless
// TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findAudit, findAuditStatus } from "../app/services/audit-store.server.js";
import {
  MAX_PSI_REQUESTS_PER_HOUR,
  processAuditJob,
  startAudit,
} from "../app/services/run-audit.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";
import { AUDIT_MAX_ATTEMPTS, describeProgress } from "../app/audits/progress.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";
import { createHandlers, JOB_NAMES } from "../app/jobs/handlers.server.js";

// A PageSpeed response with a chosen performance score and LCP.
function response(performance, lcpMs) {
  const body = mockPsiResponse();
  body.lighthouseResult.categories.performance.score = performance / 100;
  body.lighthouseResult.audits["largest-contentful-paint"].numericValue = lcpMs;
  return body;
}

const busy = () => new AuditError("Google is busy.", { code: ERROR_CODES.RATE_LIMITED, retryable: true });
const fatal = () => new AuditError("The PageSpeed API key was rejected.", { code: ERROR_CODES.CONFIGURATION_ERROR });

describe("Three-run median audits", { skip: skipReason }, () => {
  let testDb;
  let db;
  let restoreLog;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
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

  // fetchPageSpeed that answers from a script: each entry is a response or
  // an error factory; calls are counted.
  function scripted(script) {
    const calls = { count: 0 };
    const fetchPageSpeed = async () => {
      const next = script[calls.count];
      calls.count += 1;
      if (typeof next === "function") throw next();
      return next ?? response(60, 3000);
    };
    return { calls, fetchPageSpeed };
  }

  const steps = (fetchPageSpeed) => ({
    validatePublicUrl: async (url) => url,
    checkPageIsReachable: async (url) => url,
    fetchPageSpeed,
  });

  async function queued(shopDomain = testDb.newShopDomain()) {
    const result = await startAudit({
      db,
      shopDomain,
      url: "https://shop.example.com/products/a",
      device: "mobile",
      steps: steps(async () => response(50, 3000)),
      enqueue: async (name, data, options) => ({ id: options.jobId, duplicate: false }),
    });
    return { shopDomain, auditId: result.auditId };
  }

  const process = (auditId, fetchPageSpeed, { attempt = 1, fieldData = null } = {}) =>
    processAuditJob({
      db,
      data: { auditId },
      attempt,
      maxAttempts: AUDIT_MAX_ATTEMPTS,
      apiKey: "test-key",
      steps: steps(fetchPageSpeed),
      fieldData,
    });

  test("a queued audit makes three runs and saves their median, keeping each run", async () => {
    const { shopDomain, auditId } = await queued();
    const { calls, fetchPageSpeed } = scripted([response(40, 5000), response(70, 2500), response(55, 3100)]);
    assert.deepEqual(await process(auditId, fetchPageSpeed), { status: "COMPLETED" });
    assert.equal(calls.count, 3);

    const audit = await findAudit(db, shopDomain, auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.runCount, 3);
    assert.equal(audit.completedRuns, 3);
    assert.equal(audit.psiRequests, 3);
    assert.equal(audit.performanceScore, 55, "median score");
    assert.equal(audit.report.metrics.lcpMs, 3100, "median LCP");
    assert.deepEqual(audit.report.aggregation, { method: "median", runCount: 3, representativeRun: 3 });
    assert.deepEqual(audit.report.runs.map((run) => run.scores.performance), [40, 70, 55]);
    assert.deepEqual(audit.report.runs.map((run) => run.run), [1, 2, 3]);
    assert.equal("runResults" in audit, false, "in-progress runs are not returned");
    const raw = await db.auditRun.findUnique({ where: { id: auditId } });
    assert.equal(raw.runResults, null, "partial runs are cleared");
  });

  for (const failingRun of [1, 2, 3]) {
    test(`a retryable failure on run ${failingRun} keeps earlier runs and the retry does not repeat them`, async () => {
      const { shopDomain, auditId } = await queued();
      const script = [response(40, 5000), response(70, 2500), response(55, 3100)];
      script.splice(failingRun - 1, 0, busy);
      const first = scripted(script.slice(0, failingRun));
      await assert.rejects(process(auditId, first.fetchPageSpeed, { attempt: 1 }), { code: ERROR_CODES.RATE_LIMITED });

      let audit = await findAudit(db, shopDomain, auditId);
      assert.equal(audit.status, "QUEUED");
      assert.equal(audit.completedRuns, failingRun - 1);
      assert.equal(audit.performanceScore, null, "no median from partial runs");
      const status = await findAuditStatus(db, shopDomain, auditId);
      assert.equal(status.completedRuns, failingRun - 1);

      const second = scripted(script.slice(failingRun));
      await process(auditId, second.fetchPageSpeed, { attempt: 2 });
      assert.equal(second.calls.count, 3 - (failingRun - 1), "finished runs are not repeated");
      audit = await findAudit(db, shopDomain, auditId);
      assert.equal(audit.status, "COMPLETED");
      assert.equal(audit.performanceScore, 55);
      assert.equal(audit.psiRequests, 4, "the failed request counts too");
      assert.deepEqual(audit.report.runs.map((run) => run.scores.performance), [40, 70, 55]);
    });
  }

  test("a non-retryable failure on run 2 fails the audit without a median", async () => {
    const { shopDomain, auditId } = await queued();
    const { calls, fetchPageSpeed } = scripted([response(40, 5000), fatal]);
    await assert.rejects(process(auditId, fetchPageSpeed), { code: ERROR_CODES.CONFIGURATION_ERROR });
    assert.equal(calls.count, 2);
    const audit = await findAudit(db, shopDomain, auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.performanceScore, null);
    assert.equal(audit.report, null);
    assert.equal(audit.completedRuns, 1);
    assert.equal(audit.runningLock, null);
    const raw = await db.auditRun.findUnique({ where: { id: auditId } });
    assert.equal(raw.runResults, null);
  });

  test("retries exhausted on run 3 fail the audit; no partial median is saved", async () => {
    const { shopDomain, auditId } = await queued();
    await process(auditId, scripted([response(40, 5000), response(70, 2500), busy]).fetchPageSpeed, { attempt: 1 }).catch(() => {});
    await process(auditId, scripted([busy]).fetchPageSpeed, { attempt: 2 }).catch(() => {});
    await assert.rejects(process(auditId, scripted([busy]).fetchPageSpeed, { attempt: 3 }));
    const audit = await findAudit(db, shopDomain, auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.performanceScore, null);
    assert.equal(audit.psiRequests, 5, "every request sent is counted");
  });

  test("a job redelivered after a worker crash resumes after the saved runs", async () => {
    // The first worker saved two runs, then died (process killed) before
    // finishing: the audit is still RUNNING with two saved runs.
    const runs = [
      { scores: { performance: 40 }, metrics: { lcpMs: 5000 }, finalUrl: null },
      { scores: { performance: 70 }, metrics: { lcpMs: 2500 }, finalUrl: null },
    ];
    const crashed = await queued();
    await db.auditRun.update({
      where: { id: crashed.auditId },
      data: { status: "RUNNING", startedAt: new Date(), attempts: 1, runResults: runs, completedRuns: 2 },
    });
    const { calls, fetchPageSpeed } = scripted([response(55, 3100)]);
    await process(crashed.auditId, fetchPageSpeed, { attempt: 1 });
    assert.equal(calls.count, 1, "only the missing run is made");
    const audit = await findAudit(db, crashed.shopDomain, crashed.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.performanceScore, 55);
    assert.equal(audit.report.metrics.lcpMs, 3100);
  });

  test("a duplicate job after completion makes no PageSpeed request", async () => {
    const { auditId } = await queued();
    await process(auditId, scripted([]).fetchPageSpeed);
    const { calls, fetchPageSpeed } = scripted([]);
    assert.deepEqual(await process(auditId, fetchPageSpeed), { status: "SKIPPED" });
    assert.equal(calls.count, 0);
  });

  test("progress shows the current run while running", async () => {
    const { shopDomain, auditId } = await queued();
    await db.auditRun.update({ where: { id: auditId }, data: { status: "RUNNING", completedRuns: 1, startedAt: new Date() } });
    const status = await findAuditStatus(db, shopDomain, auditId);
    assert.match(describeProgress(status, null), /^Run 2 of 3/);
  });

  test("an audit progressing for longer than five minutes is not failed as stale", async () => {
    const { shopDomain, auditId } = await queued();
    await db.auditRun.update({
      where: { id: auditId },
      data: { status: "RUNNING", startedAt: new Date(Date.now() - 6 * 60 * 1000), progressAt: new Date() },
    });
    assert.equal((await findAudit(db, shopDomain, auditId)).status, "RUNNING");
  });

  test("the hourly PageSpeed request limit counts runs, not only audits", async () => {
    const shopDomain = testDb.newShopDomain();
    const { auditId } = await queued(shopDomain);
    await process(auditId, scripted([]).fetchPageSpeed);
    // Pretend the shop already sent almost the whole hour's requests.
    await db.auditRun.update({ where: { id: auditId }, data: { psiRequests: MAX_PSI_REQUESTS_PER_HOUR - 2 } });
    const refused = await startAudit({
      db,
      shopDomain,
      url: "https://shop.example.com/",
      device: "mobile",
      steps: steps(async () => response(50, 3000)),
      enqueue: async (name, data, options) => ({ id: options.jobId }),
    });
    assert.match(refused.error, /PageSpeed requests for this hour/);
  });

  test("field data is saved with the audit, and a field data error does not fail it", async () => {
    const ok = await queued();
    const fieldData = async ({ shopId, url, device }) => {
      assert.ok(shopId);
      assert.equal(url, "https://shop.example.com/products/a");
      assert.equal(device, "MOBILE");
      return { status: "AVAILABLE", data: { scope: "origin", metrics: { lcp: { p75: 2100 } } }, fetchedAt: "2026-12-22T00:00:00.000Z" };
    };
    await process(ok.auditId, scripted([]).fetchPageSpeed, { fieldData });
    let audit = await findAudit(db, ok.shopDomain, ok.auditId);
    assert.equal(audit.report.crux.status, "AVAILABLE");
    assert.equal(audit.report.crux.data.scope, "origin");

    const broken = await queued();
    await process(broken.auditId, scripted([]).fetchPageSpeed, {
      fieldData: async () => {
        throw new AuditError("Google refused the Chrome UX Report request.", { code: ERROR_CODES.CONFIGURATION_ERROR });
      },
    });
    audit = await findAudit(db, broken.shopDomain, broken.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.report.crux.status, "ERROR");
    assert.match(audit.report.crux.message, /Chrome UX Report/);
  });

  test("the audit job handler runs the follow-up only after a completed audit", async () => {
    const followed = [];
    const followUp = async (client, auditId) => followed.push(auditId);
    const job = { attemptsMade: 0, opts: { attempts: AUDIT_MAX_ATTEMPTS } };
    const ok = await queued();
    const handlers = createHandlers({ db, getApiKey: () => "test-key", steps: steps(scripted([]).fetchPageSpeed), fieldData: null, followUp });
    assert.equal((await handlers[JOB_NAMES.AUDIT_RUN]({ auditId: ok.auditId }, job)).status, "COMPLETED");
    assert.deepEqual(followed, [ok.auditId]);

    const bad = await queued();
    const failing = createHandlers({ db, getApiKey: () => "test-key", steps: steps(scripted([fatal]).fetchPageSpeed), fieldData: null, followUp });
    await failing[JOB_NAMES.AUDIT_RUN]({ auditId: bad.auditId }, job).catch(() => {});
    assert.deepEqual(followed, [ok.auditId], "no follow-up for a failed audit");
  });
});
