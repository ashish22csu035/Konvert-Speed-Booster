/**
 * @file Real-user monitoring on the server (T-29).
 *
 * - recordRumSamples: saves one validated report from a storefront visitor
 *   (received through the App Proxy, routes/proxy.rum.jsx) as RumSample
 *   rows. Only for installed shops that turned the setting on.
 * - createRateLimiter: per-shop reports per minute, counted in Redis, with
 *   an in-process fallback when Redis is unreachable.
 * - aggregateRumDay: exact (nearest-rank) p75 and rating counts per shop,
 *   day, page type, device and metric, saved in RumDaily. Run hourly by the
 *   worker for today and yesterday (UTC days).
 * - cleanupMonitoringData: retention — raw samples 7 days, daily
 *   aggregates 90 days, cached CrUX answers 7 days. Run daily by the worker.
 * - getRumSummary: what the Monitoring page shows.
 *
 * No sample holds a URL, visitor identifier or IP address.
 */
import { FIELD_METRICS } from "../audits/field.js";
import { MIN_RUM_SAMPLES, p75Index, rateRumValue } from "../rum/payload.js";

export const RAW_RETENTION_DAYS = 7;
export const DAILY_RETENTION_DAYS = 90;
export const CRUX_RETENTION_DAYS = 7;
/** Reports accepted per shop per minute; more are refused with 429. */
export const RUM_REPORTS_PER_MINUTE = 600;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUM_NAMES = FIELD_METRICS.map((metric) => metric.rum);

/**
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain Verified by the App Proxy signature.
 * @param {{ page: string, device: string, samples: { metric: string, value: number }[] }} report
 *   From validateRumPayload.
 * @returns {Promise<"saved" | "unknown-shop" | "disabled">}
 */
export async function recordRumSamples(db, shopDomain, report, now = new Date()) {
  const shop = await db.shop.findUnique({
    where: { domain: shopDomain },
    select: { id: true, status: true, settings: { select: { rumEnabled: true, optimizationEnabled: true } } },
  });
  if (!shop || shop.status !== "INSTALLED") return "unknown-shop";
  if (!shop.settings?.rumEnabled || !shop.settings?.optimizationEnabled) return "disabled";
  await db.rumSample.createMany({
    data: report.samples.map((sample) => ({
      shopId: shop.id,
      pageType: report.page,
      device: report.device,
      metric: sample.metric,
      value: sample.value,
      createdAt: now,
    })),
  });
  return "saved";
}

/**
 * A fixed-window limiter: at most `limit` hits per key per minute.
 *
 * @param {{ redis?: { incr: Function, expire: Function } | null, limit?: number,
 *   now?: () => number }} [options] `redis` is an ioredis client (or null to
 *   count in this process only).
 * @returns {{ hit: (key: string) => Promise<boolean> }} hit() resolves true
 *   when the request is allowed.
 */
export function createRateLimiter({ redis = null, limit = RUM_REPORTS_PER_MINUTE, now = Date.now } = {}) {
  const local = new Map();
  const countLocally = (bucket) => {
    if (local.size > 10_000) local.clear();
    const count = (local.get(bucket) ?? 0) + 1;
    local.set(bucket, count);
    return count;
  };
  return {
    async hit(key) {
      const minute = Math.floor(now() / 60_000);
      const bucket = `konvert:rum-rate:${key}:${minute}`;
      let count;
      if (redis) {
        try {
          count = await redis.incr(bucket);
          if (count === 1) await redis.expire(bucket, 120);
        } catch {
          count = countLocally(bucket);
        }
      } else {
        count = countLocally(bucket);
      }
      return count <= limit;
    },
  };
}

const startOfUtcDay = (date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

/**
 * Recomputes RumDaily for one UTC day from the raw samples.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {Date} day Any moment of the day.
 * @returns {Promise<number>} Groups written.
 */
export async function aggregateRumDay(db, day) {
  const from = startOfUtcDay(day);
  const to = new Date(from.getTime() + DAY_MS);
  const groups = await db.rumSample.groupBy({
    by: ["shopId", "pageType", "device", "metric"],
    where: { createdAt: { gte: from, lt: to } },
    _count: { _all: true },
  });
  for (const group of groups) {
    const where = {
      shopId: group.shopId,
      pageType: group.pageType,
      device: group.device,
      metric: group.metric,
      createdAt: { gte: from, lt: to },
    };
    const count = group._count._all;
    const [p75Row] = await db.rumSample.findMany({
      where,
      orderBy: { value: "asc" },
      skip: p75Index(count),
      take: 1,
      select: { value: true },
    });
    const definition = FIELD_METRICS.find((metric) => metric.rum === group.metric);
    const [good, poor] = await Promise.all([
      db.rumSample.count({ where: { ...where, value: { lte: definition.good } } }),
      db.rumSample.count({ where: { ...where, value: { gt: definition.poor } } }),
    ]);
    const values = { count, p75: p75Row.value, good, needsWork: count - good - poor, poor };
    await db.rumDaily.upsert({
      where: {
        shopId_day_pageType_device_metric: {
          shopId: group.shopId,
          day: from,
          pageType: group.pageType,
          device: group.device,
          metric: group.metric,
        },
      },
      update: values,
      create: { shopId: group.shopId, day: from, pageType: group.pageType, device: group.device, metric: group.metric, ...values },
    });
  }
  return groups.length;
}

/**
 * Deletes monitoring data past its retention period.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {Date} [now]
 * @returns {Promise<{ samples: number, daily: number, crux: number }>}
 */
export async function cleanupMonitoringData(db, now = new Date()) {
  const before = (days) => new Date(now.getTime() - days * DAY_MS);
  const [samples, daily, crux] = await Promise.all([
    db.rumSample.deleteMany({ where: { createdAt: { lt: before(RAW_RETENTION_DAYS) } } }),
    db.rumDaily.deleteMany({ where: { day: { lt: startOfUtcDay(before(DAILY_RETENTION_DAYS)) } } }),
    db.cruxSnapshot.deleteMany({ where: { fetchedAt: { lt: before(CRUX_RETENTION_DAYS) } } }),
  ]);
  return { samples: samples.count, daily: daily.count, crux: crux.count };
}

/**
 * The Monitoring page's RUM data for one shop.
 *
 * @param {import("@prisma/client").PrismaClient} db
 * @param {string} shopDomain From the verified session.
 * @param {{ now?: Date, device?: string }} [options]
 * @returns {Promise<{ window: { from: string, to: string, days: number },
 *   metrics: { metric: string, count: number, p75: number | null, rating: string | null,
 *     sufficient: boolean }[],
 *   sampleCount: number, trend: object[] }>}
 *   `metrics`: p75 of every raw sample in the last 7 days for the device.
 *   `trend`: the stored daily aggregates of the last 28 days for the
 *   device, one row per day, page type and metric (daily p75s cannot be
 *   merged into an exact longer-period p75, so they are shown per day).
 */
export async function getRumSummary(db, shopDomain, { now = new Date(), device = "mobile" } = {}) {
  const from = new Date(now.getTime() - RAW_RETENTION_DAYS * DAY_MS);
  const base = { shop: { domain: shopDomain }, device, createdAt: { gte: from, lte: now } };
  const metrics = [];
  let sampleCount = 0;
  for (const name of RUM_NAMES) {
    const where = { ...base, metric: name };
    const count = await db.rumSample.count({ where });
    sampleCount += count;
    if (count === 0) {
      metrics.push({ metric: name, count, p75: null, rating: null, sufficient: false });
      continue;
    }
    const [row] = await db.rumSample.findMany({ where, orderBy: { value: "asc" }, skip: p75Index(count), take: 1, select: { value: true } });
    const sufficient = count >= MIN_RUM_SAMPLES;
    // Too few samples: the p75 is returned (labelled) but not rated.
    metrics.push({ metric: name, count, p75: row.value, rating: sufficient ? rateRumValue(name, row.value) : null, sufficient });
  }
  const trend = await db.rumDaily.findMany({
    where: { shop: { domain: shopDomain }, device, day: { gte: startOfUtcDay(new Date(now.getTime() - 28 * DAY_MS)) } },
    orderBy: [{ day: "asc" }, { metric: "asc" }],
    select: { day: true, pageType: true, metric: true, count: true, p75: true },
  });
  return {
    window: { from: from.toISOString(), to: now.toISOString(), days: RAW_RETENTION_DAYS },
    metrics,
    sampleCount,
    trend,
  };
}
