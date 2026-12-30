/* eslint-env node */
// The saved storefront password against a real MySQL test database: stored
// encrypted, never returned, isolated per shop, deleted on uninstall and
// redact, and handed only to the scanner. Skipped unless TEST_DATABASE_URL
// is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  getStorefrontAccess,
  readStorefrontPassword,
  removeStorefrontPassword,
  saveStorefrontPassword,
  testStorefrontAccess,
} from "../app/services/storefront-access.server.js";
import { handleAppUninstalled, redactShop } from "../app/services/shop-lifecycle.server.js";
import { latestScanSummary, runServerScan } from "../app/services/resource-inventory.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";

describe("storefront password storage", { skip: skipReason }, () => {
  let testDb;
  let db;
  const key = crypto.randomBytes(32);
  const originalKey = process.env.STOREFRONT_CREDENTIALS_KEY;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    process.env.STOREFRONT_CREDENTIALS_KEY = key.toString("base64");
  });
  after(async () => {
    if (originalKey === undefined) delete process.env.STOREFRONT_CREDENTIALS_KEY;
    else process.env.STOREFRONT_CREDENTIALS_KEY = originalKey;
    await testDb.cleanup();
  });

  test("saved encrypted, status returned without the password", async () => {
    const shop = testDb.newShopDomain();
    assert.deepEqual(await saveStorefrontPassword(db, shop, "correct horse", { key }), { ok: true });

    const row = await db.storefrontAccess.findFirst({ where: { shop: { domain: shop } } });
    assert.ok(!row.passwordCipher.includes("correct horse"));
    assert.equal(row.status, "UNTESTED");

    const state = await getStorefrontAccess(db, shop);
    assert.equal(state.available, true);
    assert.equal(state.saved, true);
    assert.ok(!JSON.stringify(state).includes("correct horse"));
    assert.ok(!("passwordCipher" in state));

    assert.equal(await readStorefrontPassword(db, shop, { key }), "correct horse");
  });

  test("one shop cannot read another shop's password", async () => {
    const owner = testDb.newShopDomain();
    const stranger = testDb.newShopDomain();
    await saveStorefrontPassword(db, owner, "owner-secret", { key });
    assert.equal(await readStorefrontPassword(db, stranger, { key }), null);
    assert.equal((await getStorefrontAccess(db, stranger)).saved, false);

    // Even a copied ciphertext does not decrypt for another shop.
    const ownerRow = await db.storefrontAccess.findFirst({ where: { shop: { domain: owner } } });
    await saveStorefrontPassword(db, stranger, "x", { key });
    await db.storefrontAccess.updateMany({ where: { shop: { domain: stranger } }, data: { passwordCipher: ownerRow.passwordCipher } });
    assert.equal(await readStorefrontPassword(db, stranger, { key }), null);
  });

  test("invalid input and a missing key are refused", async () => {
    const shop = testDb.newShopDomain();
    assert.ok((await saveStorefrontPassword(db, shop, "", { key })).error);
    assert.match((await saveStorefrontPassword(db, shop, "pw", { key: null })).error, /encryption key/);
    assert.equal(await db.storefrontAccess.count({ where: { shop: { domain: shop } } }), 0);
  });

  test("testing records the outcome and is rate limited", async () => {
    const shop = testDb.newShopDomain();
    const now = new Date("2026-12-18T10:00:00Z");
    assert.match((await testStorefrontAccess(db, shop, { key, now })).error, /Save a password first/);

    await saveStorefrontPassword(db, shop, "pw", { key });
    const rejected = await testStorefrontAccess(db, shop, {
      key,
      now,
      login: async () => {
        throw new AuditError("Shopify did not accept the storefront password.", { code: ERROR_CODES.PASSWORD_PAGE });
      },
    });
    assert.equal(rejected.status, "REJECTED");
    assert.match((await testStorefrontAccess(db, shop, { key, now: new Date(now.getTime() + 2000) })).error, /just tested/);

    let received;
    const ok = await testStorefrontAccess(db, shop, {
      key,
      now: new Date(now.getTime() + 60_000),
      login: async (domain, password) => {
        received = { domain, password };
        return {};
      },
    });
    assert.equal(ok.status, "OK");
    assert.deepEqual(received, { domain: shop, password: "pw" });
    assert.equal((await getStorefrontAccess(db, shop)).status, "OK");
  });

  test("replacing the password resets its status; remove deletes it", async () => {
    const shop = testDb.newShopDomain();
    await saveStorefrontPassword(db, shop, "one", { key });
    await db.storefrontAccess.updateMany({ where: { shop: { domain: shop } }, data: { status: "OK" } });
    await saveStorefrontPassword(db, shop, "two", { key });
    assert.equal((await getStorefrontAccess(db, shop)).status, "UNTESTED");
    assert.equal(await readStorefrontPassword(db, shop, { key }), "two");

    assert.deepEqual(await removeStorefrontPassword(db, shop), { removed: true });
    assert.deepEqual(await removeStorefrontPassword(db, shop), { removed: false });
  });

  test("deleted on uninstall and on shop redact", async () => {
    const uninstalled = testDb.newShopDomain();
    await saveStorefrontPassword(db, uninstalled, "pw", { key });
    await handleAppUninstalled(db, uninstalled);
    assert.equal(await db.storefrontAccess.count({ where: { shop: { domain: uninstalled } } }), 0);

    const redacted = testDb.newShopDomain();
    await saveStorefrontPassword(db, redacted, "pw", { key });
    const shopRow = await db.shop.findUnique({ where: { domain: redacted } });
    await redactShop(db, redacted);
    assert.equal(await db.storefrontAccess.count({ where: { shopId: shopRow.id } }), 0);
  });

  test("the server scan receives the saved password; the scan summary is shop-scoped", async () => {
    const shop = testDb.newShopDomain();
    await saveStorefrontPassword(db, shop, "scan-pw", { key });
    let options;
    await runServerScan(db, shop, {
      scan: async (domain, scanOptions) => {
        options = scanOptions;
        return {
          pages: [{ path: "/", pageType: "home", resourceCount: 1 }],
          resources: [{ url: "https://cdn.example.net/a.js", host: "cdn.example.net", path: "/a.js", kind: "script", pages: ["home"] }],
          summary: {},
          storeHosts: [domain],
        };
      },
    });
    assert.deepEqual(options, { password: "scan-pw" });

    const summary = await latestScanSummary(db, shop);
    assert.equal(summary.resourceCount, 1);
    assert.equal(typeof summary.recommendations, "number");
    assert.equal(await latestScanSummary(db, testDb.newShopDomain()), null);
  });
});
