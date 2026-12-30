/**
 * @file Store context and audit targets for the Audits page.
 *
 * - loadStoreContext: from the Admin API, the storefront's primary domain,
 *   whether the storefront password is on, the live and unpublished themes
 *   (needs read_themes; without it only the live theme is offered) and, for
 *   the page picker (T-15), recently updated products and collections
 *   (needs read_products; without it the product page is the first product
 *   linked from the home page and the collection page is /collections/all).
 * - resolveAuditTarget: turns the form's page, chosen product or collection,
 *   theme and custom URL into the URL to test and the labels saved on the
 *   audit. Every URL is on the store's own domain: a chosen product or
 *   collection is looked up again through the Admin API (never trusted from
 *   the browser), and custom URLs on other sites are refused.
 *
 * Unpublished themes are tested through Shopify's preview link
 * (?preview_theme_id=<id>). Shopify answers that link with a redirect to the
 * plain URL and remembers the theme in a cookie (checked against a public
 * demo store in December 2026), so the audit must hand Google the preview
 * link itself, not the address it redirects to: see `keepRequestedUrl` in
 * run-audit.server.js.
 */
import { AuditError, ERROR_CODES } from "./audit-error.server.js";
import { fetchStorefrontPage, parseHtmlResources } from "./storefront-scan.server.js";
import { LIVE_THEME_VALUE, PAGE_TYPES, PAGE_TYPE_VALUES } from "../audits/targets.js";

const ADMIN_TIMEOUT_MS = 10_000;
export const THEMES_SCOPE = "read_themes";
export const PRODUCTS_SCOPE = "read_products";
const PICKER_LIMIT = 25;
// Shopify handles: letters (any script), digits, hyphens and underscores.
const HANDLE_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,254}$/u;

export const STORE_CONTEXT_QUERY = `#graphql
  query AuditStoreContext {
    shop {
      primaryDomain {
        url
      }
    }
  }`;

export const PASSWORD_QUERY = `#graphql
  query AuditStorefrontPassword {
    onlineStore {
      passwordProtection {
        enabled
      }
    }
  }`;

export const THEMES_QUERY = `#graphql
  query AuditThemes {
    themes(first: 50, roles: [MAIN, UNPUBLISHED]) {
      nodes {
        id
        name
        role
        processing
        processingFailed
        updatedAt
      }
    }
  }`;

export const PICKER_QUERY = `#graphql
  query AuditPagePicker($first: Int!) {
    products(first: $first, sortKey: UPDATED_AT, reverse: true, query: "status:active") {
      nodes {
        handle
        title
        onlineStoreUrl
      }
    }
    collections(first: $first, sortKey: UPDATED_AT, reverse: true) {
      nodes {
        handle
        title
      }
    }
  }`;

export const PRODUCT_BY_HANDLE_QUERY = `#graphql
  query AuditProductByHandle($handle: String!) {
    productByIdentifier(identifier: { handle: $handle }) {
      handle
      status
      onlineStoreUrl
    }
  }`;

export const COLLECTION_BY_HANDLE_QUERY = `#graphql
  query AuditCollectionByHandle($handle: String!) {
    collectionByIdentifier(identifier: { handle: $handle }) {
      handle
    }
  }`;

async function runGraphql(admin, query, variables) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("Admin API timed out")), ADMIN_TIMEOUT_MS);
  });
  try {
    const options = variables ? { variables, tries: 2 } : { tries: 2 };
    const response = await Promise.race([admin.graphql(query, options), timeout]);
    const body = await response.json();
    if (body.errors?.length) throw new Error(`GraphQL errors: ${body.errors.length}`);
    return body.data;
  } finally {
    clearTimeout(timer);
  }
}

/** "gid://shopify/OnlineStoreTheme/123" -> "123"; anything else -> null. */
export function themeNumericId(gid) {
  const match = /^gid:\/\/shopify\/OnlineStoreTheme\/(\d{1,20})$/.exec(String(gid ?? ""));
  return match ? match[1] : null;
}

/**
 * Reads what the Audits page needs from the Admin API. Each part fails on
 * its own: a failure is reported as unknown, never guessed.
 *
 * @param {{ graphql: Function }} admin From authenticate.admin.
 * @param {{ shop: string, scope?: string }} session The verified session.
 * @returns {Promise<{
 *   storeUrl: string,
 *   passwordEnabled: boolean | null,
 *   themes: { id: string, name: string, role: "MAIN" | "UNPUBLISHED", updatedAt: string }[] | null,
 *   themesStatus: "ok" | "missing-scope" | "unavailable",
 * }>} `storeUrl` falls back to the myshopify.com domain. `passwordEnabled`
 *   is null when unknown. `themes` is null unless themesStatus is "ok";
 *   themes still processing are left out.
 */
export async function loadStoreContext(admin, session) {
  const scopes = String(session.scope ?? "").split(",").map((scope) => scope.trim());
  const hasThemesScope = scopes.includes(THEMES_SCOPE);
  const hasProductsScope = scopes.includes(PRODUCTS_SCOPE);

  const [shopResult, passwordResult, themesResult, pickerResult] = await Promise.allSettled([
    runGraphql(admin, STORE_CONTEXT_QUERY),
    runGraphql(admin, PASSWORD_QUERY),
    hasThemesScope ? runGraphql(admin, THEMES_QUERY) : Promise.resolve(null),
    hasProductsScope ? runGraphql(admin, PICKER_QUERY, { first: PICKER_LIMIT }) : Promise.resolve(null),
  ]);

  const primaryUrl = shopResult.status === "fulfilled" ? shopResult.value?.shop?.primaryDomain?.url : null;
  const enabled = passwordResult.status === "fulfilled"
    ? passwordResult.value?.onlineStore?.passwordProtection?.enabled
    : undefined;

  let themes = null;
  let themesStatus = "unavailable";
  if (!hasThemesScope) {
    themesStatus = "missing-scope";
  } else if (themesResult.status === "fulfilled" && Array.isArray(themesResult.value?.themes?.nodes)) {
    themesStatus = "ok";
    themes = themesResult.value.themes.nodes
      .filter((theme) => !theme.processing && !theme.processingFailed && themeNumericId(theme.id))
      .map((theme) => ({
        id: themeNumericId(theme.id),
        name: String(theme.name).slice(0, 255),
        role: theme.role,
        updatedAt: theme.updatedAt,
      }))
      // The live theme first, then drafts by most recently edited.
      .sort((a, b) =>
        a.role === b.role ? String(b.updatedAt).localeCompare(String(a.updatedAt)) : a.role === "MAIN" ? -1 : 1,
      );
  }
  let products = null;
  let collections = null;
  let pagesStatus = "unavailable";
  if (!hasProductsScope) {
    pagesStatus = "missing-scope";
  } else if (pickerResult.status === "fulfilled" && pickerResult.value) {
    pagesStatus = "ok";
    const valid = (node) => typeof node?.handle === "string" && HANDLE_PATTERN.test(node.handle);
    products = (pickerResult.value.products?.nodes ?? [])
      // Only products the Online Store shows have a page to test.
      .filter((node) => valid(node) && node.onlineStoreUrl)
      .map((node) => ({ handle: node.handle, title: String(node.title ?? node.handle).slice(0, 120) }));
    collections = (pickerResult.value.collections?.nodes ?? [])
      .filter(valid)
      .map((node) => ({ handle: node.handle, title: String(node.title ?? node.handle).slice(0, 120) }));
  }

  for (const result of [shopResult, passwordResult, themesResult, pickerResult]) {
    if (result.status === "rejected") {
      // The error can include request details; only its kind is logged.
      console.error(`Audits page: an Admin API read failed (${result.reason?.name ?? "Error"}).`);
    }
  }

  return {
    storeUrl: typeof primaryUrl === "string" && /^https:\/\//.test(primaryUrl)
      ? primaryUrl.replace(/\/+$/, "")
      : `https://${session.shop}`,
    passwordEnabled: typeof enabled === "boolean" ? enabled : null,
    themes,
    themesStatus,
    products,
    collections,
    pagesStatus,
  };
}

/**
 * Looks a product or collection handle up in the shop's own catalogue
 * through the Admin API (the session's client, so another shop's handles
 * are never found).
 *
 * @param {{ graphql: Function }} admin From authenticate.admin.
 * @param {"product" | "collection"} kind
 * @param {string} handle
 * @returns {Promise<string | null>} The storefront path, or null when the
 *   handle is unknown or (products) not on the Online Store.
 */
export async function lookupStorefrontPath(admin, kind, handle) {
  if (!HANDLE_PATTERN.test(handle)) return null;
  if (kind === "product") {
    const data = await runGraphql(admin, PRODUCT_BY_HANDLE_QUERY, { handle });
    const product = data?.productByIdentifier;
    if (!product || product.handle !== handle || !product.onlineStoreUrl) return null;
    return `/products/${encodeURIComponent(handle)}`;
  }
  const data = await runGraphql(admin, COLLECTION_BY_HANDLE_QUERY, { handle });
  const collection = data?.collectionByIdentifier;
  if (!collection || collection.handle !== handle) return null;
  return `/collections/${encodeURIComponent(handle)}`;
}

/**
 * Finds the first product page linked from the home page (same site only).
 *
 * @param {string} storeUrl e.g. https://example.com
 * @param {{ fetchPage?: typeof fetchStorefrontPage }} [options] For tests.
 * @returns {Promise<string>} The product page's path.
 * @throws {AuditError} When the home page cannot be read (password page,
 *   errors) or links to no product.
 */
export async function findProductPath(storeUrl, { fetchPage = fetchStorefrontPage } = {}) {
  const home = await fetchPage(`${storeUrl}/`);
  const { links } = parseHtmlResources(home.html, home.url);
  if (!links.product) {
    throw new AuditError(
      "No product link was found on your home page. Choose Custom URL and enter a product page address.",
      { code: ERROR_CODES.PAGE_NOT_FOUND },
    );
  }
  return new URL(links.product).pathname;
}

function isStoreHost(url, context, shopDomain) {
  const hosts = [new URL(context.storeUrl).hostname, shopDomain].map((host) => host.toLowerCase());
  return hosts.includes(url.hostname.toLowerCase());
}

/**
 * Works out what one audit tests.
 *
 * @param {object} options
 * @param {{ pageType?: unknown, theme?: unknown, url?: unknown,
 *   handle?: unknown }} options.input The submitted form values; `handle` is
 *   the chosen product or collection ("" or missing: the default page).
 * @param {Awaited<ReturnType<typeof loadStoreContext>>} options.context
 * @param {string} options.shopDomain From the session.
 * @param {(storeUrl: string) => Promise<string>} [options.findProduct]
 * @param {(kind: string, handle: string) => Promise<string | null>} [options.lookupPath]
 *   lookupStorefrontPath bound to the session's Admin API client. Required
 *   when a handle is submitted.
 * @returns {Promise<{ url: string, pageType: string, theme: { id: string | null,
 *   name: string | null, role: string } | null, keepRequestedUrl: boolean }
 *   | { error: string }>} `url` is still checked by run-audit (validatePublicUrl).
 */
export async function resolveAuditTarget({ input, context, shopDomain, findProduct = findProductPath, lookupPath = null }) {
  const pageType = String(input.pageType ?? "");
  if (!PAGE_TYPE_VALUES.includes(pageType)) return { error: "Choose a page to test." };

  const themeValue = String(input.theme ?? LIVE_THEME_VALUE);
  let theme;
  if (themeValue === LIVE_THEME_VALUE) {
    const live = context.themes?.find((item) => item.role === "MAIN");
    theme = { id: live?.id ?? null, name: live?.name ?? null, role: "MAIN" };
  } else {
    const found = context.themes?.find((item) => item.id === themeValue);
    if (!found) return { error: "That theme is no longer available. Reload the page and choose again." };
    theme = { id: found.id, name: found.name, role: found.role };
  }

  let url;
  if (pageType === "custom") {
    try {
      url = new URL(String(input.url ?? "").trim());
    } catch {
      return { error: "Enter a full address, starting with https://" };
    }
    if (url.protocol !== "https:" || !isStoreHost(url, context, shopDomain)) {
      return {
        error: `Enter an address on your own store (${new URL(context.storeUrl).hostname} or ${shopDomain}). Other websites cannot be audited.`,
      };
    }
  } else {
    let path = PAGE_TYPES.find((page) => page.value === pageType).path;
    const handle = String(input.handle ?? "").trim();
    if ((pageType === "product" || pageType === "collection") && handle) {
      if (!lookupPath) return { error: "Choosing a specific page is unavailable right now. Reload the page." };
      const found = await lookupPath(pageType, handle);
      if (!found) {
        return { error: `That ${pageType} was not found on your Online Store. Reload the page and choose again.` };
      }
      path = found;
    } else if (pageType === "product") {
      try {
        path = await findProduct(context.storeUrl);
      } catch (error) {
        if (error instanceof AuditError) return { error: error.message };
        throw error;
      }
    }
    url = new URL(path, `${context.storeUrl}/`);
  }

  // A preview link replaces any theme chosen in the URL itself.
  url.searchParams.delete("preview_theme_id");
  if (theme.role !== "MAIN") url.searchParams.set("preview_theme_id", theme.id);

  return { url: url.href, pageType, theme, keepRequestedUrl: theme.role !== "MAIN" };
}
