/**
 * @file URL helpers shared by the storefront scanner, the server-side HTML
 * scanner and the classifier.
 *
 * Privacy: recorded URLs never keep their query string or #fragment. Query
 * strings can carry customer data (emails, IDs, tracking tokens), and nothing
 * in the inventory needs them.
 */

/**
 * Resolves and normalises a resource URL.
 *
 * @param {unknown} value The attribute value or resource name.
 * @param {string} base The page URL it is relative to.
 * @returns {{ url: string, host: string, path: string, extension: string } | null}
 *   null for anything that is not an http(s) URL (data:, blob:, javascript:...).
 */
export function normalizeResourceUrl(value, base) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 4096) return null;
  let parsed;
  try {
    parsed = new URL(text, base);
  } catch (error) {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname;
  const match = /\.([a-z0-9]{1,6})$/i.exec(path);
  return {
    url: `${parsed.protocol}//${host}${parsed.port ? `:${parsed.port}` : ""}${path}`.slice(0, 2048),
    host,
    path,
    extension: match ? match[1].toLowerCase() : "",
  };
}

/** Whether `host` is `domain` or one of its subdomains. */
export function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

/**
 * The page's own hosts: the storefront host and the shop's myshopify.com
 * domain (if known). Resources from these are first-party.
 *
 * @param {string} pageUrl
 * @param {string[]} [extraHosts]
 * @returns {string[]}
 */
export function storeHosts(pageUrl, extraHosts) {
  const hosts = [];
  try {
    hosts.push(new URL(pageUrl).hostname.toLowerCase());
  } catch (error) {
    // No page host; only the extra hosts count.
  }
  for (const host of extraHosts || []) {
    if (typeof host === "string" && host) hosts.push(host.toLowerCase());
  }
  return hosts;
}
