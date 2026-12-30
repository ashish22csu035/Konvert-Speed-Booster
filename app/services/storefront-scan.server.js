/**
 * @file Server-side storefront scanner (T-20): fetches up to three public
 * storefront pages (home page, one product, one collection) and lists the
 * resources their HTML references. Results are classified by the same code
 * the storefront runtime uses (storefront/src/classify.js and rules.js).
 *
 * What a server scan can and cannot see:
 * - It sees what the HTML references: scripts and how they load, stylesheets,
 *   images, iframes, videos, fonts declared inline, resource hints.
 * - It cannot see sizes, timings, the visitor's viewport, or files added later
 *   by scripts. Those stay null ("unavailable") here; a browser report from
 *   the storefront runtime (KonvertSpeedBooster.getReport()) supplies them.
 * - A password-protected store shows only its password page, so the scan
 *   stops with PASSWORD_PAGE instead of listing the password page's files.
 * - Native prefetching: each page's `Speculation-Rules` response header and
 *   speculation-rules tags are kept as evidence (prefetch/native-rules.js).
 *   Shopify normally sends that header only to real browsers, so a missing
 *   header here does not mean the store has no native rules.
 *
 * Network safety: every request goes through url-safety.server.js
 * (parsePublicUrl on each URL and redirect, the guarded DNS lookup), only to
 * the shop's own storefront, with a size cap and a timeout. The HTML is never
 * stored: only the resource list is kept (resource-inventory.server.js).
 * URLs are recorded without query strings (storefront/src/urls.js).
 */
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import { AuditError, ERROR_CODES, isTransientHttpStatus } from "./audit-error.server.js";
import { createGuardedLookup, parsePublicUrl } from "./url-safety.server.js";
import {
  createResourceSet,
  isJavaScriptType,
  kindFromExtension,
  scriptLoading,
} from "../../storefront/src/resources.js";
import { normalizeResourceUrl } from "../../storefront/src/urls.js";
import { pageEvidence } from "../prefetch/native-rules.js";

const MAX_HTML_BYTES = 3 * 1024 * 1024;
const PAGE_TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 5;
export const USER_AGENT = "KonvertSpeedBooster/1.0 (storefront resource inventory)";

const TOKEN =
  /<!--[\s\S]*?-->|<(script|style|template|noscript|textarea|svg)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<(link|img|iframe|video|source|a)\b([^>]*)>/gi;
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const FONT_URL = /url\(\s*["']?([^"')]+\.(?:woff2?|ttf|otf|eot)(?:[?#][^"')]*)?)["']?\s*\)/gi;
const PRODUCT_LINK = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/(?:collections\/[^/?#]+\/)?products\/[^/?#.]+$/i;
const COLLECTION_LINK = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/collections\/[^/?#.]+$/i;

const decodeEntities = (text) =>
  text
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

/** Parses a tag's attribute text into a lower-cased name → value map. */
export function parseAttributes(text) {
  const attributes = {};
  for (const match of text.matchAll(ATTRIBUTE)) {
    const name = match[1].toLowerCase();
    if (name in attributes) continue;
    const value = match[2] ?? match[3] ?? match[4];
    attributes[name] = value === undefined ? "" : decodeEntities(value);
  }
  return attributes;
}

/**
 * Lists the resources an HTML page references.
 *
 * @param {string} html
 * @param {string} pageUrl The page's final URL (relative URLs resolve to it).
 * @returns {{ resources: object[], summary: object,
 *   links: { product: string | null, collection: string | null } }}
 *   `links` are same-site product and collection pages to scan next.
 */
export function parseHtmlResources(html, pageUrl) {
  const set = createResourceSet(pageUrl);
  const pageHost = new URL(pageUrl).hostname;
  const summary = {
    inlineScripts: 0,
    inlineScriptBytes: 0,
    inlineStyles: 0,
    inlineStyleBytes: 0,
    resourceHints: {},
    speculationRules: 0,
    templateResources: 0,
    droppedResources: 0,
  };
  const links = { product: null, collection: null };

  const visit = (text, inTemplate) => {
    for (const match of text.matchAll(TOKEN)) {
      if (match[0].startsWith("<!--")) continue;
      const tag = (match[1] || match[4]).toLowerCase();
      const attrs = parseAttributes(match[2] ?? match[5] ?? "");
      const inner = match[3] ?? "";
      const add = (url, kind, facts) => {
        const record = set.add(url, kind, inTemplate ? { ...facts, loading: "on demand (template)" } : facts);
        if (record && inTemplate) summary.templateResources += 1;
        return record;
      };

      switch (tag) {
        case "script": {
          const type = attrs.type ?? "";
          if (type.toLowerCase() === "speculationrules") summary.speculationRules += 1;
          if (!isJavaScriptType(type)) break;
          if (attrs.src !== undefined) {
            add(attrs.src, "script", {
              loading: scriptLoading({ type, async: "async" in attrs, defer: "defer" in attrs }),
            });
          } else {
            summary.inlineScripts += 1;
            summary.inlineScriptBytes += inner.length;
          }
          break;
        }
        case "style":
          summary.inlineStyles += 1;
          summary.inlineStyleBytes += inner.length;
          for (const font of inner.matchAll(FONT_URL)) add(font[1], "font", { loading: "css" });
          break;
        case "template":
          visit(inner, true);
          break;
        case "link": {
          const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
          if (rel.includes("stylesheet")) {
            const media = (attrs.media ?? "all").toLowerCase();
            add(attrs.href, "stylesheet", {
              loading: media === "all" || media === "screen" ? "render-blocking" : "non-blocking",
            });
          }
          for (const hint of ["preload", "modulepreload", "prefetch", "preconnect", "dns-prefetch"]) {
            if (!rel.includes(hint)) continue;
            summary.resourceHints[hint] = (summary.resourceHints[hint] ?? 0) + 1;
            if (hint === "preload" && attrs.as === "font") add(attrs.href, "font", { loading: "preloaded" });
          }
          break;
        }
        case "img":
          add(attrs.src ?? attrs["data-src"], "image", {
            loading: attrs.loading === "lazy" ? "lazy" : "eager",
            fetchPriority: attrs.fetchpriority ?? null,
            hasDimensions: attrs.width !== undefined && attrs.height !== undefined,
            // A <source> inside <picture> is not linked to its <img> here,
            // so only srcset on the <img> itself counts.
            responsive: attrs.srcset !== undefined,
          });
          break;
        case "iframe":
          add(attrs.src ?? attrs["data-src"], "iframe", {
            loading: attrs.loading === "lazy" ? "lazy" : "eager",
            hasTitle: Boolean(attrs.title),
          });
          break;
        case "video":
          if (attrs.src) {
            add(attrs.src, "video", { loading: "autoplay" in attrs ? "autoplay" : `preload=${attrs.preload || "auto"}` });
          }
          break;
        case "source": {
          const normalised = normalizeResourceUrl(attrs.src, pageUrl);
          if (!normalised) break;
          // <source src> of a <video>; <picture> sources use srcset instead.
          if (/^video\//i.test(attrs.type ?? "") || kindFromExtension(normalised.extension) === "video") {
            add(attrs.src, "video", {});
          }
          break;
        }
        case "a": {
          const target = normalizeResourceUrl(attrs.href, pageUrl);
          if (!target || target.host !== pageHost) break;
          if (!links.product && PRODUCT_LINK.test(target.path)) links.product = target.url;
          if (!links.collection && COLLECTION_LINK.test(target.path) && !/\/all$/i.test(target.path)) {
            links.collection = target.url;
          }
          break;
        }
        default:
          // noscript, textarea and svg contents are not loaded as resources.
          break;
      }
    }
  };

  visit(html, false);
  summary.droppedResources = set.dropped;
  return { resources: set.list(), summary, links };
}

function decode(buffer, encoding) {
  switch ((encoding ?? "").toLowerCase()) {
    case "gzip":
      return zlib.gunzipSync(buffer);
    case "br":
      return zlib.brotliDecompressSync(buffer);
    case "deflate":
      return zlib.inflateSync(buffer);
    default:
      return buffer;
  }
}

// One request without following redirects, through the guarded DNS lookup.
// GET by default. `options` adds the storefront password login: a form POST
// body and the cookies Shopify set for this host. Cookies and bodies are
// never logged.
function requestPage(url, signal, options = {}) {
  const client = url.protocol === "https:" ? https : http;
  const headers = {
    "user-agent": USER_AGENT,
    accept: "text/html",
    "accept-encoding": "gzip, br",
  };
  if (options.cookie) headers.cookie = options.cookie;
  if (options.body) {
    headers["content-type"] = "application/x-www-form-urlencoded";
    headers["content-length"] = Buffer.byteLength(options.body);
  }
  return new Promise((resolve, reject) => {
    const request = client.request(
      url,
      {
        method: options.method ?? "GET",
        lookup: createGuardedLookup(),
        agent: false,
        signal,
        headers,
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_HTML_BYTES) {
            response.destroy();
            reject(new AuditError("The page is too large to scan.", { code: ERROR_CODES.INVALID_RESPONSE }));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            resolve({
              status: response.statusCode,
              location: response.headers.location,
              setCookie: response.headers["set-cookie"] ?? [],
              contentType: response.headers["content-type"] ?? "",
              speculationRules: response.headers["speculation-rules"] ?? null,
              body: decode(Buffer.concat(chunks), response.headers["content-encoding"]).toString("utf8"),
            });
          } catch {
            reject(new AuditError("The page could not be read.", { code: ERROR_CODES.INVALID_RESPONSE }));
          }
        });
        response.on("error", reject);
      },
    );
    request.on("error", reject);
    request.end(options.body);
  });
}

/**
 * Cookies kept per host while one scan runs, so the storefront password
 * session is only ever sent back to the host that set it. Held in memory and
 * discarded with the scan; never stored or logged.
 */
export function createCookieJar() {
  const hosts = new Map();
  return {
    store(host, setCookie) {
      for (const header of [].concat(setCookie ?? [])) {
        const [pair, ...attributes] = String(header).split(";");
        const index = pair.indexOf("=");
        if (index <= 0) continue;
        const name = pair.slice(0, index).trim();
        const value = pair.slice(index + 1).trim();
        if (!/^[\w.-]{1,100}$/.test(name)) continue;
        const cookies = hosts.get(host) ?? new Map();
        const expired = attributes.some((attribute) => /^\s*max-age\s*=\s*0\s*$/i.test(attribute));
        if (expired || value === "") cookies.delete(name);
        else cookies.set(name, value.slice(0, 4096));
        hosts.set(host, cookies);
      }
    },
    header(host) {
      const cookies = hosts.get(host);
      if (!cookies || cookies.size === 0) return undefined;
      return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
    },
  };
}

const passwordError = () =>
  new AuditError(
    "This storefront is password-protected, so only its password page can be scanned. Remove the password, or import a browser report from the storefront instead.",
    { code: ERROR_CODES.PASSWORD_PAGE },
  );

/**
 * Fetches one storefront page's HTML, following up to 5 redirects, each
 * checked by parsePublicUrl.
 *
 * @param {string} startUrl
 * @param {{ send?: Function, jar?: ReturnType<typeof createCookieJar> | null }} [options]
 *   `send(url, signal, options)` is replaced in tests. `jar` carries the
 *   storefront password session (see loginToStorefront).
 * @returns {Promise<{ url: string, html: string, speculationRules: string | null }>}
 *   `speculationRules` is the page's Speculation-Rules response header.
 * @throws {AuditError} PASSWORD_PAGE, PAGE_NOT_FOUND, UPSTREAM_SERVER_ERROR,
 *   UPSTREAM_REJECTED (bot protection), INVALID_RESPONSE, TOO_MANY_REDIRECTS,
 *   TIMEOUT, NETWORK_ERROR, INVALID_URL or UNSAFE_URL.
 */
export async function fetchStorefrontPage(startUrl, { send = requestPage, jar = null } = {}) {
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);
  let url = parsePublicUrl(startUrl);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    let response;
    try {
      response = jar
        ? await send(url, signal, { cookie: jar.header(url.hostname) })
        : await send(url, signal);
      jar?.store(url.hostname, response.setCookie);
    } catch (error) {
      if (error instanceof AuditError) throw error;
      if (signal.aborted) {
        throw new AuditError("The storefront took too long to respond.", { code: ERROR_CODES.TIMEOUT, retryable: true });
      }
      throw new AuditError("We could not connect to the storefront.", { code: ERROR_CODES.NETWORK_ERROR, retryable: true });
    }

    const { status, location } = response;
    if (status >= 300 && status < 400 && location) {
      url = parsePublicUrl(new URL(location, url).href);
      if (url.pathname === "/password") throw passwordError();
      continue;
    }
    if (status === 404 || status === 410) {
      throw new AuditError(`The page returned an error (HTTP ${status}).`, { code: ERROR_CODES.PAGE_NOT_FOUND });
    }
    if (status >= 500) {
      throw new AuditError(`The storefront returned an error (HTTP ${status}).`, {
        code: ERROR_CODES.UPSTREAM_SERVER_ERROR,
        retryable: isTransientHttpStatus(status),
      });
    }
    if (status !== 200) {
      throw new AuditError(
        `The storefront refused the scan (HTTP ${status}). It may block automated visits; import a browser report instead.`,
        { code: ERROR_CODES.UPSTREAM_REJECTED, retryable: status === 429 },
      );
    }
    if (!/text\/html/i.test(response.contentType)) {
      throw new AuditError("The storefront did not return a web page.", { code: ERROR_CODES.INVALID_RESPONSE });
    }
    if (url.pathname === "/password" || PASSWORD_FORM.test(response.body)) {
      throw passwordError();
    }
    return {
      url: url.href,
      html: response.body,
      speculationRules: typeof response.speculationRules === "string" ? response.speculationRules : null,
    };
  }

  throw new AuditError("The storefront redirects too many times.", { code: ERROR_CODES.TOO_MANY_REDIRECTS });
}

const PASSWORD_FORM = /<form[^>]+action=["'][^"']*\/password["']/i;

/**
 * Logs in to a password-protected storefront the way a visitor does: posts
 * the password to /password and keeps the session cookie Shopify sets.
 *
 * The store's own host is found first (the myshopify.com address redirects
 * to the primary domain), so the cookie belongs to the host that is then
 * scanned. Every address is checked by parsePublicUrl. The password is sent
 * only in the POST body over HTTPS, never in a URL, and is not logged.
 *
 * @param {string} shopDomain The myshopify.com domain from the session.
 * @param {string} password The decrypted storefront password.
 * @param {{ send?: Function }} [options] Replaced in tests.
 * @returns {Promise<{ jar: ReturnType<typeof createCookieJar>, url: string }>}
 *   The cookie jar for the scan, and the home page reached with it.
 * @throws {AuditError} PASSWORD_PAGE when Shopify does not accept the
 *   password; UPSTREAM_REJECTED when it asks for a human check; TIMEOUT,
 *   NETWORK_ERROR, TOO_MANY_REDIRECTS, UNSAFE_URL and the other
 *   fetchStorefrontPage errors.
 */
export async function loginToStorefront(shopDomain, password, { send = requestPage } = {}) {
  const jar = createCookieJar();
  const signal = AbortSignal.timeout(PAGE_TIMEOUT_MS);

  // Where the password page really lives (primary domain, HTTPS).
  let url = parsePublicUrl(`https://${shopDomain}/password`);
  for (let redirects = 0; ; redirects += 1) {
    if (redirects > MAX_REDIRECTS) {
      throw new AuditError("The storefront redirects too many times.", { code: ERROR_CODES.TOO_MANY_REDIRECTS });
    }
    let response;
    try {
      response = await send(url, signal, { cookie: jar.header(url.hostname) });
    } catch (error) {
      throw toConnectionError(error, signal);
    }
    jar.store(url.hostname, response.setCookie);
    if (response.status >= 300 && response.status < 400 && response.location) {
      const next = parsePublicUrl(new URL(response.location, url).href);
      // A store without a password sends /password back to the home page.
      if (next.pathname !== "/password") {
        return { jar, url: next.href };
      }
      url = next;
      continue;
    }
    break;
  }

  const body = new URLSearchParams({ form_type: "storefront_password", utf8: "\u2713", password }).toString();
  let response;
  try {
    response = await send(url, signal, { method: "POST", body, cookie: jar.header(url.hostname) });
  } catch (error) {
    throw toConnectionError(error, signal);
  }
  jar.store(url.hostname, response.setCookie);

  const target = response.status >= 300 && response.status < 400 && response.location
    ? parsePublicUrl(new URL(response.location, url).href)
    : url;
  if (/^\/challenge/.test(target.pathname)) {
    throw new AuditError(
      "Shopify asked for a human check (captcha) before accepting the password, so the scanner cannot log in. Try again later, or import a browser report instead.",
      { code: ERROR_CODES.UPSTREAM_REJECTED, retryable: true },
    );
  }
  if (response.status === 429) {
    throw new AuditError("Shopify is limiting password attempts. Wait a few minutes and try again.", {
      code: ERROR_CODES.RATE_LIMITED,
      retryable: true,
    });
  }

  // Accepted only if the home page now opens without the password page.
  try {
    const home = await fetchStorefrontPage(new URL("/", target).href, { send, jar });
    return { jar, url: home.url };
  } catch (error) {
    if (error instanceof AuditError && error.code === ERROR_CODES.PASSWORD_PAGE) {
      throw new AuditError("Shopify did not accept the storefront password. Check it in Online Store > Preferences and save it again.", {
        code: ERROR_CODES.PASSWORD_PAGE,
      });
    }
    throw error;
  }
}

function toConnectionError(error, signal) {
  if (error instanceof AuditError) return error;
  if (signal.aborted) {
    return new AuditError("The storefront took too long to respond.", { code: ERROR_CODES.TIMEOUT, retryable: true });
  }
  return new AuditError("We could not connect to the storefront.", { code: ERROR_CODES.NETWORK_ERROR, retryable: true });
}

/**
 * Scans the home page and, if linked from it, one product and one
 * collection page. Resources seen on several pages are merged.
 *
 * @param {string} shopDomain The myshopify.com domain from the session.
 * @param {{ fetchPage?: typeof fetchStorefrontPage, password?: string | null,
 *   login?: typeof loginToStorefront }} [options] `fetchPage` and `login`
 *   are replaced in tests. With `password`, the scanner logs in first and
 *   every page is fetched with that session.
 * @returns {Promise<{ pages: { path: string, pageType: string, resourceCount: number,
 *   nativeRules?: ReturnType<typeof pageEvidence>, errorCode?: string }[],
 *   resources: object[], summary: object, storeHosts: string[] }>}
 *   `nativeRules` is kept for each page that was read; a page that failed
 *   has `errorCode` instead.
 *   Each resource has `pages`: the page types it appeared on.
 * @throws {AuditError} When the home page cannot be scanned. A failing
 *   product or collection page is recorded in `pages` and skipped.
 */
export async function scanStorefront(
  shopDomain,
  { fetchPage = fetchStorefrontPage, password = null, login = loginToStorefront } = {},
) {
  if (password) {
    const { jar } = await login(shopDomain, password);
    const plain = fetchPage;
    fetchPage = (url) => plain(url, { jar });
  }
  const home = await fetchPage(`https://${shopDomain}/`);
  const storeHosts = [...new Set([new URL(home.url).hostname, shopDomain.toLowerCase()])];
  const merged = new Map();
  const pages = [];
  const summary = { inlineScripts: 0, inlineScriptBytes: 0, inlineStyles: 0, inlineStyleBytes: 0, resourceHints: {}, speculationRules: 0, templateResources: 0, droppedResources: 0 };

  const record = (pageType, page) => {
    const parsed = parseHtmlResources(page.html, page.url);
    pages.push({
      path: new URL(page.url).pathname,
      pageType,
      resourceCount: parsed.resources.length,
      nativeRules: pageEvidence(page.speculationRules, parsed.summary.speculationRules),
    });
    for (const [key, value] of Object.entries(parsed.summary)) {
      if (key === "resourceHints") {
        for (const [hint, count] of Object.entries(value)) summary.resourceHints[hint] = Math.max(summary.resourceHints[hint] ?? 0, count);
      } else {
        summary[key] = Math.max(summary[key], value);
      }
    }
    for (const resource of parsed.resources) {
      const existing = merged.get(resource.url);
      if (existing) {
        if (!existing.pages.includes(pageType)) existing.pages.push(pageType);
      } else {
        merged.set(resource.url, { ...resource, pages: [pageType] });
      }
    }
    return parsed;
  };

  const homeParsed = record("home", home);
  for (const [pageType, link] of [["product", homeParsed.links.product], ["collection", homeParsed.links.collection]]) {
    if (!link) continue;
    try {
      record(pageType, await fetchPage(link));
    } catch (error) {
      pages.push({ path: new URL(link).pathname, pageType, resourceCount: 0, errorCode: error.code ?? ERROR_CODES.INTERNAL_ERROR });
    }
  }

  return { pages, resources: [...merged.values()], summary, storeHosts };
}
