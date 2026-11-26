import test from "node:test";
import assert from "node:assert/strict";
import { fetchPageSpeed } from "../app/services/pagespeed.server.js";
import { parsePageSpeedResponse } from "../app/services/psi-report.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const API_KEY = "secret-test-key";
const request = { url: "https://shop.example.com/", strategy: "mobile", apiKey: API_KEY };
const respond = (status, body) => async () =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

test("sends explicit parameters and keeps the key out of the URL", async () => {
  let sent;
  const fetchImpl = async (url, options) => {
    sent = { url, options };
    return new Response(JSON.stringify(mockPsiResponse()));
  };

  await fetchPageSpeed({ ...request, fetchImpl });

  assert.equal(sent.url.searchParams.get("url"), request.url);
  assert.equal(sent.url.searchParams.get("strategy"), "mobile");
  assert.deepEqual(sent.url.searchParams.getAll("category"), [
    "performance",
    "accessibility",
    "best-practices",
    "seo",
  ]);
  assert.equal(sent.url.href.includes(API_KEY), false);
  assert.equal(sent.options.headers["X-Goog-Api-Key"], API_KEY);
});

test("a missing API key fails without calling Google", async () => {
  let called = false;
  await assert.rejects(
    fetchPageSpeed({ ...request, apiKey: "", fetchImpl: async () => (called = true) }),
    /API key is not configured/,
  );
  assert.equal(called, false);
});

test("turns API failures into safe messages", async () => {
  const cases = [
    [respond(429, { error: { message: "Quota exceeded" } }), /quota/],
    [respond(400, { error: { message: "API key not valid." } }), /rejected the PageSpeed API key/],
    [respond(403, {}), /rejected the PageSpeed API key/],
    [respond(500, { error: { message: `Lighthouse failed ${API_KEY}` } }), /could not analyse/],
    [respond(503, "<html>down</html>"), /unavailable/],
    [respond(200, "not json"), /unreadable/],
    [async () => { throw new TypeError(`fetch failed ${API_KEY}`); }, /could not reach/],
    [async () => { throw new DOMException("t", "TimeoutError"); }, /too long/],
  ];

  for (const [fetchImpl, expected] of cases) {
    await assert.rejects(fetchPageSpeed({ ...request, fetchImpl }), (error) => {
      assert.equal(error.name, "AuditError");
      assert.match(error.message, expected);
      assert.equal(error.message.includes(API_KEY), false);
      return true;
    });
  }
});

test("extracts scores, lab metrics and failing diagnostics", () => {
  const report = parsePageSpeedResponse(mockPsiResponse());

  assert.deepEqual(report.scores, {
    performance: 62,
    accessibility: 88,
    bestPractices: 92,
    seo: 0, // a real zero is kept
  });
  assert.equal(report.metrics.lcpMs, 3300);
  assert.equal(report.metrics.cls, 0);
  // Worst first; passing, unscored, metric and hidden audits are left out.
  assert.deepEqual(
    report.diagnostics.map((d) => d.id),
    ["unused-javascript", "render-blocking-insight"],
  );
  assert.equal(report.diagnostics[1].description, "Requests are blocking the first paint.");
  assert.equal(report.diagnostics[0].description, "Remove unused code.");
});

test("missing values stay null instead of becoming zero", () => {
  const response = mockPsiResponse();
  delete response.lighthouseResult.categories.seo;
  response.lighthouseResult.categories.accessibility.score = null;
  delete response.lighthouseResult.audits["total-blocking-time"];

  const report = parsePageSpeedResponse(response);

  assert.equal(report.scores.seo, null);
  assert.equal(report.scores.accessibility, null);
  assert.equal(report.metrics.tbtMs, null);
});

test("rejects incomplete and failed results", () => {
  assert.throws(() => parsePageSpeedResponse({}), /incomplete/);
  assert.throws(
    () => parsePageSpeedResponse({ lighthouseResult: { categories: {}, audits: {} } }),
    /no scores or metrics/,
  );
  assert.throws(
    () => parsePageSpeedResponse({ lighthouseResult: { runtimeError: { code: "NO_FCP" } } }),
    /NO_FCP/,
  );
});
