/**
 * @file Evidence of Shopify's native prefetching (speculation rules), from the
 * server-side storefront scan (services/storefront-scan.server.js), and what
 * that evidence can and cannot prove.
 *
 * How Shopify delivers its rules: a `Speculation-Rules` response header on
 * Online Store pages, pointing to
 * /cdn/shopifycloud/storefront/assets/storefront/...specrules-*.json
 * (tag "shopify_storefront_moderate"), often with an empty
 * `<script type="speculationrules">{}</script>` in the HTML.
 *
 * What the scan can prove: tested in December 2026, Shopify sends that header
 * only to requests that look like a Chrome-class browser (client hints,
 * sec-fetch headers and more together). The scanner identifies itself
 * honestly and does not imitate a browser, so it normally does NOT receive
 * the header. Therefore:
 * - a header or a rules tag in the scanned HTML proves native rules exist
 *   ("present");
 * - their absence proves nothing ("not-observed"), and is never treated as
 *   absence of native rules;
 * - a failed or password-blocked scan is "check-failed", and no scan yet is
 *   "not-checked".
 * There is deliberately no "absent" state: nothing here lets Konvert's own
 * prefetch rules onto a storefront (storefront/src/prefetch.js defers unless
 * its config carries a permission, which the server never publishes).
 *
 * Pure functions: shared by the scan, the services and the pages.
 */

export const NATIVE_PREFETCH_STATES = Object.freeze({
  PRESENT: "present",
  NOT_OBSERVED: "not-observed",
  CHECK_FAILED: "check-failed",
  NOT_CHECKED: "not-checked",
});

export const MAX_HEADER_LENGTH = 300;
const MAX_RULE_SETS = 5;
const SHOPIFY_RULES_PATH = /^\/cdn\/shopifycloud\//;

/**
 * The rule-set URLs in a `Speculation-Rules` header value: a list of quoted
 * URL strings (RFC 8941 structured field). Query strings and fragments are
 * dropped; at most five are kept.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseSpeculationRulesHeader(value) {
  if (typeof value !== "string") return [];
  const urls = [];
  for (const match of value.matchAll(/"([^"\\]{1,500})"/g)) {
    const url = match[1].split(/[?#]/)[0];
    if (url && urls.length < MAX_RULE_SETS) urls.push(url);
  }
  return urls;
}

/**
 * The evidence kept for one scanned page.
 *
 * @param {unknown} header The page's `Speculation-Rules` response header, or
 *   null when the response had none.
 * @param {number} tags How many `<script type="speculationrules">` tags the
 *   page's HTML has (any content, an empty `{}` included).
 * @returns {{ header: string | null, ruleSets: string[], tags: number }}
 */
export function pageEvidence(header, tags) {
  const text = typeof header === "string" && header.trim() !== "" ? header.trim() : null;
  return {
    header: text && text.slice(0, MAX_HEADER_LENGTH),
    ruleSets: parseSpeculationRulesHeader(text),
    tags: Number.isInteger(tags) && tags > 0 ? tags : 0,
  };
}

/**
 * What the newest server scan says about native prefetching.
 *
 * @param {{ status: string, createdAt: Date | string, errorCode?: string | null,
 *   pages?: unknown } | null} scan The shop's newest SERVER ResourceScan.
 * @returns {{ state: string, checkedAt: Date | null, scanStatus: string | null,
 *   errorCode: string | null, shopifyRules: boolean,
 *   pages: { path: string, pageType: string,
 *     status: "present" | "not-observed" | "failed" | "not-recorded",
 *     header: string | null, ruleSets: string[], tags: number, errorCode: string | null }[] }}
 */
export function summarizeNativePrefetch(scan) {
  if (!scan) {
    return { state: NATIVE_PREFETCH_STATES.NOT_CHECKED, checkedAt: null, scanStatus: null, errorCode: null, shopifyRules: false, pages: [] };
  }
  const pages = (Array.isArray(scan.pages) ? scan.pages : [])
    .filter((page) => page && typeof page === "object")
    .map((page) => {
      const evidence = page.nativeRules && typeof page.nativeRules === "object" ? page.nativeRules : null;
      const header = evidence && typeof evidence.header === "string" ? evidence.header : null;
      const ruleSets = evidence && Array.isArray(evidence.ruleSets) ? evidence.ruleSets.filter((url) => typeof url === "string") : [];
      const tags = evidence && Number.isInteger(evidence.tags) ? evidence.tags : 0;
      let status = header || tags > 0 ? "present" : "not-observed";
      if (!evidence) status = "not-recorded"; // a scan from before evidence was kept
      if (page.errorCode) status = "failed";
      return {
        path: typeof page.path === "string" ? page.path : "",
        pageType: typeof page.pageType === "string" ? page.pageType : "",
        status,
        header,
        ruleSets,
        tags,
        errorCode: typeof page.errorCode === "string" ? page.errorCode : null,
      };
    });
  const base = {
    checkedAt: scan.createdAt ? new Date(scan.createdAt) : null,
    scanStatus: scan.status,
    errorCode: scan.errorCode ?? null,
    shopifyRules: pages.some((page) => page.ruleSets.some((url) => SHOPIFY_RULES_PATH.test(url))),
    pages,
  };
  if (pages.some((page) => page.status === "present")) return { state: NATIVE_PREFETCH_STATES.PRESENT, ...base };
  if (scan.status !== "COMPLETED") return { state: NATIVE_PREFETCH_STATES.CHECK_FAILED, ...base };
  return { state: NATIVE_PREFETCH_STATES.NOT_OBSERVED, ...base };
}
