/**
 * @file Chrome UX Report field data (T-14): what real Chrome visitors
 * experienced over the last 28 days, from Google's CrUX API.
 *
 * - Asks for the exact page first; when CrUX has no page-level record, asks
 *   for the store's origin and labels the result as origin-level.
 * - Returns "unavailable" when neither exists. Lab values are never used in
 *   place of field data.
 * - Caches each answer (data or "unavailable") per shop, page and form
 *   factor for 24 hours in CruxSnapshot. Errors are not cached.
 *
 * The API key comes from CRUX_API_KEY, or PAGESPEED_API_KEY when that key's
 * Google Cloud project also has the Chrome UX Report API enabled. It is sent
 * as a header, never in the URL, and never logged.
 */
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { AuditError, ERROR_CODES } from "./audit-error.server.js";
import { categorize, FIELD_METRICS } from "../audits/field.js";

const ENDPOINT = "https://chromeuxreport.googleapis.com/v1/records:queryRecord";
const TIMEOUT_MS = 15_000;
/** How long a cached answer is reused. CrUX itself updates daily. */
export const CRUX_CACHE_MS = 24 * 60 * 60 * 1000;
/** Cached answers older than this are deleted by the daily cleanup job. */
export const CRUX_RETENTION_DAYS = 7;

const FORM_FACTORS = { MOBILE: "PHONE", DESKTOP: "DESKTOP" };

export { FIELD_METRICS, categorize };

const toNumber = (value) => {
  const number = typeof value === "string" ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
};

const toDate = (date) =>
  date && Number.isInteger(date.year) && Number.isInteger(date.month) && Number.isInteger(date.day)
    ? `${date.year}-${String(date.month).padStart(2, "0")}-${String(date.day).padStart(2, "0")}`
    : null;

/**
 * Turns a CrUX API record into the stored shape. Unknown or malformed
 * metrics are left out rather than guessed.
 *
 * @param {object} body The API response body.
 * @param {"url" | "origin"} scope
 * @returns {{ scope: string, key: string | null, formFactor: string | null,
 *   collectionPeriod: { firstDate: string | null, lastDate: string | null },
 *   metrics: Record<string, { p75: number, category: string,
 *     distribution: { good: number, needsImprovement: number, poor: number } | null }> }}
 * @throws {AuditError} INVALID_RESPONSE when there is no usable metric.
 */
export function parseCruxRecord(body, scope) {
  const record = body?.record;
  const metrics = {};
  for (const metric of FIELD_METRICS) {
    const raw = record?.metrics?.[metric.api];
    const p75 = toNumber(raw?.percentiles?.p75);
    if (p75 === null) continue;
    const densities = Array.isArray(raw.histogram) ? raw.histogram.map((bin) => toNumber(bin?.density)) : [];
    const distribution =
      densities.length === 3 && densities.every((density) => density !== null)
        ? { good: densities[0], needsImprovement: densities[1], poor: densities[2] }
        : null;
    metrics[metric.key] = { p75, category: categorize(metric, p75), distribution };
  }
  if (Object.keys(metrics).length === 0) {
    throw new AuditError("The Chrome UX Report returned no usable metrics.", {
      code: ERROR_CODES.INVALID_RESPONSE,
    });
  }
  return {
    scope,
    key: record?.key?.url ?? record?.key?.origin ?? null,
    formFactor: record?.key?.formFactor ?? null,
    collectionPeriod: {
      firstDate: toDate(record?.collectionPeriod?.firstDate),
      lastDate: toDate(record?.collectionPeriod?.lastDate),
    },
    metrics,
  };
}

// One API call. Returns the parsed record, or null when CrUX has no data.
async function queryRecord({ target, formFactor, apiKey, fetchImpl, scope }) {
  let response;
  let body;
  try {
    response = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { "X-Goog-Api-Key": apiKey, "Content-Type": "application/json" },
      // No `metrics` filter: an unrecognised metric name would make Google
      // reject the whole request. parseCruxRecord keeps only the five used.
      body: JSON.stringify({ ...target, formFactor }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await response.json().catch(() => null);
  } catch (error) {
    throw new AuditError("The Chrome UX Report could not be reached. Try again later.", {
      code: error?.name === "TimeoutError" ? ERROR_CODES.TIMEOUT : ERROR_CODES.NETWORK_ERROR,
      retryable: true,
    });
  }
  if (response.status === 404) return null;
  if (response.status === 401 || response.status === 403) {
    throw new AuditError(
      "Google refused the Chrome UX Report request. Enable the Chrome UX Report API for the API key's Google Cloud project, or set CRUX_API_KEY.",
      { code: ERROR_CODES.CONFIGURATION_ERROR },
    );
  }
  if (response.status === 429) {
    throw new AuditError("The Chrome UX Report quota has been reached. Try again later.", {
      code: ERROR_CODES.RATE_LIMITED,
      retryable: true,
    });
  }
  if (!response.ok) {
    throw new AuditError(`The Chrome UX Report is unavailable right now (HTTP ${response.status}).`, {
      code: ERROR_CODES.UPSTREAM_SERVER_ERROR,
      retryable: response.status >= 500,
    });
  }
  return parseCruxRecord(body, scope);
}

/**
 * The page's address as CrUX keys it: no query string or fragment.
 *
 * @param {string} url
 * @returns {{ url: string, origin: string }}
 */
export function cruxTargets(url) {
  const parsed = new URL(url);
  return { url: `${parsed.origin}${parsed.pathname}`, origin: parsed.origin };
}

/**
 * Field data for one page, page-level first, then origin-level.
 *
 * @param {object} options
 * @param {string} options.url A checked public URL.
 * @param {"MOBILE" | "DESKTOP"} options.device
 * @param {string} options.apiKey
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<{ status: "AVAILABLE", data: object } | { status: "UNAVAILABLE", data: null }>}
 * @throws {AuditError} Configuration, quota, network or response errors.
 */
export async function fetchFieldData({ url, device, apiKey, fetchImpl = fetch }) {
  if (!apiKey) {
    throw new AuditError(
      "No API key is configured for the Chrome UX Report. Set CRUX_API_KEY (or enable the API for PAGESPEED_API_KEY).",
      { code: ERROR_CODES.CONFIGURATION_ERROR },
    );
  }
  const formFactor = FORM_FACTORS[device] ?? "PHONE";
  const targets = cruxTargets(url);
  const page = await queryRecord({ target: { url: targets.url }, formFactor, apiKey, fetchImpl, scope: "url" });
  if (page) return { status: "AVAILABLE", data: page };
  const origin = await queryRecord({ target: { origin: targets.origin }, formFactor, apiKey, fetchImpl, scope: "origin" });
  return origin ? { status: "AVAILABLE", data: origin } : { status: "UNAVAILABLE", data: null };
}

const cacheKeyFor = (url, formFactor) =>
  createHash("sha256").update(`${formFactor}|${url}`).digest("hex");

/**
 * fetchFieldData with the 24-hour per-shop cache.
 *
 * @param {object} options fetchFieldData's options plus:
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {string} options.shopId Shop.id of the audit's shop.
 * @param {Date} [options.now]
 * @returns {Promise<{ status: string, data: object | null, fetchedAt: string, cached: boolean }>}
 * @throws {AuditError} As fetchFieldData (nothing is cached then).
 */
export async function getFieldData({ db, shopId, url, device, apiKey, fetchImpl = fetch, now = new Date() }) {
  const formFactor = FORM_FACTORS[device] ?? "PHONE";
  const { url: pageUrl } = cruxTargets(url);
  const cacheKey = cacheKeyFor(pageUrl, formFactor);

  const cached = await db.cruxSnapshot.findUnique({ where: { shopId_cacheKey: { shopId, cacheKey } } });
  if (cached && now.getTime() - cached.fetchedAt.getTime() < CRUX_CACHE_MS) {
    return { status: cached.status, data: cached.data ?? null, fetchedAt: cached.fetchedAt.toISOString(), cached: true };
  }

  const result = await fetchFieldData({ url, device, apiKey, fetchImpl });
  const saved = { status: result.status, data: result.data ?? Prisma.DbNull, fetchedAt: now };
  await db.cruxSnapshot.upsert({
    where: { shopId_cacheKey: { shopId, cacheKey } },
    update: saved,
    create: { shopId, cacheKey, url: pageUrl.slice(0, 2048), formFactor, ...saved },
  });
  return { status: result.status, data: result.data, fetchedAt: now.toISOString(), cached: false };
}

/**
 * Deletes cached answers past their retention period. Saved audit reports
 * keep their own copy of the field data, so history is not affected.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {Date} [now]
 * @returns {Promise<{ crux: number }>} Rows deleted.
 */
export async function cleanupCruxSnapshots(db, now = new Date()) {
  const before = new Date(now.getTime() - CRUX_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const { count } = await db.cruxSnapshot.deleteMany({ where: { fetchedAt: { lt: before } } });
  return { crux: count };
}
