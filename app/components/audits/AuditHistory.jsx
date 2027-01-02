import {
  DEVICE_LABELS,
  formatDateTime,
  NOT_AVAILABLE,
  STATUS_BADGES,
} from "../../audits/format";
import { pageTypeLabel, themeLabel } from "../../audits/targets";
import { outdatedReason } from "../../audits/compare";
import { isReliableAudit } from "../../audits/storefront-check.js";

function pageText(audit) {
  let path = audit.requestedUrl;
  try {
    const url = new URL(audit.requestedUrl);
    path = url.pathname;
  } catch {
    // Keep the stored text.
  }
  return audit.pageType ? `${pageTypeLabel(audit.pageType)} · ${path}` : audit.requestedUrl;
}

/**
 * The audit history table on the Audits page, with a link to each report.
 * Shows an empty state when the shop has no audits yet. Audits saved before
 * pages and themes were recorded show their URL and "Not recorded".
 *
 * @param {{ audits: object[], themes: object[] | null }} props Rows from
 *   listAudits (services/audit-store.server.js), newest first, without the
 *   report JSON; and the store's current themes (null when unknown), used
 *   to mark audits of a theme that has changed since.
 */
export function AuditHistory({ audits, themes }) {
  if (audits.length === 0) {
    return (
      <s-section heading="Audit history">
        <s-paragraph>
          No audits yet. Choose a theme, page and device above and run your
          first audit; every run is listed here.
        </s-paragraph>
      </s-section>
    );
  }

  return (
    <s-section heading="Audit history">
      <s-stack gap="base">
        <s-text color="subdued">Your latest {audits.length} audits, newest first.</s-text>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Page</s-table-header>
            <s-table-header listSlot="labeled">Date</s-table-header>
            <s-table-header listSlot="labeled">Theme</s-table-header>
            <s-table-header listSlot="labeled">Device</s-table-header>
            <s-table-header listSlot="labeled">Performance</s-table-header>
            <s-table-header listSlot="inline">Status</s-table-header>
            <s-table-header>Report</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {audits.map((audit) => {
              const outdated = audit.status === "COMPLETED" ? outdatedReason(audit, themes) : null;
              return (
                <s-table-row key={audit.id}>
                  <s-table-cell>
                    <s-stack gap="none">
                      <s-text>{pageText(audit)}</s-text>
                      {audit.status === "FAILED" && audit.errorMessage && (
                        <s-text color="subdued">{audit.errorMessage}</s-text>
                      )}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>{formatDateTime(audit.createdAt)}</s-table-cell>
                  <s-table-cell>{themeLabel(audit)}</s-table-cell>
                  <s-table-cell>{DEVICE_LABELS[audit.device]}</s-table-cell>
                  <s-table-cell>
                    {audit.status === "COMPLETED" ? (audit.performanceScore ?? NOT_AVAILABLE) : "—"}
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200">
                      <s-badge tone={STATUS_BADGES[audit.status].tone}>
                        {STATUS_BADGES[audit.status].label}
                      </s-badge>
                      {outdated && <s-badge tone="neutral">{`Outdated: ${outdated}`}</s-badge>}
                      {audit.status === "COMPLETED" && !isReliableAudit(audit) && (
                        <s-badge tone="warning">Storefront not confirmed</s-badge>
                      )}
                    </s-stack>
                  </s-table-cell>
                  <s-table-cell>
                    <s-link href={`/app/audits/${audit.id}`} accessibilityLabel={`View report for ${pageText(audit)}, ${formatDateTime(audit.createdAt)}`}>
                      View report
                    </s-link>
                  </s-table-cell>
                </s-table-row>
              );
            })}
          </s-table-body>
        </s-table>
      </s-stack>
    </s-section>
  );
}
