/* eslint-env node */
// T-30 scheduled audits and regression alerts, and T-29 RUM storage,
// aggregation and retention, against a real MySQL test database.
// PageSpeed is never called: schedules use a fake start(). Skipped unless
// TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findOrCreateShop } from "../app/services/audit-store.server.js";
import { MIN_RUM_SAMPLES } from "../app/rum/payload.js";
import {
  MAX_SCHEDULES_PER_SHOP,
  claimDueSchedules,
  createSchedule,
  deleteSchedule,
  dismissAlert,
  evaluateRegressions,
  listAlerts,
  listSchedules,
  runDueSchedules,
  updateSchedule,
} from "../app/services/schedules.server.js";
import {
  aggregateRumDay,
  cleanupMonitoringData,
  getRumSummary,
  recordRumSamples,
} from "../app/services/rum.server.js";

const DAILY = { frequency: "DAILY", hour: 3, weekday: null, device: "MOBILE", url: "https://s.example/", pageType: "HOME", timezone: "Asia/Kolkata" };
const NOW = new Date("2026-12-22T10:00:00Z");

describe("Scheduled audits", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(async () => {
    await testDb.cleanup();
  });

  // Claims only this test's schedules: other tests' rows in the test
  // database are left as they are.
  const mineOnly = (shop) => async (now) => (await claimDueSchedules(db, now)).filter((item) => item.shopId === shop.id);

  test("create, update, disable and delete are scoped to the shop", async () => {
    const mine = await findOrCreateShop(db, testDb.newShopDomain());
    const theirs = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, mine.domain, DAILY, NOW);
    // 03:00 in Kolkata (UTC+5:30) after 15:30 local is tomorrow 21:30 UTC.
    assert.equal(schedule.nextRunAt.toISOString(), "2026-12-22T21:30:00.000Z");
    assert.match((await createSchedule(db, mine.domain, { ...DAILY, timezone: "Mars/Base" }, NOW)).error, /time zone/);

    assert.equal(await updateSchedule(db, theirs.domain, schedule.id, { enabled: false }, NOW), false);
    assert.equal(await deleteSchedule(db, theirs.domain, schedule.id), false);
    assert.deepEqual(await listSchedules(db, theirs.domain), []);

    assert.equal(await updateSchedule(db, mine.domain, schedule.id, { frequency: "WEEKLY", weekday: 1, hour: 6 }, NOW), true);
    let [saved] = await listSchedules(db, mine.domain);
    // Next Monday 06:00 IST = 00:30 UTC on 2026-12-28.
    assert.equal(saved.nextRunAt.toISOString(), "2026-12-28T00:30:00.000Z");
    assert.equal(await updateSchedule(db, mine.domain, schedule.id, { enabled: false }, NOW), true);
    [saved] = await listSchedules(db, mine.domain);
    assert.equal(saved.enabled, false);
    assert.equal(await deleteSchedule(db, mine.domain, schedule.id), true);
    assert.deepEqual(await listSchedules(db, mine.domain), []);
  });

  test("a shop can have at most the limit of schedules", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    for (let index = 0; index < MAX_SCHEDULES_PER_SHOP; index += 1) {
      assert.ok((await createSchedule(db, shop.domain, DAILY, NOW)).schedule);
    }
    assert.match((await createSchedule(db, shop.domain, DAILY, NOW)).error, /up to 5/);
  });

  test("a due run is claimed once, even by concurrent ticks; missed runs collapse into one", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, shop.domain, DAILY, NOW);
    const claim = mineOnly(shop);
    assert.deepEqual(await claim(NOW), [], "not due yet");

    // The worker was down for three days: one run, then the next is in the future.
    const late = new Date(schedule.nextRunAt.getTime() + 3 * 86400000 + 60000);
    const [first, second] = await Promise.all([claim(late), claim(late)]);
    assert.equal(first.length + second.length, 1);
    const [saved] = await listSchedules(db, shop.domain);
    assert.ok(saved.nextRunAt > late);
    assert.deepEqual(await claim(late), [], "a restarted worker does not run it again");
  });

  test("disabled schedules and uninstalled shops are not run", async () => {
    const off = await findOrCreateShop(db, testDb.newShopDomain());
    const gone = await findOrCreateShop(db, testDb.newShopDomain());
    const a = await createSchedule(db, off.domain, DAILY, NOW);
    await createSchedule(db, gone.domain, DAILY, NOW);
    await updateSchedule(db, off.domain, a.schedule.id, { enabled: false }, NOW);
    await db.shop.update({ where: { id: gone.id }, data: { status: "UNINSTALLED" } });
    const later = new Date(NOW.getTime() + 2 * 86400000);
    const claimed = await claimDueSchedules(db, later);
    assert.equal(claimed.some((item) => [off.id, gone.id].includes(item.shopId)), false);
  });

  test("the tick starts audits with the schedule's own page and records the outcome", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, shop.domain, DAILY, NOW);
    const calls = [];
    // Simulate a tick where only this shop's schedule is due, via a fake
    // start that refuses for other shops (they keep their own outcome).
    const start = async (input) => {
      if (input.shopDomain !== shop.domain) return { error: "other test" };
      calls.push(input);
      return { auditId: "audit-1", status: "QUEUED" };
    };
    const due = new Date(schedule.nextRunAt.getTime() + 1000);
    await runDueSchedules({ db, now: due, start });
    assert.equal(calls.length, 1);
    assert.deepEqual(
      { shopDomain: calls[0].shopDomain, url: calls[0].url, device: calls[0].device, scheduleId: calls[0].scheduleId, pageType: calls[0].target.pageType },
      { shopDomain: shop.domain, url: DAILY.url, device: "mobile", scheduleId: schedule.id, pageType: "HOME" },
    );
    assert.equal("apiKey" in calls[0], false, "no API key in the job input");
    let [saved] = await listSchedules(db, shop.domain);
    assert.equal(saved.lastOutcome, "STARTED");
    assert.equal(saved.lastAuditId, "audit-1");

    // A refusal (for example the hourly PageSpeed limit) is recorded, not retried in a loop.
    const refuse = async (input) => (input.shopDomain === shop.domain ? { error: "This store has used its PageSpeed requests for this hour." } : { error: "other test" });
    await runDueSchedules({ db, now: new Date(saved.nextRunAt.getTime() + 1000), start: refuse });
    [saved] = await listSchedules(db, shop.domain);
    assert.equal(saved.lastOutcome, "SKIPPED");
    assert.match(saved.lastMessage, /PageSpeed requests/);
  });

  async function completed(shopId, { minutesAgo, performance, lcpMs, scheduleId = null, url = "https://s.example/", device = "MOBILE" }) {
    return db.auditRun.create({
      data: {
        shopId,
        requestedUrl: url,
        device,
        status: "COMPLETED",
        scheduleId,
        createdAt: new Date(Date.now() - minutesAgo * 60000),
        performanceScore: performance,
        report: { metrics: { lcpMs, tbtMs: 100, cls: 0.01 } },
      },
    });
  }

  test("regression alerts: need history, compare the same page and device, are saved once and are shop-scoped", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const other = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, shop.domain, DAILY, NOW);

    const unscheduled = await completed(shop.id, { minutesAgo: 1, performance: 10, lcpMs: 9000 });
    assert.equal((await evaluateRegressions(db, unscheduled.id)).status, "NOT_SCHEDULED");
    await db.auditRun.delete({ where: { id: unscheduled.id } });

    const first = await completed(shop.id, { minutesAgo: 50, performance: 80, lcpMs: 2000, scheduleId: schedule.id });
    assert.equal((await evaluateRegressions(db, first.id)).status, "NOT_ENOUGH_HISTORY");
    await completed(shop.id, { minutesAgo: 40, performance: 82, lcpMs: 2100 });
    await completed(shop.id, { minutesAgo: 35, performance: 20, lcpMs: 9000, device: "DESKTOP" });
    await completed(shop.id, { minutesAgo: 30, performance: 20, lcpMs: 9000, url: "https://s.example/cart" });

    const steady = await completed(shop.id, { minutesAgo: 20, performance: 76, lcpMs: 2300, scheduleId: schedule.id });
    assert.deepEqual(await evaluateRegressions(db, steady.id), { status: "OK", alerts: 0, repeated: 0, resolved: 0 });

    const worse = await completed(shop.id, { minutesAgo: 10, performance: 55, lcpMs: 4000, scheduleId: schedule.id });
    assert.deepEqual(await evaluateRegressions(db, worse.id), { status: "REGRESSED", alerts: 2, repeated: 0, resolved: 0 });
    assert.deepEqual(await evaluateRegressions(db, worse.id), { status: "REGRESSED", alerts: 0, repeated: 0, resolved: 0 }, "a repeated follow-up adds nothing");

    const alerts = await listAlerts(db, shop.domain);
    assert.deepEqual(alerts.map((alert) => alert.metric).sort(), ["lcpMs", "performance"]);
    assert.equal(alerts[0].audit.id, worse.id);
    assert.deepEqual(await listAlerts(db, other.domain), []);
    assert.equal(await dismissAlert(db, other.domain, alerts[0].id), false);
    assert.equal(await dismissAlert(db, shop.domain, alerts[0].id), true);
    assert.equal((await listAlerts(db, shop.domain)).length, 1);
    assert.equal((await listAlerts(db, shop.domain, { includeDismissed: true })).length, 2);
  });
  test("a persisting regression alerts once; it is resolved when the metric recovers, and can alert again later", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, shop.domain, DAILY, NOW);
    const run = (minutesAgo, performance) => completed(shop.id, { minutesAgo, performance, lcpMs: 2000, scheduleId: schedule.id });
    await run(100, 80);
    await run(90, 81);
    await run(80, 79);

    const day1 = await run(70, 60);
    assert.deepEqual(await evaluateRegressions(db, day1.id), { status: "REGRESSED", alerts: 1, repeated: 0, resolved: 0 });
    // Day 2: still slow; the baseline (median of 60, 79, 81 = 79) still shows it.
    const day2 = await run(60, 58);
    assert.deepEqual(await evaluateRegressions(db, day2.id), { status: "REGRESSED", alerts: 0, repeated: 1, resolved: 0 });
    let alerts = await listAlerts(db, shop.domain);
    assert.equal(alerts.length, 1, "one alert for one regression");
    assert.equal(alerts[0].auditId, day1.id);
    assert.equal(alerts[0].latestAuditId, day2.id);

    // Recovered: the open alert is resolved and leaves the open list.
    const day3 = await run(50, 80);
    assert.deepEqual(await evaluateRegressions(db, day3.id), { status: "OK", alerts: 0, repeated: 0, resolved: 1 });
    assert.deepEqual(await listAlerts(db, shop.domain), []);
    alerts = await listAlerts(db, shop.domain, { includeDismissed: true });
    assert.ok(alerts[0].resolvedAt);

    // A new regression after recovery is a new alert.
    await run(40, 80);
    const day5 = await run(30, 55);
    assert.equal((await evaluateRegressions(db, day5.id)).alerts, 1);
  });

  test("thresholds can be replaced: a stricter rule list alerts on a smaller change", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { schedule } = await createSchedule(db, shop.domain, DAILY, NOW);
    await completed(shop.id, { minutesAgo: 30, performance: 80, lcpMs: 2000 });
    await completed(shop.id, { minutesAgo: 20, performance: 80, lcpMs: 2000 });
    const current = await completed(shop.id, { minutesAgo: 10, performance: 75, lcpMs: 2000, scheduleId: schedule.id });
    assert.equal((await evaluateRegressions(db, current.id)).status, "OK", "5 points is within the default margin");
    const strict = [{ key: "performance", label: "Performance score", worse: "down", absolute: 3, relative: null, unit: "points", read: (audit) => audit.performanceScore }];
    assert.equal((await evaluateRegressions(db, current.id, { rules: strict })).alerts, 1);
  });
});

describe("Real-user monitoring storage", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(async () => {
    await testDb.cleanup();
  });

  async function shopWith({ rumEnabled = true, optimizationEnabled = true } = {}) {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    await db.shopSettings.create({ data: { shopId: shop.id, excludedScripts: [], rumEnabled, optimizationEnabled } });
    return shop;
  }
  const report = (values, metric = "LCP") => ({ page: "home", device: "mobile", samples: values.map((value) => ({ metric, value })) });

  test("samples are stored only for installed shops with RUM and optimizations on", async () => {
    const on = await shopWith();
    const off = await shopWith({ rumEnabled: false });
    const paused = await shopWith({ optimizationEnabled: false });
    const gone = await shopWith();
    await db.shop.update({ where: { id: gone.id }, data: { status: "UNINSTALLED" } });

    assert.equal(await recordRumSamples(db, on.domain, report([1000])), "saved");
    assert.equal(await recordRumSamples(db, off.domain, report([1000])), "disabled");
    assert.equal(await recordRumSamples(db, paused.domain, report([1000])), "disabled");
    assert.equal(await recordRumSamples(db, gone.domain, report([1000])), "unknown-shop");
    assert.equal(await recordRumSamples(db, "never-installed.myshopify.com", report([1000])), "unknown-shop");
    assert.equal(await db.rumSample.count({ where: { shopId: { in: [off.id, paused.id, gone.id] } } }), 0);
    const [row] = await db.rumSample.findMany({ where: { shopId: on.id } });
    assert.deepEqual(Object.keys(row).sort(), ["createdAt", "device", "id", "metric", "pageType", "shopId", "value"], "no URL, IP or user data is stored");
  });

  test("summary p75 and ratings use the shop's own samples only", async () => {
    const shop = await shopWith();
    const other = await shopWith();
    const now = new Date();
    // 1..8 seconds: nearest-rank p75 of 8 values is the 6th = 6000.
    await recordRumSamples(db, shop.domain, report([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]), now);
    await recordRumSamples(db, shop.domain, report([0.05], "CLS"), now);
    await recordRumSamples(db, other.domain, report([100, 100, 100]), now);
    const summary = await getRumSummary(db, shop.domain, { now: new Date(now.getTime() + 1000) });
    const lcp = summary.metrics.find((item) => item.metric === "LCP");
    // Too few samples to rate: the p75 is reported, the rating is not.
    assert.deepEqual(lcp, { metric: "LCP", count: 8, p75: 6000, rating: null, sufficient: false });
    assert.deepEqual(summary.metrics.find((item) => item.metric === "CLS"), { metric: "CLS", count: 1, p75: 0.05, rating: null, sufficient: false });
    assert.deepEqual(summary.metrics.find((item) => item.metric === "INP"), { metric: "INP", count: 0, p75: null, rating: null, sufficient: false });
    assert.equal(summary.sampleCount, 9);
    assert.equal((await getRumSummary(db, shop.domain, { device: "desktop" })).sampleCount, 0);
  });

  test("with enough samples the p75 is rated: 40 INP values of 10..400 ms give p75 = 300 ms (needs improvement)", async () => {
    const shop = await shopWith();
    const now = new Date();
    const values = Array.from({ length: MIN_RUM_SAMPLES + 10 }, (_, index) => (index + 1) * 10);
    await recordRumSamples(db, shop.domain, report(values, "INP"), now);
    const inp = (await getRumSummary(db, shop.domain, { now: new Date(now.getTime() + 1000) })).metrics.find((item) => item.metric === "INP");
    // Nearest rank: ceil(0.75 × 40) = 30th value = 300.
    assert.deepEqual(inp, { metric: "INP", count: 40, p75: 300, rating: "NEEDS_IMPROVEMENT", sufficient: true });
  });

  test("daily aggregation stores p75 and the good / needs-work / poor split, and is repeatable", async () => {
    const shop = await shopWith();
    const day = new Date("2025-03-10T12:00:00Z");
    await recordRumSamples(db, shop.domain, report([1000, 2000, 3000, 4500]), day);
    await aggregateRumDay(db, day);
    await aggregateRumDay(db, day);
    const rows = await db.rumDaily.findMany({ where: { shopId: shop.id } });
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { day: rows[0].day.toISOString(), count: rows[0].count, p75: rows[0].p75, good: rows[0].good, needsWork: rows[0].needsWork, poor: rows[0].poor },
      { day: "2025-03-10T00:00:00.000Z", count: 4, p75: 3000, good: 2, needsWork: 1, poor: 1 },
    );
  });

  test("retention removes old raw samples, daily rows and CrUX cache entries", async () => {
    const shop = await shopWith();
    const now = new Date();
    const old = new Date(now.getTime() - 8 * 86400000);
    const ancient = new Date(now.getTime() - 120 * 86400000);
    await recordRumSamples(db, shop.domain, report([1000]), old);
    await recordRumSamples(db, shop.domain, report([1200]), now);
    await db.rumDaily.create({ data: { shopId: shop.id, day: new Date(Date.UTC(ancient.getUTCFullYear(), ancient.getUTCMonth(), ancient.getUTCDate())), pageType: "home", device: "mobile", metric: "LCP", count: 1, p75: 1, good: 1, needsWork: 0, poor: 0 } });
    await db.cruxSnapshot.create({ data: { shopId: shop.id, cacheKey: "a".repeat(64), url: "https://s.example/", formFactor: "PHONE", status: "OK", data: {}, fetchedAt: old } });

    const removed = await cleanupMonitoringData(db, now);
    assert.ok(removed.samples >= 1 && removed.daily >= 1 && removed.crux >= 1);
    assert.deepEqual((await db.rumSample.findMany({ where: { shopId: shop.id } })).map((row) => row.value), [1200]);
    assert.equal(await db.rumDaily.count({ where: { shopId: shop.id } }), 0);
    assert.equal(await db.cruxSnapshot.count({ where: { shopId: shop.id } }), 0);
  });
});
