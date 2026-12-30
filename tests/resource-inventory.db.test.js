/* eslint-env node */
// Resource inventory persistence against the MySQL test database (see
// tests/helpers/test-db.js): saving scans, failures, rate limiting,
// retention, store isolation, filtering and sorting, report import, and
// deletion with the shop. The storefront is replaced by a fake scan.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  getInventory,
  getNativePrefetchEvidence,
  importBrowserReport,
  KEEP_SCANS,
  listScans,
  parseInventoryFilters,
  runServerScan,
} from "../app/services/resource-inventory.server.js";
import { saveShopSettings } from "../app/services/shop-settings.server.js";
import { redactShop } from "../app/services/shop-lifecycle.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";

const resource = (url, kind, extra = {}) => {
  const parsed = new URL(url);
  return { url, host: parsed.hostname, path: parsed.pathname, kind, loading: null, sizeBytes: null, durationMs: null, ...extra };
};

const fakeScan = (domain) => async () => ({
  pages: [{ path: "/", pageType: "home", resourceCount: 4 }],
  summary: { inlineScripts: 2 },
  storeHosts: [domain],
  resources: [
    resource(`https://${domain}/cdn/shop/t/1/assets/global.js`, "script", { loading: "defer", pages: ["home"] }),
    resource("https://www.googletagmanager.com/gtag/js", "script", { loading: "blocking", pages: ["home"] }),
    resource("https://www.youtube.com/embed/abc", "iframe", { loading: "eager", pages: ["home"] }),
    resource("https://widgets.unknown.example/w.js", "script", { loading: "async", pages: ["home"] }),
  ],
});

// Each call is 31 seconds after the previous, past the rate limit.
let clock = Date.parse("2026-12-17T10:00:00Z");
const later = () => new Date((clock += 31_000));

describe("resource inventory in the database", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(() => testDb.cleanup());

  test("a server scan stores classified resources", async () => {
    const domain = testDb.newShopDomain();
    const scan = await runServerScan(db, domain, { scan: fakeScan(domain), now: later() });
    assert.equal(scan.status, "COMPLETED");
    assert.equal(scan.source, "SERVER");
    assert.equal(scan.resourceCount, 4);
    assert.equal(scan.hasTiming, false);

    const { resources, totals } = await getInventory(db, domain, parseInventoryFilters(new URLSearchParams()));
    const byUrl = Object.fromEntries(resources.map((row) => [row.url, row]));
    assert.equal(byUrl[`https://${domain}/cdn/shop/t/1/assets/global.js`].risk, "critical");
    assert.equal(byUrl["https://www.googletagmanager.com/gtag/js"].action, "defer");
    assert.equal(byUrl["https://www.googletagmanager.com/gtag/js"].outcome, "recommendation");
    assert.equal(byUrl["https://www.youtube.com/embed/abc"].outcome, "available", "lazy embeds are off by default");
    assert.equal(byUrl["https://widgets.unknown.example/w.js"].risk, "unknown");
    assert.deepEqual(byUrl[`https://${domain}/cdn/shop/t/1/assets/global.js`].details.pages, ["home"]);
    assert.deepEqual(totals, { critical: 1, investigate: 1, "safe-candidate": 1, unknown: 1 });
    assert.equal(resources[0].risk, "critical", "sorted by risk by default");
  });

  test("classification uses the shop's own settings", async () => {
    const domain = testDb.newShopDomain();
    await saveShopSettings(db, domain, { optimizationEnabled: true, excludedScripts: ["googletagmanager.com"], lazyEmbedsEnabled: true, prefetchEnabled: false });
    await runServerScan(db, domain, { scan: fakeScan(domain), now: later() });
    const { resources } = await getInventory(db, domain, parseInventoryFilters(new URLSearchParams()));
    const byUrl = Object.fromEntries(resources.map((row) => [row.url, row]));
    assert.equal(byUrl["https://www.googletagmanager.com/gtag/js"].outcome, "excluded");
    assert.equal(byUrl["https://www.youtube.com/embed/abc"].outcome, "eligible");
  });

  test("a failed scan is stored with a safe message and no resources", async () => {
    const domain = testDb.newShopDomain();
    const scan = await runServerScan(db, domain, {
      scan: async () => {
        throw new AuditError("This storefront is password-protected.", { code: ERROR_CODES.PASSWORD_PAGE });
      },
      now: later(),
    });
    assert.equal(scan.status, "FAILED");
    assert.equal(scan.errorCode, ERROR_CODES.PASSWORD_PAGE);
    assert.equal(scan.resourceCount, 0);

    const unexpected = await runServerScan(db, domain, {
      scan: async () => {
        throw new Error("ECONNRESET at 10.0.0.1 with token abc");
      },
      now: later(),
    });
    assert.equal(unexpected.errorCode, ERROR_CODES.INTERNAL_ERROR);
    assert.ok(!unexpected.errorMessage.includes("10.0.0.1") && !unexpected.errorMessage.includes("token"), "internal details are not stored");

    // The inventory still shows nothing rather than a failed scan.
    const inventory = await getInventory(db, domain, parseInventoryFilters(new URLSearchParams()));
    assert.equal(inventory.scan, null);
  });

  test("scans closer than 30 seconds apart are refused", async () => {
    const domain = testDb.newShopDomain();
    const now = later();
    await runServerScan(db, domain, { scan: fakeScan(domain), now });
    await assert.rejects(
      runServerScan(db, domain, { scan: fakeScan(domain), now: new Date(now.getTime() + 5_000) }),
      { code: ERROR_CODES.RATE_LIMITED },
    );
  });

  test(`only the newest ${KEEP_SCANS} scans are kept`, async () => {
    const domain = testDb.newShopDomain();
    for (let i = 0; i < KEEP_SCANS + 2; i += 1) {
      await runServerScan(db, domain, { scan: fakeScan(domain), now: later() });
    }
    const scans = await listScans(db, domain);
    assert.equal(scans.length, KEEP_SCANS);
    const stored = await db.resourceScan.count({ where: { shop: { domain } } });
    assert.equal(stored, KEEP_SCANS);
    const orphans = await db.scannedResource.count({ where: { scan: { shop: { domain } } } });
    assert.equal(orphans, KEEP_SCANS * 4, "resources of deleted scans are gone");
  });

  test("one shop can never read another shop's scan", async () => {
    const mine = testDb.newShopDomain();
    const theirs = testDb.newShopDomain();
    await runServerScan(db, mine, { scan: fakeScan(mine), now: later() });
    const theirScan = await runServerScan(db, theirs, { scan: fakeScan(theirs), now: later() });
    const theirResource = await db.scannedResource.findFirst({ where: { scanId: theirScan.id } });

    const filters = parseInventoryFilters(new URLSearchParams(`scan=${theirScan.id}&resource=${theirResource.id}`));
    const result = await getInventory(db, mine, filters);
    assert.equal(result.scan, null);
    assert.equal(result.selected, null);
    assert.ok((await listScans(db, mine)).every((scan) => scan.id !== theirScan.id));
  });

  test("filters, search and sorting work, with unmeasured values last", async () => {
    const domain = testDb.newShopDomain();
    const text = JSON.stringify({
      format: "konvert-storefront-report",
      formatVersion: 1,
      runtimeVersion: "0.2.0",
      page: { host: domain, path: "/", pageType: "home" },
      summary: {},
      resources: [
        { url: "https://www.googletagmanager.com/gtag/js", kind: "script", loading: "async", sizeBytes: null, durationMs: 300 },
        { url: `https://${domain}/cdn/shop/t/1/assets/global.js`, kind: "script", loading: "defer", sizeBytes: 9000, durationMs: 40 },
        { url: `https://${domain}/cdn/shop/files/a.jpg`, kind: "image", loading: "lazy", sizeBytes: 50000, durationMs: null, inViewport: true },
      ],
    });
    const { scan } = await importBrowserReport(db, domain, text, { now: later() });
    assert.equal(scan.source, "BROWSER_REPORT");
    assert.equal(scan.hasTiming, true);

    const run = (query) => getInventory(db, domain, parseInventoryFilters(new URLSearchParams(query)));
    assert.deepEqual((await run("sort=duration")).resources.map((row) => row.durationMs), [300, 40, null]);
    assert.deepEqual((await run("sort=size")).resources.map((row) => row.sizeBytes), [50000, 9000, null]);
    assert.equal((await run("kind=image")).resources.length, 1);
    assert.equal((await run("category=analytics")).resources.length, 1);
    assert.equal((await run("risk=critical")).resources.length, 1);
    assert.equal((await run("q=GTAG")).resources.length, 1, "search ignores case");
    assert.equal((await run("vendor=Theme")).resources.length, 1);
    const image = (await run("kind=image")).resources[0];
    assert.equal(image.details.inViewport, true);
    assert.equal(image.outcome, "recommendation", "lazy image in the first screen is flagged");
    const vendors = (await run("")).vendors;
    assert.ok(vendors.includes("Google Analytics / Tag Manager") && vendors.includes("Theme"));
  });

  test("an invalid report is refused without storing anything", async () => {
    const domain = testDb.newShopDomain();
    const result = await importBrowserReport(db, domain, "{not json", { now: later() });
    assert.ok(result.error);
    assert.equal(await db.resourceScan.count({ where: { shop: { domain } } }), 0);
  });

  test("native prefetch evidence comes from the shop's own newest server scan", async () => {
    const shopA = testDb.newShopDomain();
    const shopB = testDb.newShopDomain();
    assert.equal((await getNativePrefetchEvidence(db, shopA)).state, "not-checked");

    const header = '"/cdn/shopifycloud/storefront/assets/storefront/storefronts.moderate.specrules-eb468f32.json"';
    const withHeader = async () => ({
      ...(await fakeScan(shopA)()),
      pages: [
        { path: "/", pageType: "home", resourceCount: 4, nativeRules: { header, ruleSets: [JSON.parse(header)], tags: 1 } },
        { path: "/products/p", pageType: "product", resourceCount: 0, errorCode: ERROR_CODES.PAGE_NOT_FOUND },
      ],
    });
    await runServerScan(db, shopA, { scan: withHeader, now: later() });
    const found = await getNativePrefetchEvidence(db, shopA);
    assert.equal(found.state, "present");
    assert.equal(found.shopifyRules, true);
    assert.equal(found.scanStatus, "COMPLETED");
    assert.ok(found.checkedAt instanceof Date);
    assert.deepEqual(found.pages.map((page) => [page.pageType, page.path, page.status, page.header]), [
      ["home", "/", "present", header],
      ["product", "/products/p", "failed", null],
    ]);
    assert.equal((await getNativePrefetchEvidence(db, shopB)).state, "not-checked", "another shop's scan is never read");

    // A newer scan that fails (password page) is not proof of anything.
    const blocked = async () => {
      throw new AuditError("password", { code: ERROR_CODES.PASSWORD_PAGE });
    };
    await runServerScan(db, shopA, { scan: blocked, now: later() });
    const failed = await getNativePrefetchEvidence(db, shopA);
    assert.equal(failed.state, "check-failed");
    assert.equal(failed.errorCode, ERROR_CODES.PASSWORD_PAGE);

    // A scan that read the pages without seeing rules proves nothing either.
    const silent = async () => ({ ...(await fakeScan(shopA)()), pages: [{ path: "/", pageType: "home", resourceCount: 4, nativeRules: { header: null, ruleSets: [], tags: 0 } }] });
    await runServerScan(db, shopA, { scan: silent, now: later() });
    assert.equal((await getNativePrefetchEvidence(db, shopA)).state, "not-observed");
  });

  test("shop/redact deletes the shop's scans and resources", async () => {
    const domain = testDb.newShopDomain();
    const scan = await runServerScan(db, domain, { scan: fakeScan(domain), now: later() });
    await redactShop(db, domain);
    assert.equal(await db.resourceScan.count({ where: { id: scan.id } }), 0);
    assert.equal(await db.scannedResource.count({ where: { scanId: scan.id } }), 0);
  });
});
