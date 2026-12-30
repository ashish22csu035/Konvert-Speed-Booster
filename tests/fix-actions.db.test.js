/* eslint-env node */
// Fix Center execution against a real MySQL test database: statuses,
// approval, apply and rollback (Konvert settings only), guided theme code
// recommendations, verification by a later audit, retries, history and shop
// isolation. Shopify is replaced by fakes passed as deps.
// Skipped unless TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findOrCreateShop } from "../app/services/audit-store.server.js";
import {
  applyFixAction,
  approveFixAction,
  createFixAction,
  listFixActions,
  markFixAttempted,
  rejectFixAction,
  rollbackFixAction,
  verifyFixActions,
} from "../app/fixes/fix-actions.server.js";

const MANUAL_ISSUE = { id: "lcp-no-fetchpriority", source: "audit", title: "No fetchpriority", fix: ["Add fetchpriority=high"], verification: ["Re-audit"] };
const RUNTIME_ISSUE = { id: "scan-lazy-video-embed", source: "scan", title: "Video players load with the page", fix: [], verification: [] };
const THEME_ISSUE = {
  id: "lcp-lazy-loaded",
  source: "audit",
  title: "The main (LCP) image is lazy-loaded",
  evidence: [{ label: "Element", value: '<img class="hero-slide__image" loading="lazy">' }],
};
const PROPOSAL = { filename: "sections/hero.liquid", line: 5, before: "loading: 'lazy'", after: "loading: 'eager'" };

describe("Fix Center actions", { skip: skipReason }, () => {
  let testDb;
  let db;
  let restoreLog;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    const original = console.error;
    console.error = () => {};
    restoreLog = () => {
      console.error = original;
    };
  });
  after(async () => {
    restoreLog();
    await testDb.cleanup();
  });

  async function audit(shopId, { url = "https://s.example/", device = "MOBILE", minutesFromNow = 0, priorityHinted = false, themeId = null, snippet = '<img class="hero" src="/h.jpg">' }) {
    return db.auditRun.create({
      data: {
        shopId,
        requestedUrl: url,
        device,
        status: "COMPLETED",
        themeId,
        createdAt: new Date(Date.now() + minutesFromNow * 60000),
        performanceScore: 50,
        report: { metrics: {}, insights: { lcp: { element: { snippet }, checklist: { priorityHinted, eagerlyLoaded: true } } } },
      },
    });
  }

  test("manual fixes: available, attempted, then verified only by a later audit of the same page", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await audit(shop.id, { minutesFromNow: -60 });
    const { action } = await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source });
    assert.equal(action.status, "AVAILABLE");
    assert.equal(action.fixType, "MANUAL");
    assert.match((await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source })).error, /already has an action/);
    assert.match((await applyFixAction(db, shop.domain, action.id, {})).error, /mark it as made/);

    assert.equal(await markFixAttempted(db, shop.domain, action.id), true);
    let [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "VERIFICATION_PENDING", "clicking does not verify");

    // Another page, then another device: not evidence for this fix.
    const otherPage = await audit(shop.id, { url: "https://s.example/cart", minutesFromNow: 1, priorityHinted: true });
    const otherDevice = await audit(shop.id, { device: "DESKTOP", minutesFromNow: 1, priorityHinted: true });
    assert.deepEqual(await verifyFixActions(db, otherPage.id), { verified: 0, failed: 0 });
    assert.deepEqual(await verifyFixActions(db, otherDevice.id), { verified: 0, failed: 0 });

    const later = await audit(shop.id, { minutesFromNow: 2, priorityHinted: true });
    assert.deepEqual(await verifyFixActions(db, later.id), { verified: 1, failed: 0 });
    [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "VERIFIED");
    assert.equal(saved.verificationAuditId, later.id);
  });

  test("a later audit that still detects the issue marks the attempt as failed", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await audit(shop.id, { minutesFromNow: -60 });
    const { action } = await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source });
    await markFixAttempted(db, shop.domain, action.id);
    const later = await audit(shop.id, { minutesFromNow: 2, priorityHinted: false });
    assert.deepEqual(await verifyFixActions(db, later.id), { verified: 0, failed: 1 });
    const [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "FAILED");
    assert.match(saved.error, /still detects/);
  });

  test("runtime fixes need approval; apply and roll back use the saved before/after values", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { action } = await createFixAction(db, shop.domain, { issue: RUNTIME_ISSUE, settings: { lazyEmbedsEnabled: false, optimizationEnabled: true } });
    assert.equal(action.status, "AWAITING_APPROVAL");
    assert.deepEqual([action.proposal.setting, action.proposal.from, action.proposal.to], ["lazyEmbedsEnabled", false, true]);

    const saves = [];
    const deps = { saveSetting: async (change) => (saves.push(change), { ok: true }) };
    assert.match((await applyFixAction(db, shop.domain, action.id, deps)).error, /Only an approved/);
    assert.equal(saves.length, 0, "nothing changes before approval");

    assert.equal(await approveFixAction(db, shop.domain, action.id), true);
    assert.deepEqual(await applyFixAction(db, shop.domain, action.id, deps), { ok: true });
    assert.match((await applyFixAction(db, shop.domain, action.id, deps)).error, /Only an approved/, "no double apply");
    let [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "APPLIED");

    assert.deepEqual(await rollbackFixAction(db, shop.domain, action.id, deps), { ok: true });
    [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "ROLLED_BACK");
    assert.deepEqual(saves, [{ setting: "lazyEmbedsEnabled", value: true }, { setting: "lazyEmbedsEnabled", value: false }]);
    assert.equal(await markFixAttempted(db, shop.domain, action.id), false, "settings are applied by Konvert, not marked by hand");
    assert.deepEqual((await listFixActions(db, shop.domain))[0].history.map((entry) => entry.status), ["AWAITING_APPROVAL", "APPROVED", "APPLYING", "APPLIED", "ROLLED_BACK"]);
  });

  test("a refused apply returns to approved; an exception fails the action", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { action } = await createFixAction(db, shop.domain, { issue: RUNTIME_ISSUE, settings: {} });
    await approveFixAction(db, shop.domain, action.id);
    assert.match((await applyFixAction(db, shop.domain, action.id, { saveSetting: async () => ({ error: "Sync failed." }) })).error, /Sync failed/);
    let [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "APPROVED");
    assert.equal(saved.error, "Sync failed.");

    await applyFixAction(db, shop.domain, action.id, { saveSetting: async () => { throw new Error("boom"); } });
    [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "FAILED");
  });

  test("theme code fixes are guided: no approval, no file copy, never applied or rolled back by Konvert", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await audit(shop.id, { minutesFromNow: -60, themeId: "22" });
    assert.match((await createFixAction(db, shop.domain, { issue: THEME_ISSUE, audit: source })).error, /unpublished theme/);

    const propose = async ({ themeId, snippet }) => {
      assert.equal(themeId, "22");
      assert.match(snippet, /hero-slide__image/);
      return { proposal: PROPOSAL };
    };
    const { action } = await createFixAction(db, shop.domain, { issue: THEME_ISSUE, audit: source, themeId: "22" }, { propose });
    assert.equal(action.status, "AVAILABLE");
    assert.equal(action.fileKey, "sections/hero.liquid");
    const stored = await db.fixAction.findUnique({ where: { id: action.id } });
    assert.equal(stored.backupContent, null, "no copy of the theme file is stored");

    assert.equal(await approveFixAction(db, shop.domain, action.id), false, "nothing to approve: Konvert does not apply it");
    assert.match((await applyFixAction(db, shop.domain, action.id, {})).error, /does not change theme code/);
    assert.equal(await markFixAttempted(db, shop.domain, action.id), true);
    assert.match((await rollbackFixAction(db, shop.domain, action.id, {})).error, /Only a setting Konvert applied/);

    // An audit of the published theme is not evidence for an unpublished-theme fix.
    const live = await audit(shop.id, { minutesFromNow: 1, themeId: "1" });
    assert.deepEqual(await verifyFixActions(db, live.id), { verified: 0, failed: 0 });
    const draft = await audit(shop.id, { minutesFromNow: 2, themeId: "22" });
    assert.deepEqual(await verifyFixActions(db, draft.id), { verified: 1, failed: 0 });
    const [saved] = await listFixActions(db, shop.domain);
    assert.deepEqual(saved.history.map((entry) => entry.status), ["AVAILABLE", "VERIFICATION_PENDING", "VERIFIED"]);
  });

  test("a failed verification can be retried, and only audits after the retry count", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await audit(shop.id, { minutesFromNow: -60 });
    const { action } = await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source });
    await markFixAttempted(db, shop.domain, action.id, new Date(Date.now() - 30 * 60000));
    const stillSlow = await audit(shop.id, { minutesFromNow: -20, priorityHinted: false });
    assert.deepEqual(await verifyFixActions(db, stillSlow.id), { verified: 0, failed: 1 });

    assert.equal(await markFixAttempted(db, shop.domain, action.id), true, "tried again");
    let [saved] = await listFixActions(db, shop.domain);
    assert.equal(saved.status, "VERIFICATION_PENDING");
    assert.equal(saved.verificationAuditId, null);
    // The audit from before the retry is not evidence any more.
    assert.deepEqual(await verifyFixActions(db, stillSlow.id), { verified: 0, failed: 0 });
    const fixed = await audit(shop.id, { minutesFromNow: 2, priorityHinted: true });
    assert.deepEqual(await verifyFixActions(db, fixed.id), { verified: 1, failed: 0 });
    [saved] = await listFixActions(db, shop.domain);
    assert.deepEqual(saved.history.map((entry) => entry.status), ["AVAILABLE", "VERIFICATION_PENDING", "FAILED", "VERIFICATION_PENDING", "VERIFIED"]);
    assert.match(saved.history[2].note, /still detects/);
  });

  test("an audit that could not check for the issue does not verify the fix", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await audit(shop.id, { minutesFromNow: -60 });
    const { action } = await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source });
    await markFixAttempted(db, shop.domain, action.id);
    // The LCP element is now text, so "image without fetchpriority" is not
    // reported — but that does not show the fix worked.
    const changed = await audit(shop.id, { minutesFromNow: 2, priorityHinted: false, snippet: "<h1 class=\"title\">Sale</h1>" });
    assert.deepEqual(await verifyFixActions(db, changed.id), { verified: 0, failed: 0 });
    assert.equal((await listFixActions(db, shop.domain))[0].status, "VERIFICATION_PENDING");
  });

  test("another shop cannot see, approve, reject or apply an action", async () => {
    const mine = await findOrCreateShop(db, testDb.newShopDomain());
    const theirs = await findOrCreateShop(db, testDb.newShopDomain());
    const { action } = await createFixAction(db, mine.domain, { issue: RUNTIME_ISSUE, settings: {} });
    assert.deepEqual(await listFixActions(db, theirs.domain), []);
    assert.equal(await approveFixAction(db, theirs.domain, action.id), false);
    assert.equal(await rejectFixAction(db, theirs.domain, action.id), false);
    assert.equal(await markFixAttempted(db, theirs.domain, action.id), false);
    assert.match((await applyFixAction(db, theirs.domain, action.id, {})).error, /not found/);
    assert.match((await rollbackFixAction(db, theirs.domain, action.id, {})).error, /not found/);
    assert.equal((await listFixActions(db, mine.domain))[0].status, "AWAITING_APPROVAL");

    assert.equal(await rejectFixAction(db, mine.domain, action.id), true);
    assert.ok((await createFixAction(db, mine.domain, { issue: RUNTIME_ISSUE, settings: {} })).action, "a rejected action does not block a new one");
  });
});
