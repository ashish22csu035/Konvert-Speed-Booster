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
 * PageSpeed audits cannot use the password: Google's test cannot log in.
 */
import crypto from "node:crypto";
import { AuditError } from "./audit-error.server.js";
import { findOrCreateShop } from "./audit-store.server.js";
import { getCredentialsKey } from "./config.server.js";
import { loginToStorefront } from "./storefront-scan.server.js";

const CIPHER_VERSION = "v1";
export const MAX_PASSWORD_LENGTH = 100;
export const MIN_SECONDS_BETWEEN_TESTS = 10;
export const ACCESS_STATUSES = ["UNTESTED", "OK", "REJECTED", "FAILED"];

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
  row
    ? {
        saved: true,
        status: row.status,
        statusMessage: row.statusMessage,
        checkedAt: row.checkedAt,
        updatedAt: row.updatedAt,
      }
    : { saved: false, status: null, statusMessage: null, checkedAt: null, updatedAt: null };

/**
 * What the Settings page may know about the saved password: never the
 * password or its ciphertext.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<{ available: boolean, saved: boolean, status: string | null,
 *   statusMessage: string | null, checkedAt: Date | null, updatedAt: Date | null }>}
 *   `available` is false when no encryption key is configured.
 */
export async function getStorefrontAccess(db, shopDomain) {
  const row = await db.storefrontAccess.findFirst({
    where: { shop: { domain: shopDomain } },
    select: { status: true, statusMessage: true, checkedAt: true, updatedAt: true },
  });
  return { available: getCredentialsKey() !== null, ...toState(row) };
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

/** Deletes the shop's saved password, if any. */
export async function removeStorefrontPassword(db, shopDomain) {
  const { count } = await db.storefrontAccess.deleteMany({ where: { shop: { domain: shopDomain } } });
  return { removed: count > 0 };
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
  return row ? decryptPassword(row.passwordCipher, shopDomain, key) : null;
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
  if (!row) return { error: "Save a password first." };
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
