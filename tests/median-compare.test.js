// T-16 median logic and T-17 before/after comparison (pure functions).
import { test } from "node:test";
import assert from "node:assert/strict";

import { buildMedianReport, combineRuns, describeAggregation, median } from "../app/audits/median.js";
import {
  compareAudits,
  findPrevious,
  isComparable,
} from "../app/audits/before-after.js";

test("median ignores nulls and handles odd and even counts", () => {
  assert.equal(median([3, null, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([null, undefined, Number.NaN]), null);
  assert.equal(median([]), null);
});

test("combineRuns keeps every run and picks the median-score run", () => {
  const runs = [
    { scores: { performance: 40, seo: 90 }, metrics: { lcpMs: 4000, cls: 0.1 } },
    { scores: { performance: 62, seo: 91 }, metrics: { lcpMs: 3000, cls: null } },
    { scores: { performance: 55, seo: 90 }, metrics: { lcpMs: 3500, cls: 0.3 } },
  ];
  const combined = combineRuns(runs);
  assert.deepEqual(combined.scores, { performance: 55, seo: 90 });
  assert.equal(combined.metrics.lcpMs, 3500);
  assert.equal(combined.metrics.cls, 0.2);
  assert.equal(combined.representativeIndex, 2);
  assert.equal(combined.runs.length, 3);
  assert.equal(combined.runs[0].scores.performance, 40);
});

test("combineRuns rejects an empty list", () => {
  assert.throws(() => combineRuns([]));
});

const audit = (overrides) => ({
  id: "a",
  device: "MOBILE",
  requestedUrl: "https://shop.example/products/hat",
  createdAt: "2026-12-10T00:00:00Z",
  performanceScore: 50,
  accessibilityScore: 90,
  bestPracticesScore: null,
  seoScore: 80,
  themeId: "1",
  report: { metrics: { lcpMs: 4000, cls: 0.1 } },
  ...overrides,
});

test("only the same device and page path are comparable", () => {
  const base = audit({});
  assert.equal(isComparable(base, audit({ id: "b", requestedUrl: "https://other.example/products/hat?x=1" })), true);
  assert.equal(isComparable(base, audit({ id: "b", device: "DESKTOP" })), false);
  assert.equal(isComparable(base, audit({ id: "b", requestedUrl: "https://shop.example/" })), false);
  assert.equal(compareAudits(base, audit({ device: "DESKTOP" })), null);
});

test("compareAudits subtracts saved values and keeps missing ones empty", () => {
  const before = audit({});
  const after = audit({
    id: "b",
    createdAt: "2026-12-12T00:00:00Z",
    performanceScore: 61,
    report: { metrics: { lcpMs: 3000, cls: 0.15 } },
  });
  const result = compareAudits(before, after);
  const performance = result.scores.find((row) => row.key === "performanceScore");
  assert.equal(performance.change, 11);
  assert.equal(result.scores.find((row) => row.key === "bestPracticesScore").change, null);
  const lcp = result.metrics.find((row) => row.key === "lcpMs");
  assert.equal(lcp.change, -1000);
  assert.equal(lcp.better, true);
  const cls = result.metrics.find((row) => row.key === "cls");
  assert.equal(cls.better, false);
  assert.equal(result.metrics.find((row) => row.key === "tbtMs").change, null);
  assert.deepEqual(result.notes, []);
});

test("compareAudits notes a theme change and mixed run counts", () => {
  const result = compareAudits(
    audit({}),
    audit({ id: "b", themeId: "2", report: { metrics: {}, runs: [{}, {}, {}] } }),
  );
  assert.equal(result.notes.length, 2);
});

test("findPrevious picks the latest earlier comparable audit", () => {
  const current = audit({ id: "now", createdAt: "2026-12-15T00:00:00Z" });
  const candidates = [
    audit({ id: "old", createdAt: "2026-12-01T00:00:00Z" }),
    audit({ id: "newer", createdAt: "2026-12-10T00:00:00Z" }),
    audit({ id: "desktop", device: "DESKTOP", createdAt: "2026-12-14T00:00:00Z" }),
    audit({ id: "later", createdAt: "2026-12-16T00:00:00Z" }),
    current,
  ];
  assert.equal(findPrevious(current, candidates).id, "newer");
  assert.equal(findPrevious(current, [current]), null);
});

// T-16 review: the saved report of a 3-run audit.
const runReport = (performance, lcpMs, marker, extra = {}) => ({
  scores: { performance, accessibility: 90 },
  metrics: { lcpMs, cls: 0.1, ...extra },
  finalUrl: `https://s.example/?run=${marker}`,
  insights: { lcp: { element: { snippet: `<img id="${marker}">` } } },
  opportunities: [{ id: marker }],
});

test("a 3-run report uses the median, not the mean, and takes the evidence from the median run", () => {
  const report = buildMedianReport([runReport(40, 5000, "a"), runReport(90, 1500, "b"), runReport(50, 2600, "c")]);
  assert.equal(report.scores.performance, 50, "median of 40, 90, 50 (the mean would be 60)");
  assert.equal(report.metrics.lcpMs, 2600, "median of 5000, 1500, 2600 (the mean would be 3033)");
  assert.deepEqual(report.aggregation, { method: "median", runCount: 3, representativeRun: 3 });
  assert.equal(report.insights.lcp.element.snippet, '<img id="c">', "evidence from run 3, the median-score run");
  assert.deepEqual(report.opportunities, [{ id: "c" }]);
  assert.deepEqual(report.runs.map((run) => [run.run, run.scores.performance, run.metrics.lcpMs]), [[1, 40, 5000], [2, 90, 1500], [3, 50, 2600]]);
});

test("a metric missing from one run is the median of the runs that have it", () => {
  const report = buildMedianReport([runReport(60, 2000, "a", { tbtMs: 100 }), runReport(61, 2100, "b"), runReport(62, 2200, "c", { tbtMs: 300 })]);
  assert.equal(report.metrics.tbtMs, 200, "two values: the median is their midpoint");
  assert.equal(report.runs[1].metrics.tbtMs, undefined, "the run's own data is not filled in");
});

test("labels say whether an audit is a median or a single run", () => {
  assert.deepEqual(describeAggregation({ report: buildMedianReport([runReport(1, 1, "a"), runReport(2, 2, "b"), runReport(3, 3, "c")]) }), { runCount: 3, isMedian: true, label: "Median of 3 runs" });
  assert.deepEqual(describeAggregation({ report: { scores: {} } }), { runCount: 1, isMedian: false, label: "Single run" });
});

// Audits saved before each PageSpeed request was recorded: identical runs
// are flagged as one result served several times.
test("identical runs without request records are flagged as one PageSpeed result", async () => {
  const { looksLikeOneRunRepeated } = await import("../app/audits/median.js");
  const run = (n, perf, lcpMs, request = null) => ({ run: n, scores: { performance: perf }, metrics: { lcpMs }, request });
  assert.equal(looksLikeOneRunRepeated([run(1, 86, 3606), run(2, 86, 3606), run(3, 86, 3606)]), true);
  assert.equal(looksLikeOneRunRepeated([run(1, 86, 3606), run(2, 86, 3610), run(3, 86, 3606)]), false);
  // Recorded runs prove themselves with their own request data.
  const recorded = [1, 2, 3].map((n) => run(n, 86, 3606, { fetchTime: `2026-12-30T10:0${n}:00Z` }));
  assert.equal(looksLikeOneRunRepeated(recorded), false);
  assert.equal(looksLikeOneRunRepeated([run(1, 86, 3606)]), false);
});
