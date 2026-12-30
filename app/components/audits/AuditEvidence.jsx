import { formatBytes, formatDuration, shortUrl } from "../../resources/format";

// Labels for Lighthouse's LCP discovery checklist. `true` means the check
// passed.
const CHECKLIST_LABELS = {
  eagerlyLoaded: "LCP image is not lazy-loaded",
  requestDiscoverable: "LCP resource is discoverable in the initial HTML",
  priorityHinted: "LCP image has fetchpriority=high",
};

function LcpEvidence({ lcp }) {
  if (!lcp) {
    return <s-paragraph>Lighthouse did not report an LCP element for this run.</s-paragraph>;
  }
  const checks = Object.entries(lcp.checklist ?? {}).filter(
    ([, value]) => typeof value === "boolean",
  );

  return (
    <s-stack gap="base">
      {lcp.element && (
        <s-stack gap="small-200">
          <s-text type="strong">Largest Contentful Paint element</s-text>
          {lcp.element.selector && <s-text>{lcp.element.selector}</s-text>}
          {lcp.element.snippet && (
            <s-box background="subdued" padding="small" borderRadius="base">
              <s-text color="subdued">{lcp.element.snippet}</s-text>
            </s-box>
          )}
        </s-stack>
      )}
      {lcp.phases.length > 0 && (
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">LCP phase</s-table-header>
            <s-table-header listSlot="labeled">Time</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {lcp.phases.map((phase) => (
              <s-table-row key={phase.subpart}>
                <s-table-cell>{phase.label}</s-table-cell>
                <s-table-cell>{formatDuration(phase.durationMs)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      )}
      {checks.length > 0 && (
        <s-stack gap="small-200">
          {checks.map(([key, passed]) => (
            <s-stack key={key} direction="inline" gap="small-200" alignItems="center">
              <s-badge tone={passed ? "success" : "warning"}>
                {passed ? "Pass" : "Fail"}
              </s-badge>
              <s-text>{CHECKLIST_LABELS[key]}</s-text>
            </s-stack>
          ))}
        </s-stack>
      )}
    </s-stack>
  );
}

function UrlTable({ rows, empty, columns }) {
  if (rows.length === 0) return <s-paragraph>{empty}</s-paragraph>;
  return (
    <s-table>
      <s-table-header-row>
        {columns.map((column, index) => (
          <s-table-header key={column.label} listSlot={index === 0 ? "primary" : "labeled"}>
            {column.label}
          </s-table-header>
        ))}
      </s-table-header-row>
      <s-table-body>
        {rows.map((row, rowIndex) => (
          <s-table-row key={`${rowIndex}-${row.url ?? row.entity}`}>
            {columns.map((column) => (
              <s-table-cell key={column.label}>{column.render(row)}</s-table-cell>
            ))}
          </s-table-row>
        ))}
      </s-table-body>
    </s-table>
  );
}

/**
 * Structured evidence Lighthouse gave for one run (T-13): the LCP element and
 * its phases, render-blocking requests, third-party cost and oversized
 * images. Shows nothing for audits saved before this data was collected.
 *
 * @param {{ insights?: object }} props `report.insights` from the saved audit.
 */
export function AuditEvidence({ insights }) {
  if (!insights) {
    return (
      <s-paragraph>
        This audit was saved before detailed evidence was collected. Run a new
        audit to see it.
      </s-paragraph>
    );
  }

  return (
    <s-stack gap="large">
      <LcpEvidence lcp={insights.lcp} />
      <s-stack gap="small-200">
        <s-text type="strong">Render-blocking requests</s-text>
        <UrlTable
          rows={insights.renderBlocking}
          empty="Lighthouse reported no render-blocking requests."
          columns={[
            { label: "Request", render: (row) => shortUrl(row.url) },
            { label: "Size", render: (row) => formatBytes(row.transferBytes) },
            { label: "Blocking time", render: (row) => formatDuration(row.durationMs) },
          ]}
        />
      </s-stack>
      <s-stack gap="small-200">
        <s-text type="strong">Third-party code</s-text>
        <UrlTable
          rows={insights.thirdParties}
          empty="Lighthouse reported no third-party code."
          columns={[
            { label: "Vendor", render: (row) => row.entity },
            { label: "Transfer size", render: (row) => formatBytes(row.transferBytes) },
            { label: "Main-thread time", render: (row) => formatDuration(row.mainThreadMs) },
          ]}
        />
      </s-stack>
      <s-stack gap="small-200">
        <s-text type="strong">Images that could be smaller</s-text>
        <UrlTable
          rows={insights.images}
          empty="Lighthouse reported no oversized images."
          columns={[
            { label: "Image", render: (row) => shortUrl(row.url) },
            { label: "Size", render: (row) => formatBytes(row.totalBytes) },
            { label: "Possible saving", render: (row) => formatBytes(row.wastedBytes) },
            { label: "Reason", render: (row) => row.reasons.join(" ") || "—" },
          ]}
        />
      </s-stack>
    </s-stack>
  );
}
