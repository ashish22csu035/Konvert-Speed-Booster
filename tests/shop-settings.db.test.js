/* eslint-env node */
// Settings persistence, shop isolation, versioning and the storefront sync,
// against a real MySQL test database (see tests/helpers/test-db.js). The
// Admin API is replaced by a fake; nothing is sent to Shopify.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import {
  createTestDatabase,
  fakeAdmin,
  skipReason,
} from "./helpers/test-db.js";
import {
  getShopSettings,
  isSynced,
  recordSyncResult,
  saveShopSettings,
} from "../app/services/shop-settings.server.js";
import {
  CONFIG_KEY,
  CONFIG_NAMESPACE,
  syncStorefrontConfig,
} from "../app/services/storefront-config.server.js";

describe("shop settings in the database", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(() => testDb.cleanup());

  test("new settings start with safe defaults", async () => {
    const settings = await getShopSettings(db, testDb.newShopDomain());

    assert.equal(settings.optimizationEnabled, false);
    assert.deepEqual(settings.excludedScripts, []);
    assert.equal(settings.configVersion, 1);
    assert.equal(settings.syncedVersion, null);
  });

  test("saved settings are read back, and each change raises the version", async () => {
    const domain = testDb.newShopDomain();
    const value = {
      optimizationEnabled: true,
      excludedScripts: ["cdn.example.com/a.js"],
    };

    const first = await saveShopSettings(db, domain, value);
    assert.equal(first.changed, true);
    assert.equal(first.settings.configVersion, 2);

    const unchanged = await saveShopSettings(db, domain, value);
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.settings.configVersion, 2);

    const reread = await getShopSettings(db, domain);
    assert.equal(reread.optimizationEnabled, true);
    assert.deepEqual(reread.excludedScripts, ["cdn.example.com/a.js"]);
  });

  test("one shop's save never changes another shop's settings", async () => {
    const a = testDb.newShopDomain();
    const b = testDb.newShopDomain();
    await getShopSettings(db, b);

    await saveShopSettings(db, a, {
      optimizationEnabled: true,
      excludedScripts: ["cdn.example.com/a.js"],
    });
    const other = await getShopSettings(db, b);

    assert.equal(other.optimizationEnabled, false);
    assert.deepEqual(other.excludedScripts, []);
    assert.equal(other.shop.domain, b);
  });

  test("simultaneous first requests create exactly one settings row", async () => {
    const domain = testDb.newShopDomain();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => getShopSettings(db, domain)),
    );

    assert.equal(new Set(results.map((s) => s.id)).size, 1);
    assert.equal(
      await db.shopSettings.count({ where: { shop: { domain } } }),
      1,
    );
  });

  test("the database refuses a second settings row for a shop", async () => {
    const settings = await getShopSettings(db, testDb.newShopDomain());
    await assert.rejects(
      db.shopSettings.create({
        data: { shopId: settings.shopId, excludedScripts: [] },
      }),
      (error) => error.code === "P2002",
    );
  });

  test("a sync writes only the public config to the installation metafield", async () => {
    const domain = testDb.newShopDomain();
    const { settings } = await saveShopSettings(db, domain, {
      optimizationEnabled: true,
      excludedScripts: ["cdn.example.com/a.js"],
    });
    const calls = [];

    const result = await syncStorefrontConfig({
      admin: fakeAdmin(calls),
      db,
      settings,
    });
    assert.deepEqual(result, { ok: true });

    const [metafield] = calls[1].options.variables.metafields;
    assert.equal(metafield.ownerId, "gid://shopify/AppInstallation/1");
    assert.equal(metafield.namespace, CONFIG_NAMESPACE);
    assert.equal(metafield.key, CONFIG_KEY);
    assert.equal(metafield.type, "json");
    assert.deepEqual(JSON.parse(metafield.value), {
      schema: 3,
      enabled: true,
      version: settings.configVersion,
      excludedScripts: ["cdn.example.com/a.js"],
      features: { lazyEmbeds: false, prefetch: false },
      // T-29: only the on/off switch and sample rate reach the storefront.
      rum: { enabled: false, sampleRate: 10 },
    });
    assert.ok(!metafield.value.includes(domain), "no shop domain published");

    assert.equal(isSynced(await getShopSettings(db, domain)), true);
  });

  test("optimization toggles are saved, versioned and published", async () => {
    const domain = testDb.newShopDomain();
    const first = await saveShopSettings(db, domain, { optimizationEnabled: true, excludedScripts: [], lazyEmbedsEnabled: true, prefetchEnabled: false });
    assert.equal(first.changed, true);
    assert.equal(first.settings.lazyEmbedsEnabled, true);
    assert.equal(first.settings.prefetchEnabled, false);

    // Only a toggle changes: still a change, so the version goes up.
    const second = await saveShopSettings(db, domain, { optimizationEnabled: true, excludedScripts: [], lazyEmbedsEnabled: true, prefetchEnabled: true });
    assert.equal(second.changed, true);
    assert.equal(second.settings.configVersion, first.settings.configVersion + 1);

    // Saving without the toggle fields keeps them.
    const third = await saveShopSettings(db, domain, { optimizationEnabled: true, excludedScripts: [] });
    assert.equal(third.changed, false);
    assert.equal(third.settings.prefetchEnabled, true);
  });

  test("a failed sync is recorded with a safe message and can be retried", async () => {
    const domain = testDb.newShopDomain();
    const { settings } = await saveShopSettings(db, domain, {
      optimizationEnabled: true,
      excludedScripts: [],
    });
    const failing = {
      graphql: async () => {
        throw new Error("token=secret-value upstream detail");
      },
    };

    const originalError = console.error;
    const logged = [];
    console.error = (line) => logged.push(line);
    let result;
    try {
      result = await syncStorefrontConfig({ admin: failing, db, settings });
    } finally {
      console.error = originalError;
    }

    assert.equal(result.ok, false);
    const failed = await getShopSettings(db, domain);
    assert.equal(isSynced(failed), false);
    assert.match(failed.syncError, /could not be sent/);
    assert.ok(!failed.syncError.includes("secret"));

    await syncStorefrontConfig({ admin: fakeAdmin([]), db, settings: failed });
    const retried = await getShopSettings(db, domain);
    assert.equal(isSynced(retried), true);
    assert.equal(retried.syncError, null);
  });

  test("Shopify userErrors count as a failed sync", async () => {
    const settings = await getShopSettings(db, testDb.newShopDomain());
    const rejecting = {
      graphql: async (query) =>
        new Response(
          JSON.stringify({
            data: query.includes("currentAppInstallation")
              ? { currentAppInstallation: { id: "gid://shopify/AppInstallation/1" } }
              : { metafieldsSet: { metafields: [], userErrors: [{ field: ["value"], message: "bad", code: "INVALID" }] } },
          }),
        ),
    };

    const originalError = console.error;
    console.error = () => {};
    try {
      const result = await syncStorefrontConfig({ admin: rejecting, db, settings });
      assert.equal(result.ok, false);
    } finally {
      console.error = originalError;
    }
  });

  test("a late result for an older version cannot mark newer settings synced", async () => {
    const domain = testDb.newShopDomain();
    const { settings: v2 } = await saveShopSettings(db, domain, {
      optimizationEnabled: true,
      excludedScripts: [],
    });
    const { settings: v3 } = await saveShopSettings(db, domain, {
      optimizationEnabled: false,
      excludedScripts: [],
    });

    await recordSyncResult(db, v3.id, { version: v3.configVersion });
    await recordSyncResult(db, v2.id, { version: v2.configVersion });

    const current = await getShopSettings(db, domain);
    assert.equal(current.syncedVersion, v3.configVersion);
  });
});
