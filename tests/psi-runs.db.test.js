/* eslint-env node */
// Proof that one queued audit makes three independent PageSpeed HTTP
// requests and saves their real median, against a real MySQL test database.
// The real request function (fetchPageSpeed) runs; only `fetch` is mocked,
// so every counted call is an HTTP request as it would leave the server.
// Skipped unless TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findAudit } from "../app/services/audit-store.server.js";
import { processAuditJob, RUN_MARKER_PARAM, startAudit } from "../app/services/run-audit.server.js";
import { fetchPageSpeed } from "../app/services/pagespeed.server.js";
import { ERROR_CODES } from "../app/services/audit-error.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const API_KEY = "test-api-key-123";

// A PageSpeed body for one run, echoing the URL Google was asked to test.
function body(testedUrl, { performance, lcpMs, tbtMs, fetchTime }) {
  const response = mockPsiResponse();
  const lighthouse = response.lighthouseResult;
  lighthouse.categories.performance.score = performance / 100;
  lighthouse.audits["largest-contentful-paint"].numericValue = lcpMs;
  lighthouse.audits["total-blocking-time"].numericValue = tbtMs;
  lighthouse.requestedUrl = testedUrl;
  lighthouse.finalDisplayedUrl = testedUrl;
  lighthouse.fetchTime = fetchTime;
  response.analysisUTCTimestamp = fetchTime;
  return response;
}

// A fetch that records every HTTP request and answers from a script. Each
// entry is run values, or an HTTP status for an error response.
function httpScript(script) {
  const requests = [];
  const fetchImpl = async (requestUrl, init) => {
    const url = new URL(requestUrl);
    requests.push({ testedUrl: url.searchParams.get("url"), apiKeyHeader: init.headers["X-Goog-Api-Key"], query: url.search });
    const next = script[requests.length - 1];
    if (typeof next === "number") return { ok: false, status: next, json: async () => ({ error: { message: "busy" } }) };
    return { ok: true, status: 200, json: async () => body(url.searchParams.get("url"), next) };
  };
  return { requests, fetchImpl };
}

const RUN_1 = { performance: 82, lcpMs: 3200, tbtMs: 8, fetchTime: "2026-12-30T10:00:05.000Z" };
const RUN_2 = { performance: 86, lcpMs: 3600, tbtMs: 9, fetchTime: "2026-12-30T10:00:41.000Z" };
const RUN_3 = { performance: 90, lcpMs: 4000, tbtMs: 15, fetchTime: "2026-12-30T10:01:19.000Z" };

describe("Three independent PageSpeed runs", { skip: skipReason }, () => {
  let testDb;
  let db;
  const originals = {};
  const logged = [];

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    for (const level of ["log", "error"]) {
      originals[level] = console[level];
      console[level] = (...args) => logged.push(args.map(String).join(" "));
    }
  });
  after(async () => {
    Object.assign(console, originals);
    await testDb.cleanup();
  });

  async function queue(shop) {
    const { auditId } = await startAudit({
      db,
      shopDomain: shop,
      url: "https://shop.example.com/products/hat",
      device: "mobile",
      target: { pageType: "product", theme: null, keepRequestedUrl: false, passwordEnabled: false },
      steps: { validatePublicUrl: async (url) => url, checkPageIsReachable: async (url) => url },
      enqueue: async (name, data, options) => ({ id: options.jobId }),
    });
    return auditId;
  }

  const attempt = (auditId, fetchImpl, number = 1) =>
    processAuditJob({
      db,
      data: { auditId },
      attempt: number,
      maxAttempts: 3,
      apiKey: API_KEY,
      steps: {
        validatePublicUrl: async (url) => url,
        checkPageIsReachable: async (url) => url,
        // The real request function, with only the network replaced.
        fetchPageSpeed: (options) => fetchPageSpeed({ ...options, fetchImpl }),
      },
    }).catch((error) => error);

  test("one audit sends exactly three HTTP requests and saves the median of three different runs", async () => {
    const shop = testDb.newShopDomain();
    const auditId = await queue(shop);
    const { requests, fetchImpl } = httpScript([RUN_1, RUN_2, RUN_3]);
    assert.deepEqual(await attempt(auditId, fetchImpl), { status: "COMPLETED" });

    assert.equal(requests.length, 3, "three HTTP requests, no more, no fewer");
    // Each one asks Google for a fresh test: same page, its own marker.
    const markers = requests.map((request) => new URL(request.testedUrl).searchParams.get(RUN_MARKER_PARAM));
    assert.equal(new Set(markers).size, 3);
    for (const request of requests) {
      const tested = new URL(request.testedUrl);
      tested.searchParams.delete(RUN_MARKER_PARAM);
      assert.equal(tested.href, "https://shop.example.com/products/hat");
      assert.equal(request.apiKeyHeader, API_KEY);
      assert.doesNotMatch(request.query, new RegExp(API_KEY), "the key is a header, never in the URL");
    }

    const audit = await findAudit(db, shop, auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.psiRequests, 3);
    // Medians of 82/86/90, 3200/3600/4000 and 8/9/15.
    assert.equal(audit.performanceScore, 86);
    assert.equal(audit.report.metrics.lcpMs, 3600);
    assert.equal(audit.report.metrics.tbtMs, 9);
    assert.deepEqual(audit.report.aggregation, { method: "median", runCount: 3, representativeRun: 2 });

    const runs = audit.report.runs;
    assert.deepEqual(runs.map((run) => run.scores.performance), [82, 86, 90]);
    assert.deepEqual(runs.map((run) => run.metrics.lcpMs), [3200, 3600, 4000]);
    assert.deepEqual(runs.map((run) => run.request.fetchTime), [RUN_1.fetchTime, RUN_2.fetchTime, RUN_3.fetchTime]);
    assert.deepEqual(runs.map((run) => run.request.run), [1, 2, 3]);
    assert.deepEqual(runs.map((run) => run.request.httpStatus), [200, 200, 200]);
    assert.equal(new Set(runs.map((run) => run.request.requestId)).size, 3);
    for (const run of runs) {
      assert.ok(Date.parse(run.request.completedAt) >= Date.parse(run.request.startedAt));
    }
    // The marker is never saved: not in the final URL, not anywhere.
    assert.equal(audit.finalUrl, "https://shop.example.com/products/hat");
    assert.doesNotMatch(JSON.stringify(audit), new RegExp(RUN_MARKER_PARAM));
    // One safe log line per run, without the URL or the key.
    const lines = logged.filter((line) => line.startsWith(`Audit ${auditId} run `));
    assert.equal(lines.length, 3);
    assert.doesNotMatch(lines.join("\n"), /https?:|test-api-key/);
  });

  test("the evidence run is the one closest to the median, whatever the order", async () => {
    const shop = testDb.newShopDomain();
    const auditId = await queue(shop);
    const { fetchImpl } = httpScript([RUN_3, RUN_1, RUN_2]);
    await attempt(auditId, fetchImpl);
    const audit = await findAudit(db, shop, auditId);
    assert.equal(audit.performanceScore, 86);
    assert.equal(audit.report.aggregation.representativeRun, 3, "run 3 scored 86");
    assert.equal(audit.report.metrics.lcpMs, 3600);
  });

  test("a copy of an earlier run is refused, retried, and never saved as a run", async () => {
    const shop = testDb.newShopDomain();
    const auditId = await queue(shop);
    // Google answers the second request with the first run again.
    const first = httpScript([RUN_1, { ...RUN_1 }]);
    const error = await attempt(auditId, first.fetchImpl, 1);
    assert.equal(error.code, ERROR_CODES.DUPLICATE_RUN);
    assert.equal(error.retryable, true);
    let audit = await findAudit(db, shop, auditId);
    assert.equal(audit.status, "QUEUED", "back in the queue for the next attempt");
    assert.equal(audit.completedRuns, 1, "only the independent run is kept");

    const second = httpScript([RUN_2, RUN_3]);
    assert.deepEqual(await attempt(auditId, second.fetchImpl, 2), { status: "COMPLETED" });
    assert.equal(second.requests.length, 2, "the kept run is not repeated");
    audit = await findAudit(db, shop, auditId);
    assert.deepEqual(audit.report.runs.map((run) => run.request.fetchTime), [RUN_1.fetchTime, RUN_2.fetchTime, RUN_3.fetchTime]);
    assert.equal(audit.psiRequests, 4, "the refused copy still counts against the quota");
  });

  test("copies on the last attempt fail the audit instead of showing one result three times", async () => {
    const shop = testDb.newShopDomain();
    const auditId = await queue(shop);
    const copies = httpScript([RUN_1, { ...RUN_1 }]);
    const error = await processAuditJob({
      db,
      data: { auditId },
      attempt: 3,
      maxAttempts: 3,
      apiKey: API_KEY,
      steps: {
        validatePublicUrl: async (url) => url,
        checkPageIsReachable: async (url) => url,
        fetchPageSpeed: (options) => fetchPageSpeed({ ...options, fetchImpl: copies.fetchImpl }),
      },
    }).catch((caught) => caught);
    assert.equal(error.code, ERROR_CODES.DUPLICATE_RUN);
    const audit = await findAudit(db, shop, auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.performanceScore, null);
    assert.equal(audit.report, null);
  });

  test("an HTTP error on run 2 follows the retry policy and keeps run 1", async () => {
    const shop = testDb.newShopDomain();
    const auditId = await queue(shop);
    const failing = httpScript([RUN_1, 503]);
    const error = await attempt(auditId, failing.fetchImpl, 1);
    assert.equal(error.code, ERROR_CODES.UPSTREAM_SERVER_ERROR);
    assert.equal(error.retryable, true);
    let audit = await findAudit(db, shop, auditId);
    assert.equal(audit.status, "QUEUED");
    assert.equal(audit.completedRuns, 1);

    const rest = httpScript([RUN_2, RUN_3]);
    await attempt(auditId, rest.fetchImpl, 2);
    audit = await findAudit(db, shop, auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.performanceScore, 86);
    assert.equal(audit.psiRequests, 4);
  });
});
