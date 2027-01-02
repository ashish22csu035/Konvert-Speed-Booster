/**
 * @file The 3-run median (T-16). Pure and browser-safe.
 *
 * Lighthouse scores vary between runs, so one audit may run PageSpeed several
 * times. Every individual run is kept; the median of each score and metric is
 * what the audit reports, and one run — the one whose performance score is
 * closest to the median — is kept as the representative run, so the
 * diagnostics shown come from a real run instead of being mixed from several.
 *
 * The background worker makes the runs (processAuditJob in
 * run-audit.server.js) and saves buildMedianReport's result as the audit's
 * report.
 */

/** PageSpeed runs per queued audit. */
export const MEDIAN_RUNS = 3;

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

/**
 * The median of the numbers in `values`; nulls and non-numbers are ignored.
 *
 * @param {(number | null)[]} values
 * @returns {number | null} Null when there is no number at all. With an even
 *   count, the mean of the two middle values.
 */
export function median(values) {
  const numbers = values.filter(isNumber).sort((a, b) => a - b);
  if (numbers.length === 0) return null;
  const middle = Math.floor(numbers.length / 2);
  return numbers.length % 2 === 1
    ? numbers[middle]
    : (numbers[middle - 1] + numbers[middle]) / 2;
}

function medianOfKeys(objects) {
  const keys = new Set(objects.flatMap((object) => Object.keys(object ?? {})));
  return Object.fromEntries(
    [...keys].map((key) => [key, median(objects.map((object) => object?.[key]))]),
  );
}

/**
 * Combines several parsed PageSpeed reports (parsePageSpeedResponse output)
 * into one.
 *
 * @param {object[]} reports At least one report, in the order they ran.
 * @returns {{
 *   scores: object, metrics: object,
 *   representativeIndex: number,
 *   runs: { scores: object, metrics: object }[],
 * }} `scores` and `metrics` are medians (a score median is rounded to a whole
 *   number). `runs` keeps every run's own values.
 * @throws {Error} When `reports` is empty.
 */
export function combineRuns(reports) {
  if (!Array.isArray(reports) || reports.length === 0) {
    throw new Error("combineRuns needs at least one report.");
  }

  const scores = Object.fromEntries(
    Object.entries(medianOfKeys(reports.map((report) => report.scores))).map(
      ([key, value]) => [key, isNumber(value) ? Math.round(value) : null],
    ),
  );
  const metrics = medianOfKeys(reports.map((report) => report.metrics));

  // The run closest to the median performance score; the first on a tie.
  let representativeIndex = 0;
  if (isNumber(scores.performance)) {
    let best = Infinity;
    reports.forEach((report, index) => {
      const score = report.scores?.performance;
      if (!isNumber(score)) return;
      const distance = Math.abs(score - scores.performance);
      if (distance < best) {
        best = distance;
        representativeIndex = index;
      }
    });
  }

  return {
    scores,
    metrics,
    representativeIndex,
    runs: reports.map((report) => ({
      scores: report.scores ?? {},
      metrics: report.metrics ?? {},
    })),
  };
}

/**
 * The report saved for a multi-run audit: the representative run's details
 * (diagnostics, insights, field data, warnings) with the median scores and
 * metrics, plus a summary of every run so each stays visible.
 *
 * @param {object[]} reports Parsed reports of all finished runs, in order;
 *   the caller passes them only when every planned run has finished.
 * @returns {object} parsePageSpeedResponse's shape plus
 *   `aggregation: { method: "median", runCount, representativeRun }` and
 *   `runs: { run, scores, metrics, finalUrl, request }[]`.
 */
export function buildMedianReport(reports) {
  const combined = combineRuns(reports);
  const representative = reports[combined.representativeIndex];
  return {
    ...representative,
    scores: combined.scores,
    metrics: combined.metrics,
    aggregation: {
      method: "median",
      runCount: reports.length,
      // 1-based, as shown to the merchant.
      representativeRun: combined.representativeIndex + 1,
    },
    runs: reports.map((report, index) => ({
      run: index + 1,
      scores: report.scores ?? {},
      metrics: report.metrics ?? {},
      finalUrl: report.finalUrl ?? null,
      // How this run's PageSpeed request went (run-audit.server.js); null
      // on audits saved before it was recorded.
      request: report.psiRequest ?? null,
    })),
  };
}

/**
 * How an audit's numbers were produced, for labels.
 *
 * @param {{ report?: object | null }} audit
 * @returns {{ runCount: number, isMedian: boolean, label: string }}
 */
export function describeAggregation(audit) {
  const runCount = audit?.report?.aggregation?.runCount
    ?? (Array.isArray(audit?.report?.runs) ? audit.report.runs.length : 1);
  const isMedian = runCount > 1;
  return {
    runCount,
    isMedian,
    label: isMedian ? `Median of ${runCount} runs` : "Single run",
  };
}

/**
 * For the Individual runs table (components/audits/AuditRuns.jsx): true when runs saved before each request was recorded are exact copies of
 * each other: PageSpeed's cache served one run several times.
 */
export function looksLikeOneRunRepeated(runs) {
  if (runs.length < 2 || runs.some((run) => run.request)) return false;
  const first = JSON.stringify([runs[0].scores, runs[0].metrics]);
  return runs.every((run) => JSON.stringify([run.scores, run.metrics]) === first);
}
