/* eslint-env node */
// Install state, uninstall clean-up and the privacy compliance webhooks,
// against a real MySQL test database (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import {
  createTestDatabase,
  sessionFor,
  fakeAdmin,
  skipReason,
} from "./helpers/test-db.js";
import {
  handleAppUninstalled,
  handleComplianceWebhook,
  handleShopAuthenticated,
  markShopInstalled,
} from "../app/services/shop-lifecycle.server.js";
import {
  getShopSettings,
  recordSyncResult,
} from "../app/services/shop-settings.server.js";
import { findOrCreateShop } from "../app/services/audit-store.server.js";

describe("shop lifecycle in the database", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(() => testDb.cleanup());

  // A shop with a session, settings marked as synced, and one audit.
  async function seedShop() {
    const domain = testDb.newShopDomain();
    await markShopInstalled(db, domain);
    await db.session.create({ data: sessionFor(domain) });
    const settings = await getShopSettings(db, domain);
    await recordSyncResult(db, settings.id, { version: settings.configVersion });
    await db.auditRun.create({
      data: {
        shopId: settings.shopId,
        requestedUrl: "https://shop.example.com/",
        device: "MOBILE",
        status: "COMPLETED",
      },
    });
    return domain;
  }

  test("a new install is recorded as INSTALLED", async () => {
    const domain = testDb.newShopDomain();
    await markShopInstalled(db, domain);
    const shop = await db.shop.findUnique({ where: { domain } });

    assert.equal(shop.status, "INSTALLED");
    assert.equal(shop.uninstalledAt, null);
  });

  test("uninstall deletes sessions, keeps data and forgets the sync", async () => {
    const domain = await seedShop();
    await handleAppUninstalled(db, domain);

    const shop = await db.shop.findUnique({
      where: { domain },
      include: { settings: true, audits: true },
    });
    assert.equal(shop.status, "UNINSTALLED");
    assert.ok(shop.uninstalledAt instanceof Date);
    assert.equal(await db.session.count({ where: { shop: domain } }), 0);
    assert.equal(shop.audits.length, 1, "audits are kept until shop/redact");
    assert.equal(shop.settings.syncedVersion, null);
  });

  test("a repeated uninstall webhook changes nothing further", async () => {
    const domain = await seedShop();
    await handleAppUninstalled(db, domain);
    const first = await db.shop.findUnique({ where: { domain } });

    await handleAppUninstalled(db, domain);
    const second = await db.shop.findUnique({ where: { domain } });
    assert.equal(second.uninstalledAt.getTime(), first.uninstalledAt.getTime());
  });

  test("reinstalling marks the shop INSTALLED again", async () => {
    const domain = await seedShop();
    await handleAppUninstalled(db, domain);
    await markShopInstalled(db, domain);

    const shop = await db.shop.findUnique({ where: { domain } });
    assert.equal(shop.status, "INSTALLED");
    assert.equal(shop.uninstalledAt, null);
  });

  test("afterAuth bookkeeping re-syncs settings and never throws", async () => {
    const domain = await seedShop();
    await handleAppUninstalled(db, domain);
    const calls = [];
    const admin = fakeAdmin(calls);

    await handleShopAuthenticated({ db, admin, shopDomain: domain });
    const settings = await getShopSettings(db, domain);
    assert.equal(settings.shop.status, "INSTALLED");
    assert.equal(settings.syncedVersion, settings.configVersion);
    assert.equal(calls.length, 2, "installation query and metafieldsSet");

    const broken = { graphql: async () => { throw new Error("network down"); } };
    await assert.doesNotReject(
      handleShopAuthenticated({ db, admin: broken, shopDomain: domain }),
    );
  });

  test("shop/redact deletes only that shop's data", async () => {
    const target = await seedShop();
    const bystander = await seedShop();

    const result = await handleComplianceWebhook(db, {
      topic: "SHOP_REDACT",
      shop: target,
      payload: { shop_id: 1, shop_domain: target },
    });
    assert.equal(result.status, 200);

    assert.equal(await db.shop.count({ where: { domain: target } }), 0);
    assert.equal(await db.session.count({ where: { shop: target } }), 0);
    assert.equal(
      await db.shopSettings.count({ where: { shop: { domain: target } } }),
      0,
    );

    const other = await db.shop.findUnique({
      where: { domain: bystander },
      include: { settings: true, audits: true },
    });
    assert.ok(other.settings, "another shop's settings survive");
    assert.equal(other.audits.length, 1, "another shop's audits survive");
    assert.equal(await db.session.count({ where: { shop: bystander } }), 1);
  });

  test("a repeated shop/redact succeeds without deleting anything else", async () => {
    const domain = await seedShop();
    const webhook = {
      topic: "SHOP_REDACT",
      shop: domain,
      payload: { shop_id: 1, shop_domain: domain },
    };
    await handleComplianceWebhook(db, webhook);
    const again = await handleComplianceWebhook(db, webhook);

    assert.equal(again.status, 200);
    assert.match(again.action, /deleted 0 shop/);
  });

  test("a payload naming a different shop than the verified header is refused", async () => {
    const victim = await seedShop();
    const attacker = testDb.newShopDomain();

    const result = await handleComplianceWebhook(db, {
      topic: "SHOP_REDACT",
      shop: attacker,
      payload: { shop_id: 1, shop_domain: victim },
    });
    assert.equal(result.status, 400);
    assert.equal(await db.shop.count({ where: { domain: victim } }), 1);
  });

  test("customer requests are acknowledged without changing data", async () => {
    const domain = await seedShop();
    const before = await db.shop.findUnique({ where: { domain } });

    for (const topic of ["CUSTOMERS_DATA_REQUEST", "CUSTOMERS_REDACT"]) {
      const result = await handleComplianceWebhook(db, {
        topic,
        shop: domain,
        payload: {
          shop_id: 1,
          shop_domain: domain,
          customer: { id: 1, email: "x@example.com" },
        },
      });
      assert.equal(result.status, 200);
    }
    const afterRequests = await db.shop.findUnique({ where: { domain } });
    assert.equal(afterRequests.updatedAt.getTime(), before.updatedAt.getTime());
  });

  test("existing audit helpers still work with the new Shop columns", async () => {
    const domain = testDb.newShopDomain();
    const shop = await findOrCreateShop(db, domain);
    assert.equal(shop.status, "INSTALLED");
  });
});

