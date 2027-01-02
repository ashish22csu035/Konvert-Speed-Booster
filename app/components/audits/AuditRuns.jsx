import { CORE_WEB_VITALS, formatMetric, NOT_AVAILABLE } from "../../audits/format";
import { looksLikeOneRunRepeated } from "../../audits/median";

const LCP = CORE_WEB_VITALS.find((vital) => vital.key === "lcpMs");
const CLS = CORE_WEB_VITALS.find((vital) => vital.key === "cls");
const TBT = { key: "tbtMs", format: (value) => `${Math.round(value)} ms` };

/**
 * Every PageSpeed run of a multi-run audit (T-16), so the median can be
 * checked against the individual runs. Shown only when there were several.
 *
 * @param {{ report: object }} props The audit's report JSON.
 */
// Google's time for the run, as "09:32:27 UTC" (the same on server and browser).
const runTime = (request) => {
  const time = Date.parse(request?.fetchTime ?? "");
  return Number.isFinite(time) ? `${new Date(time).toISOString().slice(11, 19)} UTC` : NOT_AVAILABLE;
};

export function AuditRuns({ report }) {
  const runs = Array.isArray(report?.runs) ? report.runs : [];
  if (runs.length < 2) return null;
  const representative = report.aggregation?.representativeRun;
  const repeated = looksLikeOneRunRepeated(runs);

  return (
    <s-section heading={`Individual runs (${runs.length})`}>
      <s-stack gap="base">
        <s-text color="subdued">
          The scores and metrics above are the median of these runs. The
          evidence and issues come from run {representative ?? 1}, the run
          closest to the median performance score.
        </s-text>
        {repeated && (
          <s-banner tone="warning" heading="These runs are one PageSpeed result">
            Every value is identical, which separate Lighthouse runs never are:
            PageSpeed answered the later requests from its cache. This audit
            was saved before Konvert prevented that. Run a new audit to get
            three independent runs.
          </s-banner>
        )}
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Run</s-table-header>
            <s-table-header format="numeric">Performance</s-table-header>
            <s-table-header format="numeric">LCP</s-table-header>
            <s-table-header format="numeric">CLS</s-table-header>
            <s-table-header format="numeric">TBT</s-table-header>
            <s-table-header>Lighthouse run at</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {runs.map((run) => (
              <s-table-row key={run.run}>
                <s-table-cell>
                  Run {run.run}
                  {run.run === representative ? " (evidence)" : ""}
                </s-table-cell>
                <s-table-cell>{run.scores?.performance ?? NOT_AVAILABLE}</s-table-cell>
                <s-table-cell>{formatMetric(LCP, run.metrics?.lcpMs)}</s-table-cell>
                <s-table-cell>{formatMetric(CLS, run.metrics?.cls)}</s-table-cell>
                <s-table-cell>{formatMetric(TBT, run.metrics?.tbtMs)}</s-table-cell>
                <s-table-cell>{runTime(run.request)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-stack>
    </s-section>
  );
}
