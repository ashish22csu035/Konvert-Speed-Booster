/**
 * @file Scheduled audits and regression alerts (T-30).
 *
 * - Merchants create daily or weekly schedules on the Monitoring page. The
 *   page is resolved to a URL on the store when the schedule is saved (with
 *   the same rules as the Audits page) and always tests the live theme.
 * - The worker's scheduler job (app/jobs/handlers.server.js, every 5
 *   minutes) calls runDueSchedules: due schedules are claimed atomically, so
 *   two ticks or two workers can never start the same run twice, and their
 *   next run is moved forward from now — a run missed while the worker was
 *   down happens once on the next tick, then the schedule continues as
 *   normal. Each run goes through startAudit, so the hourly limits, the
 *   one-active-audit rule and the 3-run median apply.
 * - When a scheduled audit completes, evaluateRegressions compares it with
 *   the previous comparable audits and saves in-app alerts (no email).
 *
 * Every function that takes a shop domain scopes its reads and writes to it.
 */
import { auditPath } from "../audits/before-after.js";
import { computeNextRun, FREQUENCIES, isValidTimeZone } from "../schedules/schedule-time.js";
import { detectRegressions, MAX_BASELINES } from "../schedules/regression.js";
import { findOrCreateShop } from "./audit-store.server.js";
import { startAudit } from "./run-audit.server.js";

export const MAX_SCHEDULES_PER_SHOP = 5;
const CLAIM_BATCH = 20;
const DEVICES = ["MOBILE", "DESKTOP"];

/**
 * Checks the schedule fields of a submitted form. The page itself is
 * resolved separately (resolveAuditTarget).
 *
 * @param {Record<string, unknown>} input
 * @returns {{ value: { frequency: string, hour: number, weekday: number | null,
 *   device: string } } | { errors: Record<string, string> }}
 */
export function validateScheduleInput(input) {
  const errors = {};
  const frequency = String(input?.frequency ?? "");
  if (!FREQUENCIES.includes(frequency)) errors.frequency = "Choose daily or weekly.";
  const hour = Number(input?.hour);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) errors.hour = "Choose an hour.";
  let weekday = null;
  if (frequency === "WEEKLY") {
    weekday = Number(input?.weekday);
    if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) errors.weekday = "Choose a day.";
  }
  const device = String(input?.device ?? "").toUpperCase();
  if (!DEVICES.includes(device)) errors.device = "Choose Mobile or Desktop.";
  return Object.keys(errors).length > 0 ? { errors } : { value: { frequency, hour, weekday, device } };
}

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @returns {Promise<object[]>} The shop's schedules, oldest first.
 */
export async function listSchedules(db, shopDomain) {
  return db.auditSchedule.findMany({
    where: { shop: { domain: shopDomain } },
    orderBy: { createdAt: "asc" },
  });
}

/**
 * Creates a schedule.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {{ frequency: string, hour: number, weekday: number | null, device: string,
 *   url: string, pageType: string, timezone: string }} value
 * @param {Date} [now]
 * @returns {Promise<{ schedule: object } | { error: string }>}
 */
export async function createSchedule(db, shopDomain, value, now = new Date()) {
  if (!isValidTimeZone(value.timezone)) return { error: "Your store's time zone could not be read. Try again." };
  const shop = await findOrCreateShop(db, shopDomain);
  const count = await db.auditSchedule.count({ where: { shopId: shop.id } });
  if (count >= MAX_SCHEDULES_PER_SHOP) {
    return { error: `You can have up to ${MAX_SCHEDULES_PER_SHOP} scheduled audits. Delete one first.` };
  }
  const schedule = await db.auditSchedule.create({
    data: {
      shopId: shop.id,
      url: value.url.slice(0, 2048),
      pageType: value.pageType,
      device: value.device,
      frequency: value.frequency,
      hour: value.hour,
      weekday: value.frequency === "WEEKLY" ? value.weekday : null,
      timezone: value.timezone,
      nextRunAt: computeNextRun(value, now),
    },
  });
  return { schedule };
}

/**
 * Changes a schedule's timing, device or on/off state. Scoped by shop.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {string} id
 * @param {{ frequency?: string, hour?: number, weekday?: number | null,
 *   device?: string, enabled?: boolean }} changes
 * @param {Date} [now]
 * @returns {Promise<boolean>} False when the schedule is not the shop's.
 */
export async function updateSchedule(db, shopDomain, id, changes, now = new Date()) {
  const current = await db.auditSchedule.findFirst({ where: { id, shop: { domain: shopDomain } } });
  if (!current) return false;
  const next = { ...current, ...changes };
  if (next.frequency !== "WEEKLY") next.weekday = null;
  const result = await db.auditSchedule.updateMany({
    where: { id, shop: { domain: shopDomain } },
    data: {
      frequency: next.frequency,
      hour: next.hour,
      weekday: next.weekday,
      device: next.device,
      enabled: next.enabled,
      // Re-enabling or retiming starts from now: nothing is run "late".
      nextRunAt: computeNextRun(next, now),
    },
  });
  return result.count === 1;
}

/**
 * Deletes (cancels) a schedule. Its past audits stay in the history.
 *
 * @returns {Promise<boolean>} False when the schedule is not the shop's.
 */
export async function deleteSchedule(db, shopDomain, id) {
  const result = await db.auditSchedule.deleteMany({ where: { id, shop: { domain: shopDomain } } });
  return result.count === 1;
}

/**
 * Claims due schedules: each is moved to its next run time with a
 * conditional update on the value read, so only one caller can claim a
 * given run.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {Date} now
 * @returns {Promise<object[]>} Claimed schedules with their shop.
 */
export async function claimDueSchedules(db, now) {
  const due = await db.auditSchedule.findMany({
    where: { enabled: true, nextRunAt: { lte: now }, shop: { status: "INSTALLED" } },
    orderBy: { nextRunAt: "asc" },
    take: CLAIM_BATCH,
    include: { shop: { select: { domain: true } } },
  });
  const claimed = [];
  for (const schedule of due) {
    let nextRunAt;
    try {
      nextRunAt = computeNextRun(schedule, now);
    } catch {
      // A zone that Intl no longer knows: disable rather than loop.
      await db.auditSchedule.updateMany({
        where: { id: schedule.id, nextRunAt: schedule.nextRunAt },
        data: { enabled: false, lastOutcome: "FAILED", lastMessage: "The schedule's time zone is not valid. Edit the schedule." },
      });
      continue;
    }
    const result = await db.auditSchedule.updateMany({
      where: { id: schedule.id, enabled: true, nextRunAt: schedule.nextRunAt },
      data: { nextRunAt, lastRunAt: now },
    });
    if (result.count === 1) claimed.push(schedule);
  }
  return claimed;
}

/**
 * The scheduler tick: claims due schedules and starts their audits.
 *
 * @param {object} options
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {Date} [options.now]
 * @param {typeof startAudit} [options.start] Tests pass their own.
 * @returns {Promise<{ started: number, skipped: number, failed: number }>}
 */
export async function runDueSchedules({ db, now = new Date(), start = startAudit }) {
  const summary = { started: 0, skipped: 0, failed: 0 };
  for (const schedule of await claimDueSchedules(db, now)) {
    let outcome;
    try {
      const result = await start({
        db,
        shopDomain: schedule.shop.domain,
        url: schedule.url,
        device: schedule.device.toLowerCase(),
        target: { pageType: schedule.pageType, theme: { id: null, name: null, role: "MAIN" }, keepRequestedUrl: false },
        scheduleId: schedule.id,
      });
      if (result.error) outcome = { lastOutcome: "SKIPPED", lastMessage: result.error.slice(0, 300) };
      else if (result.status === "FAILED") {
        outcome = { lastOutcome: "FAILED", lastMessage: (result.errorMessage ?? "").slice(0, 300), lastAuditId: result.auditId };
      } else outcome = { lastOutcome: "STARTED", lastMessage: null, lastAuditId: result.auditId };
    } catch (error) {
      console.error(`Schedule ${schedule.id} could not start: type=${error?.name ?? "Error"}`);
      outcome = { lastOutcome: "FAILED", lastMessage: "The scheduled audit could not be started." };
    }
    summary[{ STARTED: "started", SKIPPED: "skipped", FAILED: "failed" }[outcome.lastOutcome]] += 1;
    await db.auditSchedule.updateMany({ where: { id: schedule.id }, data: outcome });
  }
  return summary;
}

/**
 * After a scheduled audit completes: compares it with the previous
 * comparable completed audits of the same shop and saves an alert per
 * regressed metric.
 *
 * A regression that persists is reported once: while the schedule has an
 * open alert (not dismissed, not resolved) for a metric, a later audit that
 * still shows it only moves the alert's latestAuditId forward. When a later
 * audit compares the metric and finds no regression, the open alert is
 * marked resolved, so a new regression after that alerts again. The 3-audit
 * baseline would otherwise still contain pre-regression audits for the next
 * two runs and raise the same alert each time.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} auditId
 * @param {{ rules?: object[], now?: Date }} [options]
 * @returns {Promise<{ status: string, alerts: number, repeated: number, resolved: number }>}
 */
export async function evaluateRegressions(db, auditId, { rules, now = new Date() } = {}) {
  const audit = await db.auditRun.findUnique({ where: { id: auditId }, omit: { runResults: true } });
  if (!audit || audit.status !== "COMPLETED" || !audit.scheduleId) return { status: "NOT_SCHEDULED", alerts: 0, repeated: 0, resolved: 0 };

  const candidates = await db.auditRun.findMany({
    where: {
      shopId: audit.shopId,
      status: "COMPLETED",
      device: audit.device,
      createdAt: { lt: audit.createdAt },
      id: { not: audit.id },
    },
    orderBy: { createdAt: "desc" },
    take: 50,
    omit: { runResults: true },
  });
  const path = auditPath(audit);
  const baselines = candidates.filter((candidate) => auditPath(candidate) === path).slice(0, MAX_BASELINES);
  const result = detectRegressions(audit, baselines, rules);

  // Open alerts of this schedule, by metric (the shop is implied by it).
  const open = await db.auditAlert.findMany({
    where: { shopId: audit.shopId, dismissedAt: null, resolvedAt: null, audit: { scheduleId: audit.scheduleId }, auditId: { not: audit.id } },
    select: { id: true, metric: true },
  });
  const openByMetric = new Map(open.map((alert) => [alert.metric, alert.id]));
  const regressed = new Set(result.regressions.map((regression) => regression.metric));

  let resolved = 0;
  for (const metric of result.checked) {
    if (regressed.has(metric) || !openByMetric.has(metric)) continue;
    const update = await db.auditAlert.updateMany({ where: { id: openByMetric.get(metric), resolvedAt: null }, data: { resolvedAt: now } });
    resolved += update.count;
  }

  let alerts = 0;
  let repeated = 0;
  for (const regression of result.regressions) {
    if (openByMetric.has(regression.metric)) {
      await db.auditAlert.updateMany({ where: { id: openByMetric.get(regression.metric) }, data: { latestAuditId: audit.id } });
      repeated += 1;
      continue;
    }
    try {
      await db.auditAlert.create({
        data: {
          shopId: audit.shopId,
          auditId: audit.id,
          metric: regression.metric,
          message: regression.message.slice(0, 500),
          details: regression.details,
        },
      });
      alerts += 1;
    } catch (error) {
      // Already recorded for this audit and metric (a repeated follow-up).
      if (error?.code !== "P2002") throw error;
    }
  }
  return { status: result.status, alerts, repeated, resolved };
}

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain
 * @param {{ includeDismissed?: boolean, take?: number }} [options]
 * @returns {Promise<object[]>} Newest first, with the audit's page and device.
 */
export async function listAlerts(db, shopDomain, { includeDismissed = false, take = 20 } = {}) {
  return db.auditAlert.findMany({
    // Default: open alerts only (not dismissed and not resolved).
    where: { shop: { domain: shopDomain }, ...(includeDismissed ? {} : { dismissedAt: null, resolvedAt: null }) },
    orderBy: { createdAt: "desc" },
    take,
    include: { audit: { select: { id: true, requestedUrl: true, device: true, pageType: true, createdAt: true } } },
  });
}

/** Dismisses one of the shop's alerts. @returns {Promise<boolean>} */
export async function dismissAlert(db, shopDomain, id, now = new Date()) {
  const result = await db.auditAlert.updateMany({
    where: { id, shop: { domain: shopDomain }, dismissedAt: null },
    data: { dismissedAt: now },
  });
  return result.count === 1;
}
