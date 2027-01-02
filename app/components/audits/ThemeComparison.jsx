import { DEVICE_LABELS, formatDate } from "../../audits/format";

function ScoreLink({ entry }) {
  if (!entry) return <s-text color="subdued">Not audited</s-text>;
  return (
    <s-stack gap="none">
      <s-link href={`/app/audits/${entry.auditId}`}>{String(entry.score)}</s-link>
      <s-text color="subdued">{formatDate(entry.createdAt)}</s-text>
    </s-stack>
  );
}

function Difference({ value }) {
  if (value === null) return <s-text color="subdued">—</s-text>;
  if (value === 0) return <s-badge tone="neutral">No change</s-badge>;
  return (
    <s-badge tone={value > 0 ? "success" : "critical"}>
      {value > 0 ? `+${value}` : `${value}`}
    </s-badge>
  );
}

/**
 * Live versus draft theme Performance scores (Lighthouse lab results), one
 * table per draft theme, built by buildComparison (audits/compare.js) from
 * saved audits only. Pairs a draft audit with the latest live-theme audit of
 * the same page and device; rows without one say "Not audited".
 *
 * @param {{
 *   comparison: ReturnType<typeof import("../../audits/compare").buildComparison>,
 *   themesStatus: string,
 *   hasDrafts: boolean | null,
 * }} props `hasDrafts` is null when the theme list is unknown.
 */
export function ThemeComparison({ comparison, themesStatus, hasDrafts, unconfirmedCount = 0 }) {
  let empty = null;
  if (comparison.drafts.length === 0) {
    if (themesStatus !== "ok") {
      empty = "Comparisons need your theme list. Approve the permission to read themes, then audit a draft theme.";
    } else if (hasDrafts === false) {
      empty = "Your store has no unpublished themes to compare. Duplicate your live theme, change the copy, then audit both.";
    } else {
      empty = "No draft theme has been audited yet. Choose a draft theme above and run an audit of the same page and device as your live theme.";
    }
  }

  return (
    <s-section heading="Live theme vs draft theme">
      <s-stack gap="base">
        <s-text color="subdued">
          Lighthouse lab Performance scores. Only audits of the same page on the
          same device are compared, and each score is a single run, so small
          differences may be noise. Real-visitor data is not compared here.
        </s-text>
        {unconfirmedCount > 0 && (
          <s-text color="subdued">
            {unconfirmedCount === 1 ? "One recent audit is" : `${unconfirmedCount} recent audits are`} left
            out: PageSpeed&apos;s result could not be confirmed to show your
            storefront rather than the password page.
          </s-text>
        )}
        {empty ? (
          <s-paragraph>{empty}</s-paragraph>
        ) : (
          comparison.drafts.map((draft) => (
            <s-stack key={draft.themeId} gap="small-200">
              <s-heading>{draft.themeName}</s-heading>
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Page</s-table-header>
                  <s-table-header listSlot="labeled">Device</s-table-header>
                  <s-table-header listSlot="labeled">Live theme</s-table-header>
                  <s-table-header listSlot="labeled">Draft theme</s-table-header>
                  <s-table-header listSlot="inline">Difference</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {draft.rows.map((row) => (
                    <s-table-row key={row.key}>
                      <s-table-cell>{row.pageLabel}</s-table-cell>
                      <s-table-cell>{DEVICE_LABELS[row.device]}</s-table-cell>
                      <s-table-cell>
                        <ScoreLink entry={row.live} />
                      </s-table-cell>
                      <s-table-cell>
                        <ScoreLink entry={row.draft} />
                      </s-table-cell>
                      <s-table-cell>
                        <Difference value={row.difference} />
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            </s-stack>
          ))
        )}
      </s-stack>
    </s-section>
  );
}
