/**
 * @file All database access for audits (the Shop and AuditRun tables). Every
 * read takes the shop domain from the verified Shopify session, which is what
 * keeps one store from seeing another's data. `db` is passed in so that tests
 * can use their own database.
 *
 * Used by run-audit.server.js (writes) and by the Audits routes (reads).
 * Depends only on the Prisma client it is given.
 *
 * AuditRun lifecycle: QUEUED or RUNNING (created with `runningLock` = shop
 * ID) → COMPLETED or FAILED (lock cleared). An audit left RUNNING without
 * progress too long is failed by failStaleAudits.
 *
 * T-16: a queued audit makes `runCount` PageSpeed runs. Each finished run is
 * saved (saveRunProgress) before the next starts, so a retried or redelivered
 * job resumes after it instead of repeating it. Partial runs are never shown
 * as a result: they are cleared when the audit completes or fails.
 */
import { Prisma } from "@prisma/client";
import { findPrevious } from "../audits/before-after.js";
import { CHECK_STATUSES, isReliableAudit } from "../audits/storefront-check.js";

// No single PageSpeed run can take this long (it times out after 80 s), so
// an audit "running" with no progress for this long must have been
// interrupted, for example by a server or worker restart that BullMQ could
// not recover. Progress is recorded at the start of each attempt and after
// each finished run (progressAt).
const STALE_AFTER_MS = 5 * 60 * 1000;
// A queued audit waits at most a few minutes between retries; one still
// queued after this long was never picked up (the worker is not running).
const QUEUED_STALE_AFTER_MS = 30 * 60 * 1000;
// Prisma's error code for "no record matched the update's where clause".
const RECORD_NOT_FOUND = "P2025";
/** Statuses that hold the shop's running lock. */
export const ACTIVE_STATUSES = ["QUEUED", "RUNNING"];

/**
 * The database form of isReliableAudit (audits/storefront-check.js): leaves
 * out preview link audits whose storefront was not confirmed. Written out
 * with OR, because `not` alone would also drop older audits whose
 * accessMode is null.
 */
export const RELIABLE_AUDIT_WHERE = Object.freeze({
  OR: [
    { accessMode: null },
    { accessMode: { not: "PREVIEW_LINK" } },
    { storefrontCheck: CHECK_STATUSES.CONFIRMED },
  ],
});
const HISTORY_LIMIT = 25;

/**
 * Returns the Shop row for a domain, creating it on the store's first audit.
 * Safe when two first requests arrive at the same moment.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} domain The myshopify.com domain from the verified session.
 * @returns {Promise<object>} The Shop record.
 */
export async function findOrCreateShop(db, domain) {
  try {
    return await db.shop.upsert({
      where: { domain },
      update: {},
      create: { domain },
    });
  } catch (error) {
    // Two first-time requests can both try to create the row. The one that
    // loses (P2002, unique constraint) reads the row the other one created.
    if (error.code !== "P2002") throw error;
    return db.shop.findUniqueOrThrow({ where: { domain } });
  }
}

/**
 * Fails the shop's audits that can no longer finish and frees the running
 * lock, so the shop can start a new audit:
 * - RUNNING for over 5 minutes since the last attempt started (or since
 *   creation, for audits from before the worker);
 * - QUEUED for over 30 minutes (no worker picked them up).
 *
 * Side effect: writes to the database. It runs before audit reads and before
 * starting an audit. A late worker that finds the audit FAILED skips it.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {Date} [now] Current time; tests pass a fixed value.
 * @returns {Promise<void>}
 */
export async function failStaleAudits(db, shopDomain, now = new Date()) {
  const runningCutoff = new Date(now.getTime() - STALE_AFTER_MS);
  await db.auditRun.updateMany({
    where: {
      shop: { domain: shopDomain },
      status: "RUNNING",
      OR: [
        { progressAt: { lt: runningCutoff } },
        { progressAt: null, startedAt: { lt: runningCutoff } },
        { progressAt: null, startedAt: null, createdAt: { lt: runningCutoff } },
      ],
    },
    data: {
      status: "FAILED",
      runningLock: null,
      runResults: Prisma.DbNull,
      errorMessage: "The audit was interrupted before it finished.",
      completedAt: now,
    },
  });
  await db.auditRun.updateMany({
    where: {
      shop: { domain: shopDomain },
      status: "QUEUED",
      createdAt: { lt: new Date(now.getTime() - QUEUED_STALE_AFTER_MS) },
    },
    data: {
      status: "FAILED",
      runningLock: null,
      runResults: Prisma.DbNull,
      errorMessage: "The audit could not start because the background worker was not available. Try again.",
      completedAt: now,
    },
  });
}

/**
 * Counts every audit attempt (any status) a shop has started since a moment.
 * Used for the hourly limit in run-audit.server.js.
 *
 * Unlike the read functions here, it takes the Shop's database ID, not its
 * domain, because the caller already has the Shop record.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopId Shop.id
 * @param {Date} since
 * @returns {Promise<number>}
 */
export async function countAuditsSince(db, shopId, since) {
  return db.auditRun.count({ where: { shopId, createdAt: { gte: since } } });
}

/**
 * PageSpeed requests the shop's audits created since a moment have sent,
 * plus the runs still to come on its active audits. Used for the hourly
 * PageSpeed request limit in run-audit.server.js. Takes Shop.id like
 * countAuditsSince.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopId
 * @param {Date} since
 * @returns {Promise<number>}
 */
export async function countPsiRequestsSince(db, shopId, since) {
  const [sent, active] = await Promise.all([
    db.auditRun.aggregate({
      where: { shopId, createdAt: { gte: since } },
      _sum: { psiRequests: true },
    }),
    db.auditRun.findMany({
      where: { shopId, status: { in: ACTIVE_STATUSES } },
      select: { runCount: true, completedRuns: true },
    }),
  ]);
  const pending = active.reduce(
    (total, audit) => total + Math.max(0, audit.runCount - audit.completedRuns),
    0,
  );
  return (sent._sum.psiRequests ?? 0) + pending;
}

/**
 * Counts one PageSpeed request for an audit, before it is sent, so failed
 * requests count against the quota too. Not scoped by shop (worker only).
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id
 * @returns {Promise<void>}
 */
export async function recordPsiRequest(db, id) {
  await db.auditRun.update({ where: { id }, data: { psiRequests: { increment: 1 } } });
}

/**
 * Records a new audit before PageSpeed is called, so even an attempt that
 * later fails stays in the history. QUEUED when the worker will run it,
 * RUNNING when it runs in this process (runAudit).
 *
 * `runningLock` is unique, so the database itself refuses a second active
 * audit for the same shop, even if two requests arrive at the same moment.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {{ shopId: string, url: string, device: "MOBILE" | "DESKTOP",
 *   pageType?: string | null,
 *   theme?: { id: string | null, name: string | null, role: string } | null }} audit
 *   pageType and theme are optional (see audit-target.server.js); runCount
 *   is the PageSpeed runs to make (T-16); accessMode is PUBLIC or PREVIEW_LINK (run-audit.server.js).
 * @param {"QUEUED" | "RUNNING"} [status]
 * @returns {Promise<object>} The new AuditRun.
 * @throws Prisma error P2002 when the shop already has a running audit.
 */
export async function createRunningAudit(
  db,
  { shopId, url, device, pageType = null, theme = null, runCount = 1, accessMode = null },
  status = "RUNNING",
) {
  return db.auditRun.create({
    data: {
      shopId,
      accessMode,
      status,
      runCount,
      requestedUrl: url,
      device,
      runningLock: shopId,
      pageType,
      themeId: theme?.id ?? null,
      themeName: theme?.name?.slice(0, 255) ?? null,
      themeRole: theme?.role ?? null,
    },
  });
}

// Runs an update that only applies while the audit is in one of
// `statuses`; returns the updated row, or null when it no longer is (for
// example because failStaleAudits failed it meanwhile).
async function updateIfStatus(db, id, statuses, data) {
  try {
    return await db.auditRun.update({ where: { id, status: { in: statuses } }, data });
  } catch (error) {
    if (error?.code === RECORD_NOT_FOUND) return null;
    throw error;
  }
}

/**
 * Saves a successful result and frees the running lock. Scores go into their
 * own columns (for listing and sorting); the remaining details (metrics,
 * diagnostics, warnings, Lighthouse version, T-13 insights) go into the
 * `report` JSON.
 *
 * Applies only while the audit is RUNNING, so a result that arrives after
 * the audit was failed as stale does not overwrite it.
 *
 * Not scoped by shop: only call it with an ID that this process created or
 * received from its own queue.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id
 * @param {object} report The value returned by parsePageSpeedResponse.
 * @returns {Promise<boolean>} False when the audit was no longer running.
 */
export async function completeAudit(db, id, report) {
  const { scores, finalUrl, ...details } = report;

  const updated = await updateIfStatus(db, id, ["RUNNING"], {
    status: "COMPLETED",
    runningLock: null,
    completedAt: new Date(),
    finalUrl: finalUrl?.slice(0, 2048) ?? null,
    performanceScore: scores.performance,
    accessibilityScore: scores.accessibility,
    bestPracticesScore: scores.bestPractices,
    seoScore: scores.seo,
    report: details,
    // The outcome alone, for lists; the evidence stays in the report.
    storefrontCheck: typeof details.storefrontCheck?.status === "string" ? details.storefrontCheck.status : null,
    runResults: Prisma.DbNull,
  });
  return updated !== null;
}

/**
 * Marks an audit as FAILED with a merchant-safe reason and frees the running
 * lock. Applies only while it is QUEUED or RUNNING. Not scoped by shop, like
 * completeAudit.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id
 * @param {string} errorMessage An AuditError message; cut to the column's
 *   500 characters.
 * @returns {Promise<boolean>} False when the audit had already finished.
 */
export async function failAudit(db, id, errorMessage) {
  const updated = await updateIfStatus(db, id, ACTIVE_STATUSES, {
    status: "FAILED",
    runningLock: null,
    // Partial runs are dropped: a failed audit never shows a median.
    runResults: Prisma.DbNull,
    completedAt: new Date(),
    errorMessage: errorMessage.slice(0, 500),
  });
  return updated !== null;
}

/**
 * The worker takes a QUEUED audit (or a RUNNING one whose job is being
 * retried after a worker crash): RUNNING, attempt counted, start time set.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id from the job.
 * @returns {Promise<object | null>} The audit, or null when it has finished
 *   already (a duplicate or late job), was deleted, or does not exist.
 */
export async function claimAudit(db, id) {
  const now = new Date();
  return updateIfStatus(db, id, ACTIVE_STATUSES, {
    status: "RUNNING",
    startedAt: now,
    progressAt: now,
    attempts: { increment: 1 },
  });
}

/**
 * Saves the runs finished so far (T-16) while the audit is RUNNING, and
 * records progress so the audit is not taken for stale.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id
 * @param {object[]} runs Parsed reports of the finished runs, in order.
 * @returns {Promise<boolean>} False when the audit is no longer RUNNING.
 */
export async function saveRunProgress(db, id, runs) {
  const updated = await updateIfStatus(db, id, ["RUNNING"], {
    runResults: runs,
    completedRuns: runs.length,
    progressAt: new Date(),
  });
  return updated !== null;
}

/**
 * Puts an audit back to QUEUED between retries; it keeps the running lock.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} id AuditRun.id
 * @returns {Promise<boolean>}
 */
export async function requeueAudit(db, id) {
  return (await updateIfStatus(db, id, ["RUNNING"], { status: "QUEUED" })) !== null;
}

/**
 * The progress of one audit, for polling (routes/app.audit-status.$auditId.jsx).
 * Scoped by shop; fails stale audits first so a stuck audit ends.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {string} id AuditRun.id from the URL.
 * @returns {Promise<object | null>} Status fields only, no report JSON; null
 *   for unknown IDs and other shops' audits alike.
 */
export async function findAuditStatus(db, shopDomain, id) {
  await failStaleAudits(db, shopDomain);
  return db.auditRun.findFirst({
    where: { id, shop: { domain: shopDomain } },
    select: {
      id: true,
      status: true,
      attempts: true,
      createdAt: true,
      startedAt: true,
      completedAt: true,
      errorMessage: true,
      performanceScore: true,
      runCount: true,
      completedRuns: true,
    },
  });
}

/**
 * The shop's 25 most recent audits, newest first, without the report JSON.
 * Fails stale audits first (see failStaleAudits), so the list is current.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<object[]>} id, requestedUrl, device, status, attempts,
 *   startedAt, performanceScore, createdAt, completedAt, errorMessage, pageType and
 *   the theme columns of each audit.
 */
export async function listAudits(db, shopDomain) {
  await failStaleAudits(db, shopDomain);

  return db.auditRun.findMany({
    where: { shop: { domain: shopDomain } },
    orderBy: { createdAt: "desc" },
    take: HISTORY_LIMIT,
    // The report JSON is only needed on the report page.
    select: {
      id: true,
      requestedUrl: true,
      device: true,
      status: true,
      attempts: true,
      startedAt: true,
      runCount: true,
      completedRuns: true,
      performanceScore: true,
      createdAt: true,
      completedAt: true,
      errorMessage: true,
      pageType: true,
      themeId: true,
      themeName: true,
      themeRole: true,
      accessMode: true,
      storefrontCheck: true,
    },
  });
}

/**
 * Completed audits that recorded a theme and page, newest first, for the
 * live versus draft comparison. Scores only, no report JSON.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<object[]>} At most 200 rows.
 */
export async function listComparableAudits(db, shopDomain) {
  return db.auditRun.findMany({
    where: {
      shop: { domain: shopDomain },
      status: "COMPLETED",
      themeRole: { not: null },
      pageType: { not: null },
      performanceScore: { not: null },
      ...RELIABLE_AUDIT_WHERE,
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      id: true,
      requestedUrl: true,
      finalUrl: true,
      device: true,
      pageType: true,
      themeId: true,
      themeName: true,
      themeRole: true,
      performanceScore: true,
      accessMode: true,
      storefrontCheck: true,
      createdAt: true,
    },
  });
}

/**
 * The shop's most recent COMPLETED audit with its report JSON, or null.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ reliableOnly?: boolean }} [options] With `reliableOnly`, skips
 *   preview link audits whose storefront was not confirmed (isReliableAudit),
 *   for pages that treat the audit as the store's performance.
 * @returns {Promise<object | null>}
 */
export async function findLatestCompletedAudit(db, shopDomain, { reliableOnly = false } = {}) {
  return db.auditRun.findFirst({
    where: { shop: { domain: shopDomain }, status: "COMPLETED", ...(reliableOnly ? RELIABLE_AUDIT_WHERE : {}) },
    orderBy: { createdAt: "desc" },
    omit: { runResults: true },
  });
}

/**
 * The most recent earlier COMPLETED audit of the same shop that tested the
 * same page path on the same device (see audits/before-after.js), with its
 * report JSON, or null. Unconfirmed preview link audits are never compared:
 * null when `audit` is one, and they are never picked as the earlier one.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ id: string, device: string, requestedUrl: string, createdAt: Date }} audit
 * @returns {Promise<object | null>}
 */
export async function findPreviousComparableAudit(db, shopDomain, audit) {
  if (!isReliableAudit(audit)) return null;
  const candidates = await db.auditRun.findMany({
    where: {
      shop: { domain: shopDomain },
      status: "COMPLETED",
      device: audit.device,
      createdAt: { lt: audit.createdAt },
      id: { not: audit.id },
      ...RELIABLE_AUDIT_WHERE,
    },
    orderBy: { createdAt: "desc" },
    take: 100,
    select: { id: true, device: true, requestedUrl: true, createdAt: true },
  });
  const previous = findPrevious(audit, candidates);
  if (!previous) return null;
  return db.auditRun.findFirst({
    where: { id: previous.id, shop: { domain: shopDomain } },
    omit: { runResults: true },
  });
}

/**
 * One complete audit, including its report JSON, if it belongs to the shop.
 * Fails stale audits first (see failStaleAudits).
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {string} id AuditRun.id, taken from the URL.
 * @returns {Promise<object | null>} Null both for unknown IDs and for another
 *   shop's audit, so a caller cannot find out which IDs exist.
 */
export async function findAudit(db, shopDomain, id) {
  await failStaleAudits(db, shopDomain);

  return db.auditRun.findFirst({
    where: { id, shop: { domain: shopDomain } },
    // In-progress run reports are internal to the worker.
    omit: { runResults: true },
  });
}
