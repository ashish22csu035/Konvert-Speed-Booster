import {
  CATEGORY_BADGES,
  FIELD_METRICS,
  formatFieldValue,
  formatShare,
} from "../../audits/field";

function Distribution({ distribution }) {
  if (!distribution) return <s-text color="subdued">No distribution</s-text>;
  return (
    <s-text color="subdued">
      {formatShare(distribution.good)} good · {formatShare(distribution.needsImprovement)} needs improvement ·{" "}
      {formatShare(distribution.poor)} poor
    </s-text>
  );
}

/**
 * Chrome UX Report field data saved on an audit (T-14): p75 per metric, its
 * rating and the share of visits in each rating, with the scope (this page
 * or the whole store) and the collection period. Never shows lab values.
 *
 * @param {{ crux: { status: string, data?: object | null, message?: string,
 *   fetchedAt?: string }, themeRole?: string | null }} props
 */
export function FieldData({ crux, themeRole }) {
  let body;
  if (crux.status === "ERROR") {
    body = (
      <s-paragraph color="subdued">
        Field data could not be loaded for this audit: {crux.message} The lab
        results above are not affected.
      </s-paragraph>
    );
  } else if (crux.status !== "AVAILABLE" || !crux.data) {
    body = (
      <s-paragraph color="subdued">
        Google has no real-visitor data for this page or for your store. The
        Chrome UX Report publishes data only for pages and sites with enough
        Chrome visitors. Lab results are not a substitute for it.
      </s-paragraph>
    );
  } else {
    const { scope, collectionPeriod, metrics } = crux.data;
    body = (
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200">
          <s-badge tone={scope === "url" ? "info" : "warning"}>
            {scope === "url" ? "This page" : "Whole store (origin)"}
          </s-badge>
          {collectionPeriod?.firstDate && (
            <s-text color="subdued">
              Visits from {collectionPeriod.firstDate} to {collectionPeriod.lastDate}
            </s-text>
          )}
        </s-stack>
        {scope === "origin" && (
          <s-text color="subdued">
            Not enough visits to this page, so these values describe all pages
            of your store together.
          </s-text>
        )}
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Metric</s-table-header>
            <s-table-header format="numeric">75th percentile</s-table-header>
            <s-table-header>Rating</s-table-header>
            <s-table-header>Visits by rating</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {FIELD_METRICS.map((metric) => {
              const entry = metrics?.[metric.key];
              const badge = entry ? CATEGORY_BADGES[entry.category] : null;
              return (
                <s-table-row key={metric.key}>
                  <s-table-cell>
                    {metric.short} · {metric.label}
                  </s-table-cell>
                  <s-table-cell>{formatFieldValue(metric, entry?.p75)}</s-table-cell>
                  <s-table-cell>
                    {badge ? <s-badge tone={badge.tone}>{badge.label}</s-badge> : "—"}
                  </s-table-cell>
                  <s-table-cell>
                    {entry ? <Distribution distribution={entry.distribution} /> : "Not available"}
                  </s-table-cell>
                </s-table-row>
              );
            })}
          </s-table-body>
        </s-table>
      </s-stack>
    );
  }

  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="base">
        <s-stack gap="none">
          <s-heading>Real visitors (Chrome UX Report)</s-heading>
          <s-text color="subdued">
            Field data: what real Chrome visitors experienced over 28 days, 75th
            percentile. Separate from the lab test.
            {themeRole === "UNPUBLISHED" && " It describes your live store, not the unpublished theme tested here."}
          </s-text>
        </s-stack>
        {body}
      </s-stack>
    </s-box>
  );
}
