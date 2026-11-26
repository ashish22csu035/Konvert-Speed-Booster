import {
  DEVICE_LABELS,
  formatDateTime,
  NOT_AVAILABLE,
  STATUS_BADGES,
} from "../../audits/format";

export function AuditHistory({ audits }) {
  if (audits.length === 0) {
    return (
      <s-section heading="Audit history">
        <s-paragraph>
          No audits yet. Enter a storefront URL above to run your first one.
        </s-paragraph>
      </s-section>
    );
  }

  return (
    <s-section heading="Audit history">
      <s-table>
        <s-table-header-row>
          <s-table-header listSlot="primary">Page</s-table-header>
          <s-table-header listSlot="labeled">Date</s-table-header>
          <s-table-header listSlot="labeled">Device</s-table-header>
          <s-table-header listSlot="labeled">Performance</s-table-header>
          <s-table-header listSlot="inline">Status</s-table-header>
        </s-table-header-row>
        <s-table-body>
          {audits.map((audit) => (
            <s-table-row key={audit.id}>
              <s-table-cell>
                <s-link href={`/app/audits/${audit.id}`}>
                  {audit.requestedUrl}
                </s-link>
              </s-table-cell>
              <s-table-cell>{formatDateTime(audit.createdAt)}</s-table-cell>
              <s-table-cell>{DEVICE_LABELS[audit.device]}</s-table-cell>
              <s-table-cell>
                {audit.performanceScore ?? NOT_AVAILABLE}
              </s-table-cell>
              <s-table-cell>
                <s-badge tone={STATUS_BADGES[audit.status].tone}>
                  {STATUS_BADGES[audit.status].label}
                </s-badge>
              </s-table-cell>
            </s-table-row>
          ))}
        </s-table-body>
      </s-table>
    </s-section>
  );
}
