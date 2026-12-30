import {
  CORE_WEB_VITALS,
  describeFieldCategory,
  DEVICE_LABELS,
  formatMetric,
  NOT_AVAILABLE,
  OTHER_LAB_METRICS,
  rateVital,
} from "../../audits/format";
import { buildIssues } from "../../audits/issues";
import { describeAggregation } from "../../audits/median";
import { AuditRuns } from "./AuditRuns";
import { FieldData } from "./FieldData";
import { AuditEvidence } from "./AuditEvidence";
import { ScoreGauge } from "./ScoreGauge";

const SCORE_CARDS = [
  { key: "performanceScore", label: "Performance" },
  { key: "accessibilityScore", label: "Accessibility" },
  { key: "bestPracticesScore", label: "Best Practices" },
  { key: "seoScore", label: "SEO" },
];

// Cards wrap onto more rows on narrow screens.
const CARD_COLUMNS = "repeat(auto-fit, minmax(160px, 1fr))";
const HALF_COLUMNS = "repeat(auto-fit, minmax(280px, 1fr))";

function Card({ label, value, children }) {
  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="small-200">
        <s-text color="subdued">{label}</s-text>
        <s-heading>{value}</s-heading>
        {children}
      </s-stack>
    </s-box>
  );
}

function VitalRow({ vital, value, badge, note }) {
  return (
    <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
      <s-stack gap="none">
        <s-text type="strong">
          {vital.short} · {vital.label}
        </s-text>
        {note && <s-text color="subdued">{note}</s-text>}
      </s-stack>
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text type="strong">{value}</s-text>
        {badge && <s-badge tone={badge.tone}>{badge.label}</s-badge>}
      </s-stack>
    </s-stack>
  );
}

function LabVitals({ metrics, device, aggregation }) {
  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="base">
        <s-stack gap="none">
          <s-heading>Lab test</s-heading>
          <s-text color="subdued">
            {aggregation.isMedian
              ? `This audit: median of ${aggregation.runCount} Lighthouse runs`
              : "This audit: one Lighthouse run"}
            , simulated {device.toLowerCase()} device and network.
          </s-text>
        </s-stack>
        {CORE_WEB_VITALS.map((vital) =>
          vital.key === "inpMs" ? (
            <VitalRow
              key={vital.key}
              vital={vital}
              value="Not measured"
              note="A lab test has no real visitor interactions. Total Blocking Time (below) is a related lab signal, not INP."
            />
          ) : (
            <VitalRow
              key={vital.key}
              vital={vital}
              value={formatMetric(vital, metrics[vital.key])}
              badge={typeof metrics[vital.key] === "number" ? rateVital(vital, metrics[vital.key]) : null}
            />
          ),
        )}
      </s-stack>
    </s-box>
  );
}

function FieldVitals({ field }) {
  let body;
  if (field === undefined) {
    body = (
      <s-paragraph color="subdued">
        Not recorded for this audit. Real-visitor data is kept for audits run
        after the Audits page update.
      </s-paragraph>
    );
  } else if (field === null) {
    body = (
      <s-paragraph color="subdued">
        Google has no real-visitor data for this page or your store. It is
        published only for pages and sites with enough Chrome visitors.
      </s-paragraph>
    );
  } else {
    body = (
      <>
        {field.scope === "origin" && (
          <s-text color="subdued">
            Not enough data for this page, so these values describe your whole store.
          </s-text>
        )}
        {CORE_WEB_VITALS.map((vital) => {
          const entry = field[vital.key];
          return (
            <VitalRow
              key={vital.key}
              vital={vital}
              value={entry ? vital.format(entry.value) : NOT_AVAILABLE}
              badge={entry ? describeFieldCategory(entry.category) : null}
            />
          );
        })}
      </>
    );
  }

  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="base">
        <s-stack gap="none">
          <s-heading>Real visitors</s-heading>
          <s-text color="subdued">
            Chrome UX Report: 75th percentile over the last 28 days, as returned
            with this audit.
          </s-text>
        </s-stack>
        {body}
      </s-stack>
    </s-box>
  );
}

function IssuesTable({ issues }) {
  if (issues.length === 0) {
    return (
      <s-paragraph>
        Lighthouse reported no failing performance, accessibility or SEO checks
        for this run.
      </s-paragraph>
    );
  }

  return (
    <s-table>
      <s-table-header-row>
        <s-table-header listSlot="primary">Issue</s-table-header>
        <s-table-header listSlot="labeled">Metric affected</s-table-header>
        <s-table-header listSlot="inline">Rating</s-table-header>
        <s-table-header listSlot="labeled">Estimated savings</s-table-header>
        <s-table-header listSlot="labeled">Recommended action</s-table-header>
      </s-table-header-row>
      <s-table-body>
        {issues.map((issue) => (
          <s-table-row key={issue.id}>
            <s-table-cell>
              <s-stack gap="none">
                <s-text type="strong">{issue.title}</s-text>
                <s-text color="subdued">{issue.area}</s-text>
                {issue.description && <s-text color="subdued">{issue.description}</s-text>}
              </s-stack>
            </s-table-cell>
            <s-table-cell>{issue.metrics.length > 0 ? issue.metrics.join(", ") : "—"}</s-table-cell>
            <s-table-cell>
              <s-badge tone={issue.rating.tone}>{issue.rating.label}</s-badge>
            </s-table-cell>
            <s-table-cell>{issue.savings ?? "No estimate"}</s-table-cell>
            <s-table-cell>
              <s-stack gap="small-100">
                <s-text>{issue.action}</s-text>
                {issue.link && <s-link href={issue.link.href}>{issue.link.label}</s-link>}
              </s-stack>
            </s-table-cell>
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

/**
 * The results of one completed audit, drawn entirely from the saved record:
 * PageSpeed warnings, the four Lighthouse scores, Core Web Vitals (lab and,
 * separately, real-visitor data), other lab metrics and the detected issues.
 * Missing values show as "Not available", never as 0.
 *
 * @param {{ audit: object }} props A COMPLETED AuditRun from findAudit. The
 *   score columns, `device` and `report` (the JSON written by completeAudit)
 *   are read.
 */
export function AuditReport({ audit }) {
  const { metrics = {}, warnings = [], field, insights, crux } = audit.report ?? {};
  const issues = buildIssues(audit.report);
  const aggregation = describeAggregation(audit);
  const evidenceRun = audit.report?.aggregation?.representativeRun;
  const device = DEVICE_LABELS[audit.device] ?? "";

  return (
    <>
      {warnings.length > 0 && (
        <s-banner tone="warning" heading="PageSpeed reported warnings">
          <s-unordered-list>
            {warnings.map((warning) => (
              <s-list-item key={warning}>{warning}</s-list-item>
            ))}
          </s-unordered-list>
        </s-banner>
      )}

      <s-section heading="Lighthouse scores">
        <s-stack gap="base">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-badge tone={aggregation.isMedian ? "info" : "neutral"}>{aggregation.label}</s-badge>
            <s-text color="subdued">
              {aggregation.isMedian
                ? `Lab results (${device}): each score is the median of ${aggregation.runCount} Lighthouse runs, which varies less than a single run.`
                : `Lab results from one Lighthouse run (${device}). Scores can vary between runs.`}
            </s-text>
          </s-stack>
          <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
            {SCORE_CARDS.map(({ key, label }) => (
              <ScoreGauge key={key} label={label} score={audit[key]} />
            ))}
          </s-grid>
        </s-stack>
      </s-section>

      <s-section heading="Core Web Vitals">
        <s-grid gridTemplateColumns={HALF_COLUMNS} gap="base">
          <LabVitals metrics={metrics} device={device} aggregation={aggregation} />
          {crux ? <FieldData crux={crux} themeRole={audit.themeRole} /> : <FieldVitals field={field} />}
        </s-grid>
      </s-section>

      <s-section heading="Additional lab metrics">
        <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
          {OTHER_LAB_METRICS.map((metric) => (
            <Card
              key={metric.key}
              label={metric.label}
              value={formatMetric(metric, metrics[metric.key])}
            />
          ))}
        </s-grid>
      </s-section>

      <AuditRuns report={audit.report} />

      <s-section heading={evidenceRun ? `Evidence from run ${evidenceRun}` : "Evidence from this run"}>
        <AuditEvidence insights={insights} />
      </s-section>

      <s-section heading="Detected issues">
        <s-stack gap="base">
          <s-text color="subdued">
            Failing Lighthouse checks from this run. Savings are Lighthouse&apos;s
            estimates for this test, not guaranteed results. Step-by-step fixes
            with evidence are in the <s-link href="/app/fix-center">Fix Center</s-link>.
          </s-text>
          <IssuesTable issues={issues} />
        </s-stack>
      </s-section>
    </>
  );
}
