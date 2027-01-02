/* eslint-env node */
// The Audits page redesign against a real MySQL test database: page and
// theme columns, preview links sent to PageSpeed unchanged, and the new
// queries scoped by shop. Skipped unless TEST_DATABASE_URL is set (see
// tests/helpers/test-db.js). PageSpeed is mocked.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";

// Every PageSpeed request carries its own ksb_run marker (run-audit.server.js);
// checks it is there and returns the URL without it.
function withoutRunMarker(sentUrl) {
  const url = new URL(sentUrl);
  assert.match(url.searchParams.get("ksb_run") ?? "", /^[0-9a-f-]{36}$/);
  url.searchParams.delete("ksb_run");
  return url.href;
}
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  findLatestCompletedAudit,
  findOrCreateShop,
  listAudits,
  listComparableAudits,
} from "../app/services/audit-store.server.js";
import { runAudit } from "../app/services/run-audit.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

describe("Audits page data", { skip: skipReason }, () => {
  let testDb;
  let db;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(async () => {
    await testDb.cleanup();
  });

  const draftTarget = {
    pageType: "home",
    theme: { id: "2", name: "Dawn copy", role: "UNPUBLISHED" },
    keepRequestedUrl: true,
  };

  function run(shopDomain, { url = "https://shop.example.com/", target = null, psi = mockPsiResponse, sent = [] } = {}) {
    return runAudit({
      db,
      shopDomain,
      url,
      device: "mobile",
      apiKey: "test-key",
      target,
      steps: {
        validatePublicUrl: async (value) => value,
        // Shopify answers a preview link with a redirect to the plain URL.
        checkPageIsReachable: async (value) => value.replace(/\?preview_theme_id=\d+$/, ""),
        fetchPageSpeed: async ({ url: tested }) => {
          sent.push(tested);
          return psi();
        },
      },
    });
  }

  test("saves page and theme, and sends Google the preview link itself", async () => {
    const shop = testDb.newShopDomain();
    const sent = [];
    const { auditId } = await run(shop, {
      url: "https://shop.example.com/?preview_theme_id=2",
      target: draftTarget,
      sent,
    });

    assert.deepEqual(sent.map(withoutRunMarker), ["https://shop.example.com/?preview_theme_id=2"]);
    const [row] = await listAudits(db, shop);
    assert.equal(row.id, auditId);
    assert.equal(row.pageType, "home");
    assert.equal(row.themeId, "2");
    assert.equal(row.themeName, "Dawn copy");
    assert.equal(row.themeRole, "UNPUBLISHED");
    assert.equal(row.status, "COMPLETED");
  });

  test("without a target, behaves as before: redirect followed, no labels", async () => {
    const shop = testDb.newShopDomain();
    const sent = [];
    await run(shop, { url: "https://shop.example.com/?preview_theme_id=5", sent });

    assert.deepEqual(sent.map(withoutRunMarker), ["https://shop.example.com/"]);
    const [row] = await listAudits(db, shop);
    assert.equal(row.pageType, null);
    assert.equal(row.themeRole, null);
  });

  test("comparison and latest report are scoped by shop", async () => {
    const owner = testDb.newShopDomain();
    const stranger = testDb.newShopDomain();
    await findOrCreateShop(db, stranger);
    await run(owner, { target: draftTarget });
    await run(owner); // no theme recorded: not comparable

    const comparable = await listComparableAudits(db, owner);
    assert.equal(comparable.length, 1);
    assert.equal(comparable[0].themeRole, "UNPUBLISHED");
    assert.equal("report" in comparable[0], false);

    const latest = await findLatestCompletedAudit(db, owner);
    assert.equal(latest.status, "COMPLETED");
    assert.ok(latest.report);

    assert.deepEqual(await listComparableAudits(db, stranger), []);
    assert.equal(await findLatestCompletedAudit(db, stranger), null);
  });

  test("failed audits are listed with their message and are not comparable", async () => {
    const shop = testDb.newShopDomain();
    await run(shop, { target: draftTarget, psi: () => ({}) });

    const [row] = await listAudits(db, shop);
    assert.equal(row.status, "FAILED");
    assert.match(row.errorMessage, /incomplete/);
    assert.deepEqual(await listComparableAudits(db, shop), []);
    assert.equal(await findLatestCompletedAudit(db, shop), null);
  });
});
