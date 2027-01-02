import { compareAudits } from "../../audits/before-after";
import { formatDateTime, formatMetric, LAB_METRICS, NOT_AVAILABLE } from "../../audits/format";
import { isReliableAudit, UNRELIABLE_EXPLANATION } from "../../audits/storefront-check.js";

const signed = (value, format) => (value > 0 ? `+${format(value)}` : `−${format(-value)}`);

function scoreChange(change) {
  if (change === null) return { text: NOT_AVAILABLE, tone: undefined };
  if (change === 0) return { text: "No change", tone: undefined };
  return { text: signed(change, String), tone: change > 0 ? "success" : "critical" };
}

function metricChange(row) {
  if (row.change === null) return { text: NOT_AVAILABLE, tone: undefined };
  if (row.change === 0) return { text: "No change", tone: undefined };
  const metric = LAB_METRICS.find((item) => item.key === row.key);
  return {
    text: signed(row.change, (value) => metric.format(value)),
    tone: row.better ? "success" : "critical",
  };
}

/**
 * The audit compared with the previous audit of the same page on the same
 * device (T-17). Shows an empty state when there is none; only saved values
 * are shown.
 *
 * @param {{ audit: object, previous: object | null }} props Both COMPLETED
 *   audits with their report JSON.
 */
export function BeforeAfter({ audit, previous }) {
  if (!isReliableAudit(audit)) {
    return <s-paragraph>Not compared. {UNRELIABLE_EXPLANATION}</s-paragraph>;
  }
  const comparison = previous ? compareAudits(previous, audit) : null;
  if (!comparison) {
    return (
      <s-paragraph>
        No earlier audit of this page on this device to compare with.
      </s-paragraph>
    );
  }

  return (
    <s-stack gap="base">
      <s-text color="subdued">
        Compared with the audit from{" "}
        <s-link href={`/app/audits/${comparison.beforeId}`}>
          {formatDateTime(comparison.beforeDate)}
        </s-link>
        . Same page and device; differences of a few points are normal between runs.
      </s-text>
      {comparison.notes.map((note) => (
        <s-banner key={note} tone="info">
          {note}
        </s-banner>
      ))}
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">Measure</s-table-header>
          <s-table-header listSlot="labeled">Before</s-table-header>
          <s-table-header listSlot="labeled">After</s-table-header>
          <s-table-header listSlot="inline">Change</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {comparison.scores.map((row) => {
            const change = scoreChange(row.change);
            return (
              <s-table-row key={row.key}>
                <s-table-cell>{row.label} score</s-table-cell>
                <s-table-cell>{row.before ?? NOT_AVAILABLE}</s-table-cell>
                <s-table-cell>{row.after ?? NOT_AVAILABLE}</s-table-cell>
                <s-table-cell>
                  {change.tone ? <s-badge tone={change.tone}>{change.text}</s-badge> : change.text}
                </s-table-cell>
              </s-table-row>
            );
          })}
          {comparison.metrics.map((row) => {
            const metric = LAB_METRICS.find((item) => item.key === row.key);
            const change = metricChange(row);
            return (
              <s-table-row key={row.key}>
                <s-table-cell>{row.label}</s-table-cell>
                <s-table-cell>{formatMetric(metric, row.before)}</s-table-cell>
                <s-table-cell>{formatMetric(metric, row.after)}</s-table-cell>
                <s-table-cell>
                  {change.tone ? <s-badge tone={change.tone}>{change.text}</s-badge> : change.text}
                </s-table-cell>
              </s-table-row>
            );
          })}
        </s-table-body>
      </s-table>
    </s-stack>
  );
}
