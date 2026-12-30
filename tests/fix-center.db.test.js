/* eslint-env node */
// Fix Center and before/after queries against a real MySQL test database:
// scoped by shop, same page and device only. Skipped unless
// TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  findOrCreateShop,
  findPreviousComparableAudit,
} from "../app/services/audit-store.server.js";
import { listScanFindings } from "../app/services/resource-inventory.server.js";

describe("Fix Center data", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(async () => {
    await testDb.cleanup();
  });

  async function audit(shopId, { url = "https://s.example/", device = "MOBILE", minutesAgo, status = "COMPLETED" }) {
    return db.auditRun.create({
      data: {
        shopId,
        requestedUrl: url,
        device,
        status,
        createdAt: new Date(Date.now() - minutesAgo * 60000),
        performanceScore: 50,
        report: { metrics: {} },
      },
    });
  }

  test("finds the previous audit of the same page and device, for the same shop only", async () => {
    const mine = await findOrCreateShop(db, testDb.newShopDomain());
    const theirs = await findOrCreateShop(db, testDb.newShopDomain());
    const older = await audit(mine.id, { minutesAgo: 60 });
    const previous = await audit(mine.id, { minutesAgo: 30 });
    await audit(mine.id, { minutesAgo: 20, device: "DESKTOP" });
    await audit(mine.id, { minutesAgo: 15, url: "https://s.example/cart" });
    await audit(mine.id, { minutesAgo: 10, status: "FAILED" });
    await audit(theirs.id, { minutesAgo: 5 });
    const current = await audit(mine.id, { minutesAgo: 1 });

    const found = await findPreviousComparableAudit(db, mine.domain, current);
    assert.equal(found.id, previous.id);
    assert.ok(found.report);
    assert.equal(await findPreviousComparableAudit(db, mine.domain, older), null);
    assert.equal(found.shopId, mine.id);
    // Asked with another shop's domain, only that shop's own audits are seen.
    const other = await findPreviousComparableAudit(db, theirs.domain, current);
    assert.equal(other.shopId, theirs.id);
  });

  test("lists only advice-carrying resources of the shop's newest completed scan", async () => {
    const mine = await findOrCreateShop(db, testDb.newShopDomain());
    const theirs = await findOrCreateShop(db, testDb.newShopDomain());
    assert.deepEqual(await listScanFindings(db, mine.domain), { scan: null, resources: [] });

    const resource = (url, outcome) => ({
      url, host: "a.example", kind: "script", vendor: "A", category: "marketing", party: "third",
      risk: "low", confidence: 80, action: "defer", outcome, recommendation: "r", reason: "x",
    });
    const scan = await db.resourceScan.create({
      data: {
        shopId: mine.id, source: "SERVER", status: "COMPLETED", pages: [],
        resources: { create: [resource("https://a.example/1.js", "recommendation"), resource("https://a.example/2.js", "protected"), resource("https://a.example/3.js", "available")] },
      },
    });
    await db.resourceScan.create({
      data: { shopId: theirs.id, source: "SERVER", status: "COMPLETED", pages: [], resources: { create: [resource("https://b.example/x.js", "recommendation")] } },
    });

    const result = await listScanFindings(db, mine.domain);
    assert.equal(result.scan.id, scan.id);
    assert.deepEqual(result.resources.map((item) => item.url), ["https://a.example/1.js", "https://a.example/3.js"]);
  });
});
