// T-14: Chrome UX Report parsing, fallback and error handling, with a mocked
// API (no network).
import test from "node:test";
import assert from "node:assert/strict";
import {
  categorize,
  cruxTargets,
  FIELD_METRICS,
  fetchFieldData,
  parseCruxRecord,
} from "../app/services/crux.server.js";
import { ERROR_CODES } from "../app/services/audit-error.server.js";

const SECRET = "crux-key-not-real";

// A record in the documented API shape (CLS p75 arrives as a string).
export function cruxBody({ url, origin, formFactor = "PHONE" } = {}) {
  const histogram = (good, ni, poor) => [
    { start: 0, end: 1, density: good },
    { start: 1, end: 2, density: ni },
    { start: 2, density: poor },
  ];
  return {
    record: {
      key: { formFactor, ...(url ? { url } : { origin }) },
      metrics: {
        largest_contentful_paint: { histogram: histogram(0.7, 0.2, 0.1), percentiles: { p75: 2600 } },
        interaction_to_next_paint: { histogram: histogram(0.8, 0.15, 0.05), percentiles: { p75: 180 } },
        cumulative_layout_shift: { histogram: histogram(0.6, 0.3, 0.1), percentiles: { p75: "0.27" } },
        first_contentful_paint: { histogram: histogram(0.75, 0.2, 0.05), percentiles: { p75: 1500 } },
        experimental_time_to_first_byte: { histogram: histogram(0.5, 0.4, 0.1), percentiles: { p75: 900 } },
      },
      collectionPeriod: {
        firstDate: { year: 2026, month: 11, day: 23 },
        lastDate: { year: 2026, month: 12, day: 20 },
      },
    },
  };
}

const json = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });
const notFound = () => json(404, { error: { code: 404, status: "NOT_FOUND" } });

function fakeFetch(answers) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url: String(url), init, body: JSON.parse(init.body) });
    const answer = answers[calls.length - 1];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { calls, impl };
}

test("parses p75, categories, distributions and the collection period", () => {
  const parsed = parseCruxRecord(cruxBody({ url: "https://a.example/" }), "url");
  assert.equal(parsed.scope, "url");
  assert.equal(parsed.key, "https://a.example/");
  assert.deepEqual(parsed.collectionPeriod, { firstDate: "2026-11-23", lastDate: "2026-12-20" });
  assert.deepEqual(parsed.metrics.lcp, {
    p75: 2600,
    category: "NEEDS_IMPROVEMENT",
    distribution: { good: 0.7, needsImprovement: 0.2, poor: 0.1 },
  });
  assert.equal(parsed.metrics.inp.category, "GOOD");
  assert.equal(parsed.metrics.cls.p75, 0.27);
  assert.equal(parsed.metrics.cls.category, "POOR");
  assert.equal(parsed.metrics.fcp.category, "GOOD");
  assert.equal(parsed.metrics.ttfb.category, "NEEDS_IMPROVEMENT");
});

test("thresholds follow Google's good / poor limits", () => {
  const lcp = FIELD_METRICS.find((metric) => metric.key === "lcp");
  assert.equal(categorize(lcp, 2500), "GOOD");
  assert.equal(categorize(lcp, 2501), "NEEDS_IMPROVEMENT");
  assert.equal(categorize(lcp, 4001), "POOR");
});

test("missing metrics are left out, not invented", () => {
  const body = cruxBody({ url: "https://a.example/" });
  delete body.record.metrics.interaction_to_next_paint;
  body.record.metrics.first_contentful_paint.histogram = [];
  const parsed = parseCruxRecord(body, "url");
  assert.equal("inp" in parsed.metrics, false);
  assert.equal(parsed.metrics.fcp.distribution, null);
});

test("a record with no usable metric is an invalid response", () => {
  assert.throws(() => parseCruxRecord({ record: { metrics: {} } }, "url"), { code: ERROR_CODES.INVALID_RESPONSE });
  assert.throws(() => parseCruxRecord({}, "url"), { code: ERROR_CODES.INVALID_RESPONSE });
});

test("asks for the page first, without query string, with the key in a header", async () => {
  const { calls, impl } = fakeFetch([json(200, cruxBody({ url: "https://a.example/products/x" }))]);
  const result = await fetchFieldData({ url: "https://a.example/products/x?variant=1#top", device: "DESKTOP", apiKey: SECRET, fetchImpl: impl });
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.data.scope, "url");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.url, "https://a.example/products/x");
  assert.equal(calls[0].body.formFactor, "DESKTOP");
  assert.equal(calls[0].url.includes(SECRET), false);
  assert.equal(calls[0].init.headers["X-Goog-Api-Key"], SECRET);
});

test("falls back to the origin, labelled as origin-level, when the page has no data", async () => {
  const { calls, impl } = fakeFetch([notFound(), json(200, cruxBody({ origin: "https://a.example" }))]);
  const result = await fetchFieldData({ url: "https://a.example/pages/rare", device: "MOBILE", apiKey: SECRET, fetchImpl: impl });
  assert.equal(result.status, "AVAILABLE");
  assert.equal(result.data.scope, "origin");
  assert.deepEqual(calls[1].body.origin, "https://a.example");
  assert.equal(calls[1].body.formFactor, "PHONE");
});

test("reports unavailable when neither page nor origin has data", async () => {
  const { impl } = fakeFetch([notFound(), notFound()]);
  assert.deepEqual(await fetchFieldData({ url: "https://a.example/", device: "MOBILE", apiKey: SECRET, fetchImpl: impl }), {
    status: "UNAVAILABLE",
    data: null,
  });
});

test("API errors become merchant-safe errors without the key", async () => {
  const cases = [
    [json(403, { error: { message: `bad ${SECRET}` } }), ERROR_CODES.CONFIGURATION_ERROR, false],
    [json(429, {}), ERROR_CODES.RATE_LIMITED, true],
    [json(503, {}), ERROR_CODES.UPSTREAM_SERVER_ERROR, true],
    [Object.assign(new Error("boom"), { name: "TimeoutError" }), ERROR_CODES.TIMEOUT, true],
  ];
  for (const [answer, code, retryable] of cases) {
    const { impl } = fakeFetch([answer]);
    await assert.rejects(fetchFieldData({ url: "https://a.example/", device: "MOBILE", apiKey: SECRET, fetchImpl: impl }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.retryable, retryable);
      assert.equal(error.message.includes(SECRET), false);
      return true;
    });
  }
});

test("a missing key is a configuration error and nothing is sent", async () => {
  const { calls, impl } = fakeFetch([]);
  await assert.rejects(fetchFieldData({ url: "https://a.example/", device: "MOBILE", apiKey: "", fetchImpl: impl }), {
    code: ERROR_CODES.CONFIGURATION_ERROR,
  });
  assert.equal(calls.length, 0);
});

test("cruxTargets strips query and fragment", () => {
  assert.deepEqual(cruxTargets("https://a.example/x?y=1#z"), { url: "https://a.example/x", origin: "https://a.example" });
});
