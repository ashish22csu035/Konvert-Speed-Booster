/**
 * @file The storefront password a merchant saves so the Resources scanner
 * can read a password-protected storefront (the StorefrontAccess table).
 *
 * Security:
 * - Stored only encrypted with AES-256-GCM. The key comes from
 *   STOREFRONT_CREDENTIALS_KEY (config.server.js) and never leaves the
 *   server. The shop's domain is authenticated data, so a ciphertext copied
 *   to another shop's row cannot be decrypted there.
 * - Never returned to the browser: getStorefrontAccess returns status only.
 * - Never sent to the storefront runtime or put in a URL; used only in the
 *   POST body of loginToStorefront (storefront-scan.server.js).
 * - Never logged: errors are reduced to merchant-safe messages.
 * - Every function takes the shop from the verified session.
 * - Deleted on app/uninstalled (shop-lifecycle.server.js) and with the shop
 *   on shop/redact.
 *
 * PageSpeed audits cannot use the password: Google's test cannot log in,
 * and Shopify offers no supported way to turn the password into a link.
 * For those audits the merchant saves a theme preview link instead (copied
 * from the theme's Preview in the Shopify admin; it carries Shopify's `_bt`
 * bypass token). The link gets the same protection as the password: stored
 * only encrypted (bound to the shop and to its purpose), never returned to
 * the browser, logged or saved on an audit. Only run-audit.server.js reads
 * it, to build the URL it sends PageSpeed. The link can expire; Shopify does
 * not document for how long, so it is checked before every audit
 * (checkPreviewLink) and marked EXPIRED when it leads to the password page.
 */
import crypto from "node:crypto";
import { AuditError } from "./audit-error.server.js";
import { findOrCreateShop } from "./audit-store.server.js";
import { getCredentialsKey } from "./config.server.js";
import { createCookieJar, fetchStorefrontPage, loginToStorefront } from "./storefront-scan.server.js";

const CIPHER_VERSION = "v1";
export const MAX_PASSWORD_LENGTH = 100;
export const MIN_SECONDS_BETWEEN_TESTS = 10;
export const ACCESS_STATUSES = ["UNTESTED", "OK", "REJECTED", "FAILED"];
export const PREVIEW_LINK_STATUSES = ["UNTESTED", "OK", "EXPIRED", "FAILED"];
export const MAX_PREVIEW_LINK_LENGTH = 2048;
// Added to the shop's domain as authenticated data, so a password ciphertext
// can never be read as a preview link or the other way round.
const PREVIEW_LINK_PURPOSE = "|preview-link";

/**
 * Encrypts a password for one shop.
 *
 * @param {string} password
 * @param {string} shopDomain Bound to the ciphertext as authenticated data.
 * @param {Buffer} key 32 bytes.
 * @returns {string} "v1:" + base64(iv | tag | ciphertext).
 */
export function encryptPassword(password, shopDomain, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(shopDomain, "utf8"));
  const encrypted = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  return `${CIPHER_VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64")}`;
}

/**
 * Decrypts a stored password.
 *
 * @returns {string | null} Null when the value cannot be decrypted with this
 *   key for this shop (key changed, wrong shop or tampered data).
 */
export function decryptPassword(stored, shopDomain, key) {
  if (typeof stored !== "string" || stored === "") return null;
  try {
    const [version, payload] = String(stored).split(":");
    if (version !== CIPHER_VERSION || !payload) return null;
    const data = Buffer.from(payload, "base64");
    if (data.length < 29) return null;
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
    decipher.setAAD(Buffer.from(shopDomain, "utf8"));
    decipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/**
 * Checks a submitted password without ever echoing it back.
 *
 * @param {unknown} input
 * @returns {{ value: string } | { error: string }}
 */
export function validatePassword(input) {
  if (typeof input !== "string" || input.length === 0) return { error: "Enter your storefront password." };
  if (input.length > MAX_PASSWORD_LENGTH) {
    return { error: `The password must be at most ${MAX_PASSWORD_LENGTH} characters.` };
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) return { error: "The password contains characters that cannot be used." };
  return { value: input };
}

const toState = (row) =>
  row?.hasPassword
    ? {
        saved: true,
        status: row.status,
        statusMessage: row.statusMessage,
        checkedAt: row.checkedAt,
        updatedAt: row.updatedAt,
      }
    : { saved: false, status: null, statusMessage: null, checkedAt: null, updatedAt: null };

const toPreviewState = (row) =>
  row?.hasPreviewLink
    ? {
        saved: true,
        status: row.previewLinkStatus ?? "UNTESTED",
        message: row.previewLinkMessage,
        checkedAt: row.previewLinkCheckedAt,
        savedAt: row.previewLinkSavedAt,
      }
    : { saved: false, status: null, message: null, checkedAt: null, savedAt: null };

/**
 * What the Settings and Audits pages may know about the saved password and
 * preview link: never either value or its ciphertext.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<{ available: boolean, saved: boolean, status: string | null,
 *   statusMessage: string | null, checkedAt: Date | null, updatedAt: Date | null,
 *   previewLink: { saved: boolean, status: string | null, message: string | null,
 *     checkedAt: Date | null, savedAt: Date | null } }>}
 *   `available` is false when no encryption key is configured.
 */
export async function getStorefrontAccess(db, shopDomain) {
  const row = await db.storefrontAccess.findFirst({
    where: { shop: { domain: shopDomain } },
    select: {
      passwordCipher: true,
      status: true,
      statusMessage: true,
      checkedAt: true,
      updatedAt: true,
      previewLinkCipher: true,
      previewLinkStatus: true,
      previewLinkMessage: true,
      previewLinkCheckedAt: true,
      previewLinkSavedAt: true,
    },
  });
  // Only whether a value exists leaves this function, never the ciphertext.
  const flags = row && {
    ...row,
    hasPassword: Boolean(row.passwordCipher),
    hasPreviewLink: Boolean(row.previewLinkCipher),
  };
  return { available: getCredentialsKey() !== null, ...toState(flags), previewLink: toPreviewState(flags) };
}

/**
 * Saves (or replaces) the shop's storefront password, encrypted. The status
 * goes back to UNTESTED until it is tested.
 *
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export async function saveStorefrontPassword(db, shopDomain, input, { key = getCredentialsKey() } = {}) {
  if (!key) return { error: "Saving a password is not available: the app has no encryption key configured." };
  const checked = validatePassword(input);
  if (checked.error) return checked;

  const shop = await findOrCreateShop(db, shopDomain);
  const passwordCipher = encryptPassword(checked.value, shopDomain, key);
  await db.storefrontAccess.upsert({
    where: { shopId: shop.id },
    create: { shopId: shop.id, passwordCipher },
    update: { passwordCipher, status: "UNTESTED", statusMessage: null, checkedAt: null },
  });
  return { ok: true };
}

/**
 * Deletes the shop's saved password, if any. A saved preview link is kept;
 * the row goes only when nothing else is in it.
 */
export async function removeStorefrontPassword(db, shopDomain) {
  const where = { shop: { domain: shopDomain }, passwordCipher: { not: null } };
  // Each query re-checks the other credential, so a preview link saved
  // meanwhile is never deleted with the row.
  const deleted = await db.storefrontAccess.deleteMany({ where: { ...where, previewLinkCipher: null } });
  const cleared = await db.storefrontAccess.updateMany({
    where: { ...where, previewLinkCipher: { not: null } },
    data: { passwordCipher: null, status: "UNTESTED", statusMessage: null, checkedAt: null },
  });
  return { removed: deleted.count + cleared.count > 0 };
}

/**
 * The decrypted password for a scan, or null when none is saved or it can
 * no longer be decrypted. The value must only be passed to the scanner.
 *
 * @returns {Promise<string | null>}
 */
export async function readStorefrontPassword(db, shopDomain, { key = getCredentialsKey() } = {}) {
  if (!key) return null;
  const row = await db.storefrontAccess.findFirst({
    where: { shop: { domain: shopDomain } },
    select: { passwordCipher: true },
  });
  return row?.passwordCipher ? decryptPassword(row.passwordCipher, shopDomain, key) : null;
}

/**
 * Tries the saved password against the storefront and records the outcome.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ key?: Buffer | null, login?: typeof loginToStorefront, now?: Date }} [options]
 *   Replaced in tests.
 * @returns {Promise<{ status: string, message: string } | { error: string }>}
 */
export async function testStorefrontAccess(
  db,
  shopDomain,
  { key = getCredentialsKey(), login = loginToStorefront, now = new Date() } = {},
) {
  if (!key) return { error: "Testing is not available: the app has no encryption key configured." };
  const row = await db.storefrontAccess.findFirst({ where: { shop: { domain: shopDomain } } });
  if (!row?.passwordCipher) return { error: "Save a password first." };
  if (row.checkedAt && now.getTime() - row.checkedAt.getTime() < MIN_SECONDS_BETWEEN_TESTS * 1000) {
    return { error: "The password was just tested. Wait a few seconds and try again." };
  }

  const password = decryptPassword(row.passwordCipher, shopDomain, key);
  let status;
  let message;
  if (password === null) {
    status = "FAILED";
    message = "The saved password can no longer be read (the encryption key changed). Save it again.";
  } else {
    try {
      await login(shopDomain, password);
      status = "OK";
      message = "Shopify accepted the password. The Resources scanner can now read your storefront.";
    } catch (error) {
      const known = error instanceof AuditError;
      status = known && error.code === "PASSWORD_PAGE" ? "REJECTED" : "FAILED";
      message = known ? error.message : "The check failed unexpectedly. Please try again.";
      if (!known) console.error(`Storefront password check failed (${error?.name ?? "Error"}).`);
    }
  }

  await db.storefrontAccess.update({
    where: { id: row.id },
    data: { status, statusMessage: message.slice(0, 300), checkedAt: now },
  });
  return { status, message };
}

/**
 * Checks a pasted theme preview link without ever echoing it back.
 *
 * Accepted: an https link on the store's own myshopify.com or primary
 * domain with a `_bt` parameter (Shopify's password bypass token), as the
 * admin's theme Preview opens. Not accepted: shopifypreview.com share links
 * (whether those pass the password is not documented, and they do not
 * follow the page and theme chosen for an audit), links with credentials or
 * without a token.
 *
 * @param {unknown} input
 * @param {string[]} hosts The store's own hostnames.
 * @returns {{ value: string } | { error: string }} `value` is the link without
 *   its #fragment.
 */
export function validatePreviewLink(input, hosts) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) return { error: "Paste your theme preview link." };
  if (text.length > MAX_PREVIEW_LINK_LENGTH) return { error: "That link is too long to be a Shopify preview link." };
  let url;
  try {
    url = new URL(text);
  } catch {
    return { error: "Paste the full preview link, starting with https://" };
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    return { error: "Paste the full preview link, starting with https://" };
  }
  const allowed = hosts.map((host) => String(host).toLowerCase());
  if (!allowed.includes(url.hostname.toLowerCase())) {
    if (/\.shopifypreview\.com$/i.test(url.hostname)) {
      return {
        error: "Shared preview links (shopifypreview.com) cannot be used. Open the theme's Preview from your Shopify admin and copy that address instead.",
      };
    }
    return { error: `Paste a preview link of your own store (${allowed.join(" or ")}).` };
  }
  // Read raw: URLSearchParams would turn a "+" in the token into a space.
  const tokens = rawQueryPairs(url.search).filter((pair) => pair.name === "_bt");
  if (tokens.length !== 1 || !TOKEN_PATTERN.test(tokens[0].value)) {
    return {
      error: "This link has no usable preview access token (_bt). Copy the address from the theme's Preview in your Shopify admin as soon as it opens.",
    };
  }
  url.hash = "";
  return { value: url.href };
}

// A raw _bt value as it appears in the address: no spaces, quotes or angle
// brackets. Shopify does not document its format, so nothing more is assumed.
const TOKEN_PATTERN = /^[^\s"'<>&#]{8,1500}$/;

/**
 * The query string's parameters exactly as written (not decoded), with
 * their decoded names. Keeps a token byte for byte.
 *
 * @param {string} search A URL's `search` ("?a=1&b=2" or "").
 * @returns {{ name: string, value: string, raw: string }[]}
 */
export function rawQueryPairs(search) {
  return String(search)
    .replace(/^\?/, "")
    .split("&")
    .filter(Boolean)
    .map((raw) => {
      const index = raw.indexOf("=");
      const rawName = index === -1 ? raw : raw.slice(0, index);
      let name;
      try {
        name = decodeURIComponent(rawName.replace(/\+/g, " "));
      } catch {
        name = rawName;
      }
      return { name, value: index === -1 ? "" : raw.slice(index + 1), raw };
    });
}

// Parameters that grant access: taken only from the saved link, never from
// the audited URL.
const ACCESS_PARAMS = new Set(["_bt", "key", "preview_key"]);

/**
 * The token's forms that could appear in a PageSpeed report (raw, decoded
 * and percent-encoded, as in a URL nested in another URL), so they can be
 * removed before anything is saved (redactAccessTokens in
 * audits/storefront-check.js).
 *
 * @param {string} link From readPreviewLink.
 * @returns {string[]}
 */
export function previewLinkSecrets(link) {
  const secrets = new Set();
  for (const pair of rawQueryPairs(new URL(link).search)) {
    if (!ACCESS_PARAMS.has(pair.name) || !pair.value) continue;
    secrets.add(pair.value);
    try {
      const decoded = decodeURIComponent(pair.value);
      secrets.add(decoded);
      secrets.add(encodeURIComponent(decoded));
      secrets.add(encodeURIComponent(encodeURIComponent(decoded)));
    } catch {
      // A malformed escape: the raw form is enough.
    }
  }
  return [...secrets];
}

/**
 * Saves (or replaces) the shop's preview link, encrypted. Its status goes
 * back to UNTESTED until it is tested.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {unknown} input The pasted link.
 * @param {{ hosts: string[], key?: Buffer | null, now?: Date }} options
 *   `hosts`: the store's own hostnames (session domain and primary domain).
 * @returns {Promise<{ ok: true } | { error: string }>}
 */
export async function savePreviewLink(db, shopDomain, input, { hosts, key = getCredentialsKey(), now = new Date() }) {
  if (!key) return { error: "Saving a preview link is not available: the app has no encryption key configured." };
  const checked = validatePreviewLink(input, hosts);
  if (checked.error) return checked;

  const shop = await findOrCreateShop(db, shopDomain);
  const previewLinkCipher = encryptPassword(checked.value, `${shopDomain}${PREVIEW_LINK_PURPOSE}`, key);
  const fields = {
    previewLinkCipher,
    previewLinkStatus: "UNTESTED",
    previewLinkMessage: null,
    previewLinkCheckedAt: null,
    previewLinkSavedAt: now,
  };
  await db.storefrontAccess.upsert({
    where: { shopId: shop.id },
    create: { shopId: shop.id, ...fields },
    update: fields,
  });
  return { ok: true };
}

/** Deletes the shop's preview link, keeping a saved password. */
export async function removePreviewLink(db, shopDomain) {
  const where = { shop: { domain: shopDomain }, previewLinkCipher: { not: null } };
  // As in removeStorefrontPassword: a password saved meanwhile is kept.
  const deleted = await db.storefrontAccess.deleteMany({ where: { ...where, passwordCipher: null } });
  const cleared = await db.storefrontAccess.updateMany({
    where: { ...where, passwordCipher: { not: null } },
    data: {
      previewLinkCipher: null,
      previewLinkStatus: null,
      previewLinkMessage: null,
      previewLinkCheckedAt: null,
      previewLinkSavedAt: null,
    },
  });
  return { removed: deleted.count + cleared.count > 0 };
}

/**
 * The decrypted preview link, for run-audit.server.js only. Never pass it to
 * the browser, a job payload, a log or an audit record.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ shopDomain?: string, shopId?: string }} shop Either one; the
 *   worker only knows the audit's shopId.
 * @param {{ key?: Buffer | null }} [options]
 * @returns {Promise<{ state: "none" } | { state: "unreadable" } | { state: "ok", link: string }>}
 *   "unreadable": no key configured, or the key changed.
 */
export async function readPreviewLink(db, { shopDomain, shopId }, { key = getCredentialsKey() } = {}) {
  const row = await db.storefrontAccess.findFirst({
    where: shopId ? { shopId } : { shop: { domain: shopDomain } },
    select: { previewLinkCipher: true, shop: { select: { domain: true } } },
  });
  if (!row?.previewLinkCipher) return { state: "none" };
  if (!key) return { state: "unreadable" };
  const link = decryptPassword(row.previewLinkCipher, `${row.shop.domain}${PREVIEW_LINK_PURPOSE}`, key);
  return link ? { state: "ok", link } : { state: "unreadable" };
}

/**
 * Records the outcome of a preview link check. Scoped by shop.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ shopDomain?: string, shopId?: string }} shop
 * @param {{ status: string, message: string, now?: Date }} outcome
 */
export async function recordPreviewLinkCheck(db, { shopDomain, shopId }, { status, message, now = new Date() }) {
  await db.storefrontAccess.updateMany({
    where: { ...(shopId ? { shopId } : { shop: { domain: shopDomain } }), previewLinkCipher: { not: null } },
    data: { previewLinkStatus: status, previewLinkMessage: message.slice(0, 300), previewLinkCheckedAt: now },
  });
}

/**
 * The URL PageSpeed is given for one audit of a password-protected store:
 * the audited page (path and its own parameters) on the preview link's
 * host, plus the link's parameters (the bypass token and Shopify's preview
 * flags), copied exactly as written. The theme is the audit's, not the
 * link's: a draft theme's preview_theme_id is already on the audit URL; for
 * the live theme its ID is used when known, otherwise the link's
 * preview_theme_id is dropped so the live theme is shown.
 *
 * Whether Shopify honours the token on other pages and with another theme
 * ID than the link was made for is not documented: checkPreviewLink tests
 * the exact URL (and the theme Shopify rendered) before every audit.
 *
 * Holds the token: keep it in memory, never store or log it.
 *
 * @param {string} link From readPreviewLink.
 * @param {string} auditUrl The audit's requestedUrl (no token).
 * @param {string | null} [liveThemeId] The audit's themeId when it tests the live theme.
 * @returns {string}
 */
export function buildPreviewAuditUrl(link, auditUrl, liveThemeId = null) {
  const preview = new URL(link);
  const target = new URL(auditUrl);
  const linkPairs = rawQueryPairs(preview.search).filter((pair) => pair.name !== "preview_theme_id");
  const fromLink = new Set(linkPairs.map((pair) => pair.name));
  const targetPairs = rawQueryPairs(target.search).filter(
    (pair) => !fromLink.has(pair.name) && !ACCESS_PARAMS.has(pair.name),
  );
  const pairs = [...targetPairs.map((pair) => pair.raw), ...linkPairs.map((pair) => pair.raw)];
  const hasTheme = targetPairs.some((pair) => pair.name === "preview_theme_id");
  if (!hasTheme && liveThemeId && /^\d{1,20}$/.test(String(liveThemeId))) {
    pairs.push(`preview_theme_id=${liveThemeId}`);
  }
  return `${preview.origin}${target.pathname}?${pairs.join("&")}`;
}

/**
 * The theme ID Shopify says it rendered (the `Shopify.theme` object themes
 * print in the page), or null when the page does not show it.
 *
 * @param {string} html
 * @returns {string | null}
 */
export function renderedThemeId(html) {
  const object = /Shopify\.theme\s*=\s*(\{[^;]{0,2000}?\})\s*;/.exec(String(html ?? ""));
  const id = object && /"id"\s*:\s*(\d{1,20})/.exec(object[1]);
  return id ? id[1] : null;
}

/**
 * Whether a preview URL opens the storefront for a visitor without cookies,
 * as PageSpeed's browser will: follows Shopify's redirects keeping the
 * cookies it sets (Shopify removes the preview parameters on the way, which
 * is expected), and refuses the password page (redirect or form). When the
 * URL names a theme (preview_theme_id) and the page says which theme it
 * rendered, the two must match. Every address is checked by parsePublicUrl
 * (storefront-scan.server.js).
 *
 * @param {string} url From buildPreviewAuditUrl.
 * @param {{ fetchPage?: typeof fetchStorefrontPage }} [options] For tests.
 * @returns {Promise<{ finalPath: string, renderedThemeId: string | null }>}
 * @throws {AuditError} PASSWORD_PAGE when the link no longer opens the
 *   storefront (expired or revoked); PAGE_NOT_ANALYSABLE when Shopify
 *   rendered another theme; the fetchStorefrontPage errors otherwise.
 */
export async function checkPreviewLink(url, { fetchPage = fetchStorefrontPage } = {}) {
  let page;
  try {
    page = await fetchPage(url, { jar: createCookieJar() });
  } catch (error) {
    if (error instanceof AuditError && error.code === "PASSWORD_PAGE") {
      throw new AuditError(PREVIEW_LINK_EXPIRED_MESSAGE, { code: "PASSWORD_PAGE" });
    }
    throw error;
  }
  const expected = rawQueryPairs(new URL(url).search).find((pair) => pair.name === "preview_theme_id")?.value ?? null;
  const rendered = renderedThemeId(page.html);
  if (expected && rendered && rendered !== expected) {
    throw new AuditError(
      "Your preview link opened your storefront, but Shopify showed a different theme than the one chosen for this audit, so the results would not describe it. Open that theme's Preview in your Shopify admin and save its link in Settings.",
      { code: "PAGE_NOT_ANALYSABLE" },
    );
  }
  return { finalPath: new URL(page.url).pathname, renderedThemeId: rendered };
}

export const PREVIEW_LINK_EXPIRED_MESSAGE =
  "Your saved preview link no longer opens your storefront (it has probably expired). Open the theme's Preview in your Shopify admin again and save the new link in Settings.";

/**
 * Tries the saved preview link on the home page and records the outcome.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ key?: Buffer | null, check?: typeof checkPreviewLink, now?: Date }} [options]
 * @returns {Promise<{ status: string, message: string } | { error: string }>}
 */
export async function testPreviewLink(db, shopDomain, { key = getCredentialsKey(), check = checkPreviewLink, now = new Date() } = {}) {
  if (!key) return { error: "Testing is not available: the app has no encryption key configured." };
  const row = await db.storefrontAccess.findFirst({
    where: { shop: { domain: shopDomain } },
    select: { previewLinkCipher: true, previewLinkCheckedAt: true },
  });
  if (!row?.previewLinkCipher) return { error: "Save a preview link first." };
  if (row.previewLinkCheckedAt && now.getTime() - row.previewLinkCheckedAt.getTime() < MIN_SECONDS_BETWEEN_TESTS * 1000) {
    return { error: "The preview link was just tested. Wait a few seconds and try again." };
  }

  const saved = await readPreviewLink(db, { shopDomain }, { key });
  let status;
  let message;
  if (saved.state !== "ok") {
    status = "FAILED";
    message = "The saved preview link can no longer be read (the encryption key changed). Save it again.";
  } else {
    try {
      await check(buildPreviewAuditUrl(saved.link, new URL("/", saved.link).href));
      status = "OK";
      message = "The preview link opens your storefront. PageSpeed audits will use it.";
    } catch (error) {
      const known = error instanceof AuditError;
      status = known && error.code === "PASSWORD_PAGE" ? "EXPIRED" : "FAILED";
      message = known ? error.message : "The check failed unexpectedly. Please try again.";
      if (!known) console.error(`Preview link check failed (${error?.name ?? "Error"}).`);
    }
  }
  await recordPreviewLinkCheck(db, { shopDomain }, { status, message, now });
  return { status, message };
}
