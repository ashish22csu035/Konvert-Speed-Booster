/**
 * @file The Image Optimizer (/app/image-optimizer): read-only analysis
 * (T-32, option A of docs/phase4/T-32-image-optimizer-design.md).
 *
 * Shows which images on audited pages are larger than needed, from the
 * latest audit and resource scan of the session's shop, and (Phase 5) checks
 * the product images of the 25 most recently updated products with
 * read_products: size, file weight, format, alt text, and — matched with the
 * audit and scan — delivery, LCP, width/height attributes and srcset
 * (app/images/catalog.js). Every finding is labelled confirmed or
 * suspected. Konvert does not compress, replace, reorder or delete images:
 * the page only reads.
 */
import { useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { findLatestCompletedAudit } from "../services/audit-store.server";
import { listScanFindings, listScanImages } from "../services/resource-inventory.server";
import { analyseImages } from "../images/analysis";
import { analyseCatalog, filterImages, FINDING_LABELS } from "../images/catalog";
import { readProductImages } from "../images/products.server";
import { useElementChange } from "../components/use-element-change";
import { DEVICE_LABELS, formatDateTime } from "../audits/format";
import { formatBytes, shortUrl } from "../resources/format";
import { SECTIONS } from "../navigation/sections";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const [audit, findings, scanImages, products] = await Promise.all([
    findLatestCompletedAudit(db, session.shop, { reliableOnly: true }),
    listScanFindings(db, session.shop),
    listScanImages(db, session.shop),
    readProductImages(admin, session),
  ]);
  const catalog = analyseCatalog({
    images: products.images,
    lighthouse: audit?.report?.insights?.images ?? [],
    lcpSnippet: audit?.report?.insights?.lcp?.element?.snippet ?? null,
    scanImages,
  });
  return {
    catalog: { status: products.status, ...catalog },
    audit: audit && {
      id: audit.id,
      createdAt: audit.createdAt,
      device: audit.device,
      requestedUrl: audit.requestedUrl,
      hasInsights: Boolean(audit.report?.insights),
    },
    scan: findings.scan,
    analysis: analyseImages(audit, findings.resources),
  };
};

const SCAN_RULE_LABELS = {
  "oversized-image": "Much larger than displayed",
  "lazy-offscreen-image": "Below the first screen but loads immediately",
  "eager-first-screen-image": "First-screen image is lazy-loaded",
};

function ProductImages({ catalog }) {
  const [params, setParams] = useSearchParams();
  const finding = params.get("finding") ?? "";
  const confidence = params.get("confidence") ?? "";
  const sort = params.get("sort") ?? "findings";
  const set = (key, value) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const findingRef = useElementChange((value) => set("finding", value));
  const confidenceRef = useElementChange((value) => set("confidence", value));
  const sortRef = useElementChange((value) => set("sort", value));

  if (catalog.status === "missing-scope") {
    return (
      <s-section heading="Product images">
        <s-paragraph>
          Checking product images needs permission to read products. Reopen the
          app and approve the updated permissions; nothing is changed with it.
        </s-paragraph>
      </s-section>
    );
  }
  if (catalog.status === "unavailable") {
    return (
      <s-section heading="Product images">
        <s-paragraph>Your product images could not be loaded. Reload the page to try again.</s-paragraph>
      </s-section>
    );
  }
  if (catalog.analysed === 0) {
    return (
      <s-section heading="Product images">
        <s-paragraph>No product images found in your 25 most recently updated products.</s-paragraph>
      </s-section>
    );
  }
  const shown = filterImages(catalog.images, { finding, confidence, sort });
  const chips = Object.entries(catalog.counts);

  return (
    <s-section heading={`Product images (${catalog.analysed})`}>
      <s-stack gap="base">
        <s-text color="subdued">
          Images of your 25 most recently updated products (up to 10 each), as
          Shopify reports them. Confirmed: read directly from your data or
          reported by Lighthouse or the scan. Suspected: likely, but the data
          cannot prove it.
        </s-text>
        <s-stack direction="inline" gap="small-200">
          {chips.length === 0 ? (
            <s-badge tone="success">No findings</s-badge>
          ) : (
            chips.map(([id, count]) => (
              <s-badge key={id} tone={finding === id ? "info" : "neutral"}>
                {FINDING_LABELS[id]}: {count}
              </s-badge>
            ))
          )}
        </s-stack>
        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(200px, 1fr))" gap="base">
          <s-select ref={findingRef} label="Finding" value={finding}>
            <s-option value="">All images</s-option>
            {Object.entries(FINDING_LABELS).map(([id, label]) => (
              <s-option key={id} value={id}>{label}</s-option>
            ))}
          </s-select>
          <s-select ref={confidenceRef} label="Confidence" value={confidence}>
            <s-option value="">Any</s-option>
            <s-option value="CONFIRMED">Confirmed</s-option>
            <s-option value="SUSPECTED">Suspected</s-option>
          </s-select>
          <s-select ref={sortRef} label="Sort by" value={sort}>
            <s-option value="findings">Most findings</s-option>
            <s-option value="size">Largest file</s-option>
            <s-option value="product">Product</s-option>
          </s-select>
        </s-grid>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Image</s-table-header>
            <s-table-header listSlot="labeled">Product</s-table-header>
            <s-table-header listSlot="labeled">Size</s-table-header>
            <s-table-header listSlot="labeled">Findings</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {shown.map((image) => (
              <s-table-row key={image.mediaId}>
                <s-table-cell>
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <img src={`${image.url}${image.url.includes("?") ? "&" : "?"}width=64`} alt={image.alt ?? ""} width="40" height="40" loading="lazy" style={{ objectFit: "cover", borderRadius: 4 }} />
                    <s-text>{shortUrl(image.url)}</s-text>
                  </s-stack>
                </s-table-cell>
                <s-table-cell>
                  {image.productTitle} (image {image.position})
                </s-table-cell>
                <s-table-cell>
                  {image.width && image.height ? `${image.width}×${image.height}` : "Not reported"}
                  {image.fileSize ? ` · ${formatBytes(image.fileSize)}` : ""}
                  {image.mimeType ? ` · ${image.mimeType.replace("image/", "").toUpperCase()}` : ""}
                </s-table-cell>
                <s-table-cell>
                  {image.findings.length === 0 ? (
                    "—"
                  ) : (
                    <s-stack gap="small-100">
                      {image.findings.map((item) => (
                        <s-stack key={item.id} gap="none">
                          <s-stack direction="inline" gap="small-100">
                            <s-badge tone={item.confidence === "CONFIRMED" ? "warning" : "neutral"}>
                              {item.confidence === "CONFIRMED" ? "Confirmed" : "Suspected"}
                            </s-badge>
                            <s-text type="strong">{FINDING_LABELS[item.id]}</s-text>
                          </s-stack>
                          <s-text color="subdued">{item.detail}</s-text>
                        </s-stack>
                      ))}
                    </s-stack>
                  )}
                </s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
        {shown.length === 0 && <s-text color="subdued">No images match these filters.</s-text>}
      </s-stack>
    </s-section>
  );
}

export default function ImageOptimizerPage() {
  const { audit, scan, analysis, catalog } = useLoaderData();

  return (
    <s-page heading={SECTIONS.imageOptimizer.title}>
      <s-banner tone="info" heading="Analysis only">
        Konvert does not change, compress or replace your images. This page
        shows which images could be smaller and what to change. Automatic
        optimization is not available.
      </s-banner>

      <s-section heading="From your latest audit">
        {!audit ? (
          <s-stack gap="small-200">
            <s-paragraph>No completed audit yet.</s-paragraph>
            <s-link href="/app/audits">Run an audit</s-link>
          </s-stack>
        ) : !audit.hasInsights ? (
          <s-paragraph>
            Your latest audit was saved before image details were collected.
            Run a new audit to see them.
          </s-paragraph>
        ) : analysis.lighthouse.length === 0 ? (
          <s-paragraph>
            Lighthouse found no oversized images on {audit.requestedUrl} (
            {DEVICE_LABELS[audit.device]}, {formatDateTime(audit.createdAt)}).
          </s-paragraph>
        ) : (
          <s-stack gap="base">
            <s-text color="subdued">
              {audit.requestedUrl} · {DEVICE_LABELS[audit.device]} ·{" "}
              {formatDateTime(audit.createdAt)}. Lighthouse estimates about{" "}
              {formatBytes(analysis.lighthouseWastedBytes)} could be saved on this
              page in this test.
            </s-text>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Image</s-table-header>
                <s-table-header listSlot="labeled">Size</s-table-header>
                <s-table-header listSlot="labeled">Possible saving</s-table-header>
                <s-table-header listSlot="labeled">Who can fix it</s-table-header>
                <s-table-header listSlot="labeled">Reason</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {analysis.lighthouse.map((image, index) => (
                  <s-table-row key={`${index}-${image.url}`}>
                    <s-table-cell>{shortUrl(image.url)}</s-table-cell>
                    <s-table-cell>{formatBytes(image.totalBytes)}</s-table-cell>
                    <s-table-cell>{formatBytes(image.wastedBytes)}</s-table-cell>
                    <s-table-cell>
                      {image.shopifyCdn
                        ? "Theme image size (Shopify serves resized WebP/AVIF)"
                        : "The app or service that adds it"}
                    </s-table-cell>
                    <s-table-cell>{image.reasons.join(" ") || "—"}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          </s-stack>
        )}
      </s-section>

      <s-section heading="From your latest resource scan">
        {!scan ? (
          <s-stack gap="small-200">
            <s-paragraph>No resource scan yet.</s-paragraph>
            <s-link href="/app/resources">Scan resources</s-link>
          </s-stack>
        ) : analysis.scan.length === 0 ? (
          <s-paragraph>
            The scan of {formatDateTime(scan.createdAt)} found no image issues.
            Image sizes and positions are only measured by a browser report.
          </s-paragraph>
        ) : (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Image</s-table-header>
              <s-table-header listSlot="labeled">Finding</s-table-header>
              <s-table-header listSlot="labeled">Recommendation</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {analysis.scan.map((item, index) => (
                <s-table-row key={`${index}-${item.url}`}>
                  <s-table-cell>{shortUrl(item.url)}</s-table-cell>
                  <s-table-cell>{SCAN_RULE_LABELS[item.ruleId]}</s-table-cell>
                  <s-table-cell>{item.recommendation}</s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
      </s-section>

      <ProductImages catalog={catalog} />

      <s-section heading="How to make images smaller">
        <s-ordered-list>
          <s-list-item>
            Work on a duplicate, unpublished theme, then audit it from the
            Audits page before publishing.
          </s-list-item>
          <s-list-item>
            Make sure the theme asks Shopify for an image width close to the
            displayed size; Shopify then serves a resized, modern format.
          </s-list-item>
          <s-list-item>
            Keep the first-screen image loading eagerly; let images further down
            load lazily, with width and height set.
          </s-list-item>
          <s-list-item>
            Re-upload very large originals in Shopify admin if needed. Konvert
            does not replace product images.
          </s-list-item>
        </s-ordered-list>
        <s-link href="/app/fix-center">See all issues in the Fix Center</s-link>
      </s-section>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
