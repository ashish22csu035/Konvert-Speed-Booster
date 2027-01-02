/**
 * @file Did PageSpeed test the storefront, or the Shopify password page?
 *
 * A successful PageSpeed response only says Lighthouse loaded *a* page. For a
 * password-protected store reached through a theme preview link, that page
 * could still be the password page (an expired link), so the raw Lighthouse
 * result is inspected for evidence of each. No single selector decides: the
 * evidence is grouped by kind, and a kind counts once however often it
 * appears, so one theme's markup cannot tip the result.
 *
 * Password page evidence:
 * - "final-url": the final, main-document or displayed URL is /password
 *   (decisive on its own).
 * - "password-document": a document request to /password.
 * - "password-form": a page element is Shopify's storefront password form
 *   (a form posting to /password, or form_type=storefront_password).
 * - "password-input" and "password-text" (weak): a password input, or
 *   password-page wording, in an element Lighthouse reported.
 *
 * Storefront evidence: links to products or collections, an add-to-cart form,
 * product images, and storefront data requests for products or collections.
 *
 * Outcomes (CHECK_STATUSES):
 * - PASSWORD_PAGE_DETECTED: the final URL is /password, or strong password
 *   evidence without storefront evidence of two kinds.
 * - STOREFRONT_CONFIRMED: storefront evidence of at least two kinds and no
 *   strong password evidence.
 * - UNVERIFIED: anything else, including conflicting evidence.
 * A redirect (Shopify drops the preview parameters after setting its cookie)
 * is recorded but does not change the outcome.
 *
 * Lighthouse only reports some elements (those its audits mention), so a
 * plain page can be UNVERIFIED without anything being wrong.
 *
 * Pure functions with no network or database access; used by
 * run-audit.server.js, and by the report pages for the stored result.
 */

export const CHECK_STATUSES = Object.freeze({
  CONFIRMED: "STOREFRONT_CONFIRMED",
  UNVERIFIED: "UNVERIFIED",
  PASSWORD_PAGE: "PASSWORD_PAGE_DETECTED",
});

// Limits on how much of a large response is walked.
const MAX_DEPTH = 8;
const MAX_NODES = 3000;
const MAX_REQUESTS = 2000;

const STRONG_PASSWORD = new Set(["final-url", "password-document", "password-form"]);

const PASSWORD_FORM = /<form\b[^>]*\baction=["'][^"']*\/password(?:[?#][^"']*)?["']|storefront_password/i;
const PASSWORD_INPUT = /<input\b[^>]*\btype=["']?password\b/i;
const PASSWORD_TEXT = /enter (?:the )?store using password|this store is password protected|store owner\? log in here/i;
const PRODUCT_LINK = /\bhref=["'][^"']*\/products\/[^"'?#/]+/i;
const COLLECTION_LINK = /\bhref=["'][^"']*\/collections\/[^"'?#/]+/i;
const CART_FORM = /<form\b[^>]*\baction=["'][^"']*\/cart\/add\b/i;

const pathOf = (value) => {
  try {
    return new URL(String(value)).pathname;
  } catch {
    return null;
  }
};

// Every Lighthouse "node" item (an element an audit points at), wherever it
// sits in an audit's details: directly in items, as an item's `node`, or in
// nested tables and lists.
function collectNodes(audits) {
  const nodes = [];
  const visit = (value, depth) => {
    if (nodes.length >= MAX_NODES || depth > MAX_DEPTH || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (value.type === "node") {
      nodes.push({
        snippet: typeof value.snippet === "string" ? value.snippet : "",
        selector: typeof value.selector === "string" ? value.selector : "",
        label: typeof value.nodeLabel === "string" ? value.nodeLabel : "",
      });
    }
    for (const key of ["items", "node", "subItems", "details", "value"]) {
      if (key in value) visit(value[key], depth + 1);
    }
  };
  for (const audit of Object.values(audits ?? {})) visit(audit?.details, 0);
  return nodes;
}

function collectRequests(audits) {
  const items = audits?.["network-requests"]?.details?.items;
  return Array.isArray(items) ? items.slice(0, MAX_REQUESTS) : [];
}

const isShopifyImage = (request) =>
  /^image$/i.test(String(request.resourceType ?? "")) &&
  /\/(?:cdn\/shop|s\/files\/[^?#]*)\/products\//i.test(String(request.url ?? ""));

const isStorefrontData = (request, hosts) => {
  try {
    const url = new URL(String(request.url));
    return (
      hosts.has(url.hostname.toLowerCase()) &&
      /^\/(?:products|collections)\/[^/]+/.test(url.pathname) &&
      !/^document$/i.test(String(request.resourceType ?? ""))
    );
  } catch {
    return false;
  }
};

/**
 * Inspects one raw PageSpeed response.
 *
 * @param {object} response Raw JSON from fetchPageSpeed.
 * @returns {{
 *   status: "STOREFRONT_CONFIRMED" | "UNVERIFIED" | "PASSWORD_PAGE_DETECTED",
 *   reason: string,
 *   evidence: { password: string[], storefront: string[] },
 *   redirected: boolean,
 *   redirectWarning: boolean,
 *   finalPath: string | null,
 * }} `reason` is merchant-safe; `evidence` lists the kinds found. No URL or
 *   query string is returned, so nothing here can carry a bypass token.
 */
export function checkAuditedPage(response) {
  const lighthouse = response?.lighthouseResult ?? {};
  const audits = lighthouse.audits ?? {};
  const password = new Set();
  const storefront = new Set();

  const finalUrls = [lighthouse.finalDisplayedUrl, lighthouse.finalUrl, lighthouse.mainDocumentUrl].filter(Boolean);
  const finalPath = pathOf(finalUrls[0]);
  if (finalUrls.some((url) => pathOf(url) === "/password")) password.add("final-url");

  const hosts = new Set(
    [lighthouse.requestedUrl, ...finalUrls]
      .map((url) => {
        try {
          return new URL(String(url)).hostname.toLowerCase();
        } catch {
          return null;
        }
      })
      .filter(Boolean),
  );

  for (const request of collectRequests(audits)) {
    if (/^document$/i.test(String(request.resourceType ?? "")) && pathOf(request.url) === "/password") {
      password.add("password-document");
    }
    if (isShopifyImage(request)) storefront.add("product-image");
    if (isStorefrontData(request, hosts)) storefront.add("storefront-request");
  }

  for (const node of collectNodes(audits)) {
    const text = `${node.snippet} ${node.label}`;
    if (PASSWORD_FORM.test(node.snippet)) password.add("password-form");
    if (PASSWORD_INPUT.test(node.snippet)) password.add("password-input");
    if (PASSWORD_TEXT.test(text)) password.add("password-text");
    if (PRODUCT_LINK.test(node.snippet)) storefront.add("product-link");
    if (COLLECTION_LINK.test(node.snippet)) storefront.add("collection-link");
    if (CART_FORM.test(node.snippet)) storefront.add("cart-form");
  }

  const requestedPath = pathOf(lighthouse.requestedUrl);
  const redirectWarning = (lighthouse.runWarnings ?? []).some((warning) => /redirect/i.test(String(warning)));
  const redirected = redirectWarning || (requestedPath !== null && finalPath !== null && requestedPath !== finalPath);

  const strongPassword = [...password].some((kind) => STRONG_PASSWORD.has(kind));
  let status;
  let reason;
  if (password.has("final-url") || (strongPassword && storefront.size < 2)) {
    status = CHECK_STATUSES.PASSWORD_PAGE;
    reason = "PageSpeed ended on Shopify's password page, not your storefront.";
  } else if (!strongPassword && storefront.size >= 2) {
    status = CHECK_STATUSES.CONFIRMED;
    reason = "PageSpeed's result shows storefront content (such as product links, product images or a cart form).";
  } else if (strongPassword) {
    status = CHECK_STATUSES.UNVERIFIED;
    reason = "PageSpeed's result shows both storefront content and a password form, so we could not tell which page was tested.";
  } else {
    status = CHECK_STATUSES.UNVERIFIED;
    reason = "PageSpeed's result did not show enough storefront content to confirm that your storefront, not the password page, was tested.";
  }

  return {
    status,
    reason,
    evidence: { password: [...password].sort(), storefront: [...storefront].sort() },
    redirected,
    redirectWarning,
    finalPath,
  };
}

/**
 * One outcome for an audit's runs: confirmed only if every run was.
 *
 * @param {(ReturnType<typeof checkAuditedPage> | null | undefined)[]} checks
 * @returns {ReturnType<typeof checkAuditedPage> & { runs: number } | null}
 *   Null when no run has a check (runs saved before this existed).
 */
export function combineStorefrontChecks(checks) {
  const known = checks.filter((check) => check && typeof check.status === "string");
  if (known.length === 0) return null;
  const worst =
    known.find((check) => check.status === CHECK_STATUSES.PASSWORD_PAGE) ??
    known.find((check) => check.status === CHECK_STATUSES.UNVERIFIED) ??
    known[0];
  const union = (side) => [...new Set(known.flatMap((check) => check.evidence?.[side] ?? []))].sort();
  return {
    status: worst.status,
    reason: worst.reason,
    evidence: { password: union("password"), storefront: union("storefront") },
    redirected: known.some((check) => check.redirected),
    redirectWarning: known.some((check) => check.redirectWarning),
    finalPath: worst.finalPath ?? null,
    runs: known.length,
  };
}

/**
 * Whether an audit's numbers may be used as storefront performance: in
 * comparisons, before-and-after, fix verification and as
 * the "latest audit" of the dashboard, Fix Center and Image Optimizer.
 *
 * Only audits made through a preview link need a confirmed storefront: they
 * could have measured the password page. Public audits (and older audits
 * without an access mode) stay usable whatever their check says, because a
 * public page needs no bypass and a result that showed the password page
 * already failed; an UNVERIFIED check there usually just means a plain page.
 *
 * @param {{ accessMode?: string | null, storefrontCheck?: string | null } | null} audit
 * @returns {boolean}
 */
export function isReliableAudit(audit) {
  if (!audit) return false;
  return audit.accessMode !== "PREVIEW_LINK" || audit.storefrontCheck === CHECK_STATUSES.CONFIRMED;
}

/** Shown wherever an unconfirmed audit is left out. */
export const UNRELIABLE_EXPLANATION =
  "PageSpeed's result could not be confirmed to show your storefront rather than the password page, so it is not used for comparisons, fix verification, the dashboard or the Fix Center.";

// Query parameters that grant storefront access and must never be stored or
// shown: Shopify's password bypass token and preview keys, also when the URL
// they are in is itself percent-encoded inside another URL (%3F, %26, %3D).
const ACCESS_PARAM = /((?:[?&]|%3F|%26)(?:_bt|key|preview_key)(?:=|%3D))((?:(?!%26)[^&#\s"'<>)\]])+)/gi;
const MIN_SECRET_LENGTH = 8;

/**
 * A copy of a value with every bypass token in its strings replaced by
 * "[removed]": URLs in a parsed report (final URL, warnings, insight URLs)
 * may still carry the token PageSpeed was given.
 *
 * @template T
 * @param {T} value
 * @param {string[]} [secrets] Exact values to remove wherever they appear,
 *   such as the token itself in its raw and encoded forms (catches places
 *   the parameter pattern cannot recognise).
 * @returns {T}
 */
export function redactAccessTokens(value, secrets = []) {
  const known = secrets.filter((secret) => typeof secret === "string" && secret.length >= MIN_SECRET_LENGTH);
  const clean = (item) => {
    if (typeof item === "string") {
      let text = item.replace(ACCESS_PARAM, "$1[removed]");
      for (const secret of known) text = text.split(secret).join("[removed]");
      return text;
    }
    if (Array.isArray(item)) return item.map(clean);
    if (item && typeof item === "object" && !(item instanceof Date)) {
      return Object.fromEntries(Object.entries(item).map(([key, entry]) => [key, clean(entry)]));
    }
    return item;
  };
  return clean(value);
}
