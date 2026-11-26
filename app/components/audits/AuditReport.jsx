import {
  describeScore,
  formatMetric,
  LAB_METRICS,
} from "../../audits/format";

const SCORE_CARDS = [
  { key: "performanceScore", label: "Performance" },
  { key: "accessibilityScore", label: "Accessibility" },
  { key: "bestPracticesScore", label: "Best Practices" },
  { key: "seoScore", label: "SEO" },
];

// Cards wrap onto more rows on narrow screens.
const CARD_COLUMNS = "repeat(auto-fit, minmax(160px, 1fr))";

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

/** The results of one completed audit, drawn entirely from the saved record. */
export function AuditReport({ audit }) {
  const { metrics = {}, diagnostics = [], warnings = [] } = audit.report ?? {};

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
        <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
          {SCORE_CARDS.map(({ key, label }) => {
            const score = audit[key];
            const { label: rating, tone } = describeScore(score);

            return (
              <Card key={key} label={label} value={score ?? "—"}>
                <s-stack direction="inline">
                  <s-badge tone={tone}>{rating}</s-badge>
                </s-stack>
              </Card>
            );
          })}
        </s-grid>
      </s-section>

      <s-section heading="Lab metrics">
        <s-paragraph color="subdued">
          Measured by Lighthouse in a simulated test. These are not real-shopper
          (Chrome User Experience Report) results.
        </s-paragraph>
        <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
          {LAB_METRICS.map((metric) => (
            <Card
              key={metric.key}
              label={metric.label}
              value={formatMetric(metric, metrics[metric.key])}
            />
          ))}
        </s-grid>
      </s-section>

      <s-section heading="Diagnostics">
        {diagnostics.length === 0 ? (
          <s-paragraph>
            PageSpeed did not return any performance diagnostics for this run.
          </s-paragraph>
        ) : (
          <s-stack gap="base">
            {diagnostics.map((diagnostic) => (
              <s-box key={diagnostic.id}>
                <s-stack gap="small-200">
                  <s-text type="strong">{diagnostic.title}</s-text>
                  {diagnostic.displayValue && (
                    <s-text>{diagnostic.displayValue}</s-text>
                  )}
                  <s-text color="subdued">{diagnostic.description}</s-text>
                </s-stack>
              </s-box>
            ))}
          </s-stack>
        )}
      </s-section>
    </>
  );
}
