/**
 * @file The resource inventory (T-22): creating scans, storing their
 * classified resources, and reading them back for the Resources page.
 *
 * Two sources fill it:
 * - a server scan (storefront-scan.server.js), started from the admin;
 * - a browser report: the JSON from KonvertSpeedBooster.getReport() on the
 *   storefront, pasted by the merchant. It is the only source of sizes and
 *   timings, and works on password-protected stores.
 *
 * Every resource is classified HERE, by the shared storefront/src code, with
 * the shop's own exclusions and settings. Labels inside an imported report
 * are ignored, so a report cannot mark anything as safe.
 *
 * Storage decisions:
 * - MySQL, in ResourceScan + ScannedResource, cascading from Shop (so
 *   shop/redact removes it).
 * - Only the newest KEEP_SCANS scans per shop are kept: enough to compare
 *   recent scans, without unbounded growth.
 * - No HTML and no query strings are stored; only resource addresses, labels
 *   and measurements.
 *
 * Every function takes the shop domain from the verified session.
 */
import { findOrCreateShop } from "./audit-store.server.js";
import { AuditError, ERROR_CODES, classifyError } from "./audit-error.server.js";
import { getShopSettings, FEATURE_FIELDS } from "./shop-settings.server.js";
import { scanStorefront } from "./storefront-scan.server.js";
import { readStorefrontPassword } from "./storefront-access.server.js";
import { classifyResource, RESOURCE_KINDS, RISK_LEVELS } from "../../storefront/src/classify.js";
import { evaluateResource } from "../../storefront/src/rules.js";
import { CATEGORIES } from "../../storefront/src/vendors.js";
import { normalizeResourceUrl } from "../../storefront/src/urls.js";
import { MAX_RESOURCES } from "../../storefront/src/resources.js";
import { REPORT_FORMAT, REPORT_FORMAT_VERSION } from "../../storefront/src/observer.js";
import { summarizeNativePrefetch } from "../prefetch/native-rules.js";

export const KEEP_SCANS = 5;
export const MIN_SECONDS_BETWEEN_SCANS = 30;
export const MAX_REPORT_CHARS = 1_000_000;
export const SORTS = ["risk", "duration", "size", "url"];

const RISK_ORDER = { critical: 0, "safe-candidate": 1, investigate: 2, unknown: 3 };
const clip = (value, length) => String(value ?? "").slice(0, length);

/**
 * Classifies scanner records and turns them into ScannedResource rows.
 *
 * @param {object[]} resources Scanner output.
 * @param {{ storeHosts: string[], exclusions: string[], features: object }} context
 * @returns {object[]} Rows without scanId.
 */
export function toResourceRows(resources, context) {
  return resources.slice(0, MAX_RESOURCES).map((resource) => {
    const classification = classifyResource(resource, context);
    const decision = evaluateResource(resource, classification, context);
    const details = {};
    for (const key of ["pages", "occurrences", "format", "initiator", "fetchPriority", "naturalWidth", "naturalHeight", "displayWidth", "displayHeight", "inViewport", "hasTitle", "hasDimensions", "responsive"]) {
      if (resource[key] !== undefined && resource[key] !== null) details[key] = resource[key];
    }
    return {
      url: clip(resource.url, 2048),
      host: clip(resource.host, 255),
      kind: resource.kind,
      loading: resource.loading ? clip(resource.loading, 32) : null,
      vendor: clip(classification.vendor, 120),
      category: classification.category,
      party: classification.party,
      risk: classification.risk,
      confidence: classification.confidence,
      action: decision.action,
      outcome: decision.outcome,
      recommendation: clip(decision.recommendation, 500),
      reason: clip(`${classification.reason} ${decision.reason}`, 500),
      sizeBytes: resource.sizeBytes ?? null,
      durationMs: resource.durationMs ?? null,
      details,
    };
  });
}

// The shop's exclusions and switched-on features, for classification.
async function classificationContext(db, shopDomain, storeHosts) {
  const settings = await getShopSettings(db, shopDomain);
  const features = {};
  for (const [field, name] of Object.entries(FEATURE_FIELDS)) features[name] = settings[field] === true;
  return {
    storeHosts,
    exclusions: Array.isArray(settings.excludedScripts) ? settings.excludedScripts : [],
    features,
  };
}

async function pruneOldScans(db, shopId) {
  const old = await db.resourceScan.findMany({
    where: { shopId },
    orderBy: { createdAt: "desc" },
    skip: KEEP_SCANS,
    select: { id: true },
  });
  if (old.length > 0) {
    await db.resourceScan.deleteMany({ where: { id: { in: old.map((scan) => scan.id) } } });
  }
}

// `now` is also the scan's createdAt, so the rate limit compares like with like.
async function saveScan(db, shop, scan, rows, now) {
  const created = await db.$transaction(async (tx) => {
    const record = await tx.resourceScan.create({
      data: {
        shopId: shop.id,
        source: scan.source,
        status: scan.status,
        pages: scan.pages ?? [],
        summary: scan.summary ?? undefined,
        resourceCount: rows.length,
        hasTiming: rows.some((row) => row.sizeBytes !== null || row.durationMs !== null),
        runtimeVersion: scan.runtimeVersion ?? null,
        errorCode: scan.errorCode ?? null,
        errorMessage: scan.errorMessage ? clip(scan.errorMessage, 500) : null,
        createdAt: now,
      },
    });
    if (rows.length > 0) {
      await tx.scannedResource.createMany({
        data: rows.map((row) => ({ ...row, scanId: record.id })),
      });
    }
    return record;
  });
  await pruneOldScans(db, shop.id);
  return created;
}

async function refuseIfTooSoon(db, shopId, now) {
  const recent = await db.resourceScan.findFirst({
    where: { shopId, createdAt: { gt: new Date(now.getTime() - MIN_SECONDS_BETWEEN_SCANS * 1000) } },
    select: { id: true },
  });
  if (recent) {
    throw new AuditError(`Please wait ${MIN_SECONDS_BETWEEN_SCANS} seconds between scans.`, {
      code: ERROR_CODES.RATE_LIMITED,
      retryable: true,
    });
  }
}

/**
 * Scans the shop's storefront from the server and stores the result. A
 * failed scan is stored too (status FAILED, with a merchant-safe message),
 * so the page can say what went wrong.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ scan?: typeof scanStorefront, now?: Date,
 *   readPassword?: typeof readStorefrontPassword }} [options] Replaced in tests.
 *   A storefront password saved in Settings is decrypted only here and
 *   handed to the scanner, which logs in with it (never stored or logged).
 * @returns {Promise<object>} The ResourceScan record.
 * @throws {AuditError} RATE_LIMITED when the last scan was under 30 seconds ago.
 */
export async function runServerScan(
  db,
  shopDomain,
  { scan = scanStorefront, now = new Date(), readPassword = readStorefrontPassword } = {},
) {
  const shop = await findOrCreateShop(db, shopDomain);
  await refuseIfTooSoon(db, shop.id, now);

  let result;
  try {
    const password = await readPassword(db, shopDomain);
    result = password ? await scan(shopDomain, { password }) : await scan(shopDomain);
  } catch (error) {
    const known = error instanceof AuditError ? error : classifyError(error);
    return saveScan(db, shop, {
      source: "SERVER",
      status: "FAILED",
      errorCode: known.code,
      errorMessage: error instanceof AuditError ? error.message : "The scan failed unexpectedly. Please try again.",
    }, [], now);
  }

  const context = await classificationContext(db, shopDomain, result.storeHosts);
  const rows = toResourceRows(result.resources, context);
  return saveScan(db, shop, {
    source: "SERVER",
    status: "COMPLETED",
    pages: result.pages,
    summary: result.summary,
  }, rows, now);
}

const isCount = (value) => Number.isInteger(value) && value >= 0 && value <= 2_000_000_000;
const optionalCount = (value) => value === null || value === undefined || isCount(value);
const optionalText = (value, max) => value === null || value === undefined || (typeof value === "string" && value.length <= max);
const HOST = /^[a-z0-9.-]{1,255}$/i;

/**
 * Checks a pasted browser report. Only the scanner's facts are kept; any
 * other field is dropped and every URL is normalised again.
 *
 * @param {unknown} text
 * @returns {{ value: { page: object, summary: object, runtimeVersion: string,
 *   resources: object[] } } | { error: string }} `error` is merchant-facing.
 */
export function validateBrowserReport(text) {
  if (typeof text !== "string" || !text.trim()) return { error: "Paste the report text first." };
  if (text.length > MAX_REPORT_CHARS) return { error: "The report is too large." };
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    return { error: "This is not a Konvert report: it could not be read as JSON." };
  }
  if (report?.format !== REPORT_FORMAT || report.formatVersion !== REPORT_FORMAT_VERSION) {
    return { error: "This is not a Konvert storefront report, or it comes from an incompatible version." };
  }
  const page = report.page;
  if (!page || typeof page.path !== "string" || !page.path.startsWith("/") || page.path.length > 300 || typeof page.host !== "string" || !HOST.test(page.host) || !optionalText(page.pageType, 40)) {
    return { error: "The report's page details are invalid." };
  }
  if (!Array.isArray(report.resources) || report.resources.length > MAX_RESOURCES) {
    return { error: `The report must list at most ${MAX_RESOURCES} resources.` };
  }

  const resources = [];
  for (const item of report.resources) {
    const normalised = normalizeResourceUrl(item?.url, "https://invalid.invalid/");
    if (!normalised || normalised.host === "invalid.invalid" || !RESOURCE_KINDS.includes(item.kind)) {
      return { error: "The report contains an invalid resource." };
    }
    if (!optionalText(item.loading, 32) || !optionalCount(item.sizeBytes) || !optionalCount(item.durationMs) || !optionalText(item.initiator, 32) || !optionalText(item.fetchPriority, 16) || !optionalText(item.format, 8)) {
      return { error: "The report contains an invalid resource." };
    }
    for (const key of ["naturalWidth", "naturalHeight", "displayWidth", "displayHeight", "occurrences"]) {
      if (!optionalCount(item[key])) return { error: "The report contains an invalid resource." };
    }
    for (const key of ["inViewport", "hasDimensions", "responsive"]) {
      if (item[key] !== undefined && item[key] !== null && typeof item[key] !== "boolean") {
        return { error: "The report contains an invalid resource." };
      }
    }
    resources.push({
      url: normalised.url,
      host: normalised.host,
      path: normalised.path,
      kind: item.kind,
      loading: item.loading ?? null,
      sizeBytes: item.sizeBytes ?? null,
      durationMs: item.durationMs ?? null,
      initiator: item.initiator ?? null,
      fetchPriority: item.fetchPriority ?? null,
      format: item.format ?? null,
      naturalWidth: item.naturalWidth ?? null,
      naturalHeight: item.naturalHeight ?? null,
      displayWidth: item.displayWidth ?? null,
      displayHeight: item.displayHeight ?? null,
      inViewport: typeof item.inViewport === "boolean" ? item.inViewport : null,
      hasDimensions: typeof item.hasDimensions === "boolean" ? item.hasDimensions : null,
      responsive: typeof item.responsive === "boolean" ? item.responsive : null,
      occurrences: item.occurrences ?? null,
    });
  }

  const summary = {};
  for (const key of ["inlineScripts", "inlineScriptBytes", "inlineStyles", "inlineStyleBytes", "speculationRules", "timingEntries", "droppedResources"]) {
    if (isCount(report.summary?.[key])) summary[key] = report.summary[key];
  }
  const scanMs = report.summary?.scanMs;
  if (typeof scanMs === "number" && Number.isFinite(scanMs) && scanMs >= 0 && scanMs < 600_000) summary.scanMs = scanMs;

  return {
    value: {
      page: { host: page.host.toLowerCase(), path: page.path, pageType: page.pageType ?? null },
      summary,
      runtimeVersion: typeof report.runtimeVersion === "string" ? report.runtimeVersion.slice(0, 20) : null,
      resources,
    },
  };
}

/**
 * Stores a validated browser report as a scan.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {unknown} text The pasted report.
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{ scan: object } | { error: string }>}
 * @throws {AuditError} RATE_LIMITED.
 */
export async function importBrowserReport(db, shopDomain, text, { now = new Date() } = {}) {
  const validation = validateBrowserReport(text);
  if (validation.error) return { error: validation.error };
  const shop = await findOrCreateShop(db, shopDomain);
  await refuseIfTooSoon(db, shop.id, now);

  const report = validation.value;
  const context = await classificationContext(db, shopDomain, [report.page.host, shopDomain.toLowerCase()]);
  const rows = toResourceRows(report.resources, context);
  const scan = await saveScan(db, shop, {
    source: "BROWSER_REPORT",
    status: "COMPLETED",
    pages: [{ path: report.page.path, pageType: report.page.pageType ?? "page", resourceCount: rows.length }],
    summary: report.summary,
    runtimeVersion: report.runtimeVersion,
  }, rows, now);
  return { scan };
}

/**
 * Native prefetch evidence from the shop's newest server scan: what each
 * scanned page's `Speculation-Rules` header and rules tags showed, when, and
 * whether the scan worked. Never concludes that native rules are absent
 * (see prefetch/native-rules.js). Scoped by shop.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<ReturnType<typeof summarizeNativePrefetch>>}
 */
export async function getNativePrefetchEvidence(db, shopDomain) {
  const scan = await db.resourceScan.findFirst({
    where: { shop: { domain: shopDomain }, source: "SERVER" },
    orderBy: { createdAt: "desc" },
    select: { status: true, createdAt: true, errorCode: true, pages: true },
  });
  return summarizeNativePrefetch(scan);
}

/** The shop's kept scans, newest first (without resources). */
export async function listScans(db, shopDomain) {
  return db.resourceScan.findMany({
    where: { shop: { domain: shopDomain } },
    orderBy: { createdAt: "desc" },
    take: KEEP_SCANS,
  });
}

/**
 * Normalises the Resources page filters from the URL.
 *
 * @param {URLSearchParams} params
 * @returns {{ scanId: string | null, q: string, kind: string, vendor: string,
 *   category: string, risk: string, sort: string, resourceId: string | null }}
 *   Unknown values become "" (no filter) or the default sort.
 */
export function parseInventoryFilters(params) {
  const pick = (name, allowed) => {
    const value = params.get(name) ?? "";
    return allowed.includes(value) ? value : "";
  };
  const id = (name) => {
    const value = params.get(name);
    return value && /^[a-z0-9]{10,40}$/i.test(value) ? value : null;
  };
  return {
    scanId: id("scan"),
    resourceId: id("resource"),
    q: (params.get("q") ?? "").trim().slice(0, 100),
    kind: pick("kind", RESOURCE_KINDS),
    vendor: (params.get("vendor") ?? "").slice(0, 120),
    category: pick("category", Object.keys(CATEGORIES)),
    risk: pick("risk", RISK_LEVELS),
    sort: pick("sort", SORTS) || "risk",
  };
}

/**
 * One scan's resources for the Resources page, filtered and sorted.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session: a scan ID of another
 *   shop finds nothing.
 * @param {ReturnType<typeof parseInventoryFilters>} filters
 * @returns {Promise<{ scan: object | null, resources: object[],
 *   vendors: string[], totals: Record<string, number>, selected: object | null }>}
 */
export async function getInventory(db, shopDomain, filters) {
  const scan = await db.resourceScan.findFirst({
    where: {
      shop: { domain: shopDomain },
      ...(filters.scanId ? { id: filters.scanId } : { status: "COMPLETED" }),
    },
    orderBy: { createdAt: "desc" },
  });
  if (!scan) return { scan: null, resources: [], vendors: [], totals: {}, selected: null };

  const where = {
    scanId: scan.id,
    ...(filters.kind && { kind: filters.kind }),
    ...(filters.vendor && { vendor: filters.vendor }),
    ...(filters.category && { category: filters.category }),
    ...(filters.risk && { risk: filters.risk }),
    ...(filters.q && { OR: [{ url: { contains: filters.q } }, { vendor: { contains: filters.q } }] }),
  };
  const orderBy =
    filters.sort === "duration" ? [{ durationMs: "desc" }, { url: "asc" }]
      : filters.sort === "size" ? [{ sizeBytes: "desc" }, { url: "asc" }]
        : [{ url: "asc" }];

  const [resources, vendorRows, riskRows, selected] = await Promise.all([
    db.scannedResource.findMany({ where, orderBy }),
    db.scannedResource.findMany({ where: { scanId: scan.id }, distinct: ["vendor"], select: { vendor: true }, orderBy: { vendor: "asc" } }),
    db.scannedResource.groupBy({ by: ["risk"], where: { scanId: scan.id }, _count: { _all: true } }),
    filters.resourceId
      ? db.scannedResource.findFirst({ where: { id: filters.resourceId, scanId: scan.id } })
      : null,
  ]);

  if (filters.sort === "risk") {
    resources.sort((a, b) => (RISK_ORDER[a.risk] ?? 9) - (RISK_ORDER[b.risk] ?? 9));
  }

  return {
    scan,
    resources,
    vendors: vendorRows.map((row) => row.vendor),
    totals: Object.fromEntries(riskRows.map((row) => [row.risk, row._count._all])),
    selected,
  };
}

/**
 * For the Dashboard: the newest completed scan and how many of its
 * resources carry a recommendation. Scoped by shop.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<{ scanId: string, createdAt: Date, source: string,
 *   resourceCount: number, recommendations: number } | null>}
 */
export async function latestScanSummary(db, shopDomain) {
  const scan = await db.resourceScan.findFirst({
    where: { shop: { domain: shopDomain }, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, source: true, resourceCount: true },
  });
  if (!scan) return null;
  const recommendations = await db.scannedResource.count({
    where: { scanId: scan.id, outcome: "recommendation" },
  });
  return {
    scanId: scan.id,
    createdAt: scan.createdAt,
    source: scan.source,
    resourceCount: scan.resourceCount,
    recommendations,
  };
}

/**
 * Images of the shop's latest completed scan with their measured facts
 * (displayed size, width/height attributes, srcset), for the Image
 * Optimizer.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<{ url: string, details: object | null }[]>}
 */
export async function listScanImages(db, shopDomain) {
  const scan = await db.resourceScan.findFirst({
    where: { shop: { domain: shopDomain }, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  if (!scan) return [];
  return db.scannedResource.findMany({
    where: { scanId: scan.id, kind: "image" },
    take: 500,
    select: { url: true, details: true },
  });
}

/**
 * For the Fix Center: the newest completed scan and its resources that carry
 * advice ("recommendation") or an automatic fix that is turned off
 * ("available"). Scoped by shop; at most 300 resources.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<{ scan: { id: string, createdAt: Date, source: string } | null,
 *   resources: object[] }>}
 */
export async function listScanFindings(db, shopDomain) {
  const scan = await db.resourceScan.findFirst({
    where: { shop: { domain: shopDomain }, status: "COMPLETED" },
    orderBy: { createdAt: "desc" },
    select: { id: true, createdAt: true, source: true },
  });
  if (!scan) return { scan: null, resources: [] };
  const resources = await db.scannedResource.findMany({
    where: { scanId: scan.id, outcome: { in: ["recommendation", "available"] } },
    orderBy: { url: "asc" },
    take: 300,
    select: {
      url: true,
      vendor: true,
      kind: true,
      outcome: true,
      reason: true,
      recommendation: true,
      sizeBytes: true,
    },
  });
  return { scan, resources };
}
