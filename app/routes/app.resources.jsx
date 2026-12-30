/**
 * @file Resources (/app/resources): the storefront resource inventory (T-22).
 *
 * - Loader: the selected (or latest completed) scan's resources, filtered and
 *   sorted by the URL parameters (q, kind, vendor, category, risk, sort), the
 *   shop's kept scans, and one resource's details (`resource`). All reads go
 *   through resource-inventory.server.js with the shop from the session.
 * - Action, with `intent`:
 *   - "scan": scans the storefront from the server (storefront-scan.server.js);
 *   - "import": stores a browser report pasted from the storefront
 *     (KonvertSpeedBooster.getReport()).
 * - Page: filters are read from the Polaris fields when "Apply" is pressed
 *   and put in the URL, so every view can be reloaded or shared.
 *
 * Sizes and timings are shown only when measured (browser reports);
 * otherwise "Unavailable". No savings are estimated.
 */
import { useRef } from "react";
import { data, useFetcher, useLoaderData, useNavigate, useNavigation } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  getInventory,
  importBrowserReport,
  listScans,
  parseInventoryFilters,
  runServerScan,
} from "../services/resource-inventory.server";
import { AuditError } from "../services/audit-error.server";
import { CATEGORIES } from "../../storefront/src/vendors";
import { RESOURCE_KINDS, RISK_LEVELS } from "../../storefront/src/classify";
import {
  KIND_LABELS,
  OUTCOME_LABELS,
  PARTY_LABELS,
  RISK_LABELS,
  SOURCE_LABELS,
  UNAVAILABLE,
  formatBytes,
  formatDuration,
  shortUrl,
} from "../resources/format";
import { formatDateTime } from "../audits/format";
import { SECTIONS } from "../navigation/sections";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const filters = parseInventoryFilters(new URL(request.url).searchParams);
  const [inventory, scans] = await Promise.all([
    getInventory(db, session.shop, filters),
    listScans(db, session.shop),
  ]);
  return { filters, scans, ...inventory };
};

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");

  try {
    if (intent === "scan") {
      const scan = await runServerScan(db, session.shop);
      return scan.status === "COMPLETED"
        ? { ok: true, message: `Scan complete: ${scan.resourceCount} resources found.` }
        : { ok: false, error: scan.errorMessage };
    }
    if (intent === "import") {
      const result = await importBrowserReport(db, session.shop, form.get("report"));
      return result.error
        ? data({ ok: false, error: result.error }, { status: 400 })
        : { ok: true, message: `Report imported: ${result.scan.resourceCount} resources.` };
    }
  } catch (error) {
    if (error instanceof AuditError) return { ok: false, error: error.message };
    throw error;
  }
  return data({ ok: false, error: "Unknown request." }, { status: 400 });
};

const FILTER_NAMES = ["q", "kind", "vendor", "category", "risk", "sort"];

function withParams(filters, changes) {
  const params = new URLSearchParams();
  const merged = { ...filters, ...changes };
  if (merged.scanId) params.set("scan", merged.scanId);
  for (const name of FILTER_NAMES) {
    if (merged[name] && !(name === "sort" && merged[name] === "risk")) params.set(name, merged[name]);
  }
  if (merged.resourceId) params.set("resource", merged.resourceId);
  const query = params.toString();
  return `${SECTIONS.resources.path}${query ? `?${query}` : ""}`;
}

function Select({ selectRef, label, value, options }) {
  return (
    <s-select ref={selectRef} label={label} value={value}>
      {options.map(([optionValue, optionLabel]) => (
        <s-option key={optionValue} value={optionValue}>
          {optionLabel}
        </s-option>
      ))}
    </s-select>
  );
}

function ResourceDetails({ resource, closeHref }) {
  const details = resource.details ?? {};
  const rows = [
    ["Address", resource.url],
    ["Type", KIND_LABELS[resource.kind] ?? resource.kind],
    ["Vendor", resource.vendor],
    ["Category", CATEGORIES[resource.category]?.label ?? resource.category],
    ["Party", PARTY_LABELS[resource.party] ?? resource.party],
    ["Loading", resource.loading ?? UNAVAILABLE],
    ["Size", formatBytes(resource.sizeBytes)],
    ["Load time", formatDuration(resource.durationMs)],
    ["Classification confidence", `${resource.confidence}%`],
    ["Risk", RISK_LABELS[resource.risk]?.label ?? resource.risk],
    ["Decision", OUTCOME_LABELS[resource.outcome] ?? resource.outcome],
    ["Seen on", Array.isArray(details.pages) ? details.pages.join(", ") : UNAVAILABLE],
  ];
  if (details.naturalWidth) rows.push(["Image size", `${details.naturalWidth} × ${details.naturalHeight ?? "?"} px`]);
  if (details.displayWidth) rows.push(["Displayed at", `${details.displayWidth} × ${details.displayHeight ?? "?"} px`]);
  if (typeof details.inViewport === "boolean") rows.push(["In first screen", details.inViewport ? "Yes" : "No"]);

  return (
    <s-section heading="Resource details">
      <s-stack gap="base">
        {rows.map(([label, value]) => (
          <s-stack key={label} direction="inline" gap="base">
            <s-text type="strong">{label}</s-text>
            <s-text>{value}</s-text>
          </s-stack>
        ))}
        <s-banner tone="info" heading="Suggested action">
          {resource.recommendation}
        </s-banner>
        <s-paragraph>
          <s-text type="strong">Why: </s-text>
          {resource.reason}
        </s-paragraph>
        <s-link href={closeHref}>Close details</s-link>
      </s-stack>
    </s-section>
  );
}

export default function ResourcesPage() {
  const { filters, scans, scan, resources, vendors, totals, selected } = useLoaderData();
  const fetcher = useFetcher();
  const navigate = useNavigate();
  const navigation = useNavigation();
  const refs = {
    q: useRef(null),
    kind: useRef(null),
    vendor: useRef(null),
    category: useRef(null),
    risk: useRef(null),
    sort: useRef(null),
  };
  const reportRef = useRef(null);

  const busy = fetcher.state !== "idle";
  const result = busy ? undefined : fetcher.data;
  const loading = navigation.state === "loading";
  const latest = scans[0];

  const apply = () => {
    const changes = { resourceId: null };
    for (const name of FILTER_NAMES) changes[name] = refs[name].current?.value ?? "";
    navigate(withParams(filters, changes));
  };
  const scanNow = () => fetcher.submit({ intent: "scan" }, { method: "post" });
  const importReport = () =>
    fetcher.submit({ intent: "import", report: reportRef.current?.value ?? "" }, { method: "post" });

  return (
    <s-page heading={SECTIONS.resources.title}>
      <s-button slot="primary-action" variant="primary" onClick={scanNow} {...(busy ? { loading: true, disabled: true } : {})}>
        Scan storefront
      </s-button>

      {result?.message && <s-banner tone="success" heading={result.message}></s-banner>}
      {result?.error && (
        <s-banner tone="critical" heading="Something needs attention">
          {result.error}
        </s-banner>
      )}
      {latest?.status === "FAILED" && latest.id !== scan?.id && !result && (
        <s-banner tone="warning" heading="The last scan did not finish">
          {latest.errorMessage}
        </s-banner>
      )}

      {selected && <ResourceDetails resource={selected} closeHref={withParams(filters, { resourceId: null })} />}

      {!scan ? (
        <s-section heading="No inventory yet">
          <s-paragraph>
            Scan your storefront to list the scripts, stylesheets, images, fonts,
            iframes and videos your pages load, who provides them, and what could
            be improved. The scan reads your home page and one product and
            collection page.
          </s-paragraph>
          <s-paragraph>
            Password-protected stores cannot be scanned from here: use
            &quot;Import a browser report&quot; below instead.
          </s-paragraph>
        </s-section>
      ) : (
        <>
          <s-section heading="Scan">
            <s-stack gap="small-200">
              <s-text>
                {SOURCE_LABELS[scan.source]} on {formatDateTime(scan.createdAt)}:{" "}
                {scan.resourceCount} resources from{" "}
                {(scan.pages ?? []).map((page) => page.path).join(", ") || "one page"}.
              </s-text>
              <s-stack direction="inline" gap="base">
                {RISK_LEVELS.map((risk) => (
                  <s-badge key={risk} tone={RISK_LABELS[risk].tone}>
                    {RISK_LABELS[risk].label}: {totals[risk] ?? 0}
                  </s-badge>
                ))}
              </s-stack>
              {!scan.hasTiming && (
                <s-text color="subdued">
                  Sizes and load times are unavailable for server scans. Import a
                  browser report to see them.
                </s-text>
              )}
              {scans.length > 1 && (
                <s-stack direction="inline" gap="base">
                  <s-text>Earlier scans:</s-text>
                  {scans
                    .filter((item) => item.id !== scan.id && item.status === "COMPLETED")
                    .map((item) => (
                      <s-link key={item.id} href={withParams({}, { scanId: item.id })}>
                        {formatDateTime(item.createdAt)} ({SOURCE_LABELS[item.source]})
                      </s-link>
                    ))}
                </s-stack>
              )}
            </s-stack>
          </s-section>

          <s-section heading="Filter">
            <s-stack gap="base">
              <s-search-field ref={refs.q} label="Search" labelAccessibilityVisibility="exclusive" placeholder="Search by address or vendor" value={filters.q}></s-search-field>
              <s-grid gridTemplateColumns="repeat(auto-fit, minmax(160px, 1fr))" gap="base">
                <Select selectRef={refs.kind} label="Type" value={filters.kind} options={[["", "All types"], ...RESOURCE_KINDS.map((kind) => [kind, KIND_LABELS[kind]])]} />
                <Select selectRef={refs.vendor} label="Vendor" value={filters.vendor} options={[["", "All vendors"], ...vendors.map((vendor) => [vendor, vendor])]} />
                <Select selectRef={refs.category} label="Category" value={filters.category} options={[["", "All categories"], ...Object.entries(CATEGORIES).map(([id, category]) => [id, category.label])]} />
                <Select selectRef={refs.risk} label="Risk" value={filters.risk} options={[["", "All risks"], ...RISK_LEVELS.map((risk) => [risk, RISK_LABELS[risk].label])]} />
                <Select selectRef={refs.sort} label="Sort by" value={filters.sort} options={[["risk", "Risk"], ["duration", "Load time (longest first)"], ["size", "Size (largest first)"], ["url", "Address"]]} />
              </s-grid>
              <s-stack direction="inline" gap="base">
                <s-button onClick={apply} {...(loading ? { loading: true } : {})}>Apply</s-button>
                <s-link href={withParams({ scanId: filters.scanId }, {})}>Clear filters</s-link>
              </s-stack>
            </s-stack>
          </s-section>

          <s-section heading={`Resources (${resources.length})`} padding="none">
            {resources.length === 0 ? (
              <s-box padding="base">
                <s-paragraph>No resources match these filters.</s-paragraph>
              </s-box>
            ) : (
              <s-table {...(loading ? { loading: true } : {})}>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Resource</s-table-header>
                  <s-table-header>Type</s-table-header>
                  <s-table-header>Vendor</s-table-header>
                  <s-table-header>Party</s-table-header>
                  <s-table-header>Loading</s-table-header>
                  <s-table-header format="numeric">Size</s-table-header>
                  <s-table-header format="numeric">Load time</s-table-header>
                  <s-table-header format="numeric">Confidence</s-table-header>
                  <s-table-header listSlot="secondary">Risk</s-table-header>
                  <s-table-header>Suggested action</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {resources.map((resource) => (
                    <s-table-row key={resource.id}>
                      <s-table-cell>
                        <s-link href={withParams(filters, { resourceId: resource.id })} accessibilityLabel={`Details for ${resource.url}`}>
                          {shortUrl(resource.url)}
                        </s-link>
                      </s-table-cell>
                      <s-table-cell>{KIND_LABELS[resource.kind] ?? resource.kind}</s-table-cell>
                      <s-table-cell>{resource.vendor}</s-table-cell>
                      <s-table-cell>{PARTY_LABELS[resource.party] ?? resource.party}</s-table-cell>
                      <s-table-cell>{resource.loading ?? UNAVAILABLE}</s-table-cell>
                      <s-table-cell>{formatBytes(resource.sizeBytes)}</s-table-cell>
                      <s-table-cell>{formatDuration(resource.durationMs)}</s-table-cell>
                      <s-table-cell>{resource.confidence}%</s-table-cell>
                      <s-table-cell>
                        <s-badge tone={RISK_LABELS[resource.risk]?.tone ?? "neutral"}>
                          {RISK_LABELS[resource.risk]?.label ?? resource.risk}
                        </s-badge>
                      </s-table-cell>
                      <s-table-cell>{OUTCOME_LABELS[resource.outcome] ?? resource.outcome}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )}
          </s-section>
        </>
      )}

      <s-section heading="Import a browser report">
        <s-stack gap="base">
          <s-paragraph>
            A browser report adds sizes and load times, and works on
            password-protected stores. With optimizations switched on in
            Settings and the app embed enabled, open your storefront, open the
            browser console and run{" "}
            <s-text type="strong">copy(await KonvertSpeedBooster.whenObserved() &amp;&amp; KonvertSpeedBooster.getReport())</s-text>
            , then paste the result here. The report holds file addresses
            without query strings, sizes and timings: no visitor data.
          </s-paragraph>
          <s-text-area ref={reportRef} label="Report" rows={4}></s-text-area>
          <s-stack direction="inline">
            <s-button onClick={importReport} {...(busy ? { loading: true, disabled: true } : {})}>
              Import report
            </s-button>
          </s-stack>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
