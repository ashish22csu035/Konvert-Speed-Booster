/* eslint-env node */
// Unconfirmed preview link audits (PREVIEW_LINK without STOREFRONT_CONFIRMED)
// against a real MySQL test database: left out of comparisons,
// fix verification and the "latest audit" of other pages, while
// public and confirmed audits keep working. Also StorefrontAccess rows from
// before the preview link existed, and rows holding only one credential.
// Skipped unless TEST_DATABASE_URL is set (see tests/helpers/test-db.js).
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import {
  findLatestCompletedAudit,
  findOrCreateShop,
  findPreviousComparableAudit,
  listAudits,
  listComparableAudits,
} from "../app/services/audit-store.server.js";
import { countUnconfirmedAudits, setupTasks } from "../app/dashboard/overview.js";
import { createFixAction, listFixActions, markFixAttempted, verifyFixActions } from "../app/fixes/fix-actions.server.js";
import {
  encryptPassword,
  getStorefrontAccess,
  readPreviewLink,
  readStorefrontPassword,
  removePreviewLink,
  removeStorefrontPassword,
  savePreviewLink,
  saveStorefrontPassword,
  testStorefrontAccess,
} from "../app/services/storefront-access.server.js";

const MANUAL_ISSUE = { id: "lcp-no-fetchpriority", source: "audit", title: "No fetchpriority", fix: ["Add fetchpriority=high"], verification: ["Re-audit"] };
const PUBLIC = { accessMode: "PUBLIC", storefrontCheck: "UNVERIFIED" };
const CONFIRMED = { accessMode: "PREVIEW_LINK", storefrontCheck: "STOREFRONT_CONFIRMED" };
const UNCONFIRMED = { accessMode: "PREVIEW_LINK", storefrontCheck: "UNVERIFIED" };

describe("Unconfirmed preview link audits", { skip: skipReason }, () => {
  let testDb;
  let db;
  const key = crypto.randomBytes(32);
  const originalKey = process.env.STOREFRONT_CREDENTIALS_KEY;
  let restoreLog;

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    process.env.STOREFRONT_CREDENTIALS_KEY = key.toString("base64");
    const original = console.error;
    console.error = () => {};
    restoreLog = () => {
      console.error = original;
    };
  });
  after(async () => {
    restoreLog();
    if (originalKey === undefined) delete process.env.STOREFRONT_CREDENTIALS_KEY;
    else process.env.STOREFRONT_CREDENTIALS_KEY = originalKey;
    await testDb.cleanup();
  });

  async function completed(shopId, { minutesAgo, performance = 80, lcpMs = 2000, access = {}, ...rest }) {
    return db.auditRun.create({
      data: {
        shopId,
        requestedUrl: "https://s.example/",
        device: "MOBILE",
        status: "COMPLETED",
        createdAt: new Date(Date.now() - minutesAgo * 60000),
        performanceScore: performance,
        report: {
          metrics: { lcpMs, tbtMs: 100, cls: 0.01 },
          insights: { lcp: { element: { snippet: '<img class="hero" src="/h.jpg">' }, checklist: { priorityHinted: true, eagerlyLoaded: true } } },
        },
        ...access,
        ...rest,
      },
    });
  }

  test("comparisons and the latest audit leave unconfirmed results out", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const themed = { pageType: "home", themeId: "1", themeName: "Live", themeRole: "MAIN" };
    const legacy = await completed(shop.id, { minutesAgo: 40, ...themed });
    const confirmed = await completed(shop.id, { minutesAgo: 30, access: CONFIRMED, ...themed });
    const unconfirmed = await completed(shop.id, { minutesAgo: 10, access: UNCONFIRMED, ...themed });

    const comparable = (await listComparableAudits(db, shop.domain)).map((audit) => audit.id);
    assert.deepEqual(comparable, [confirmed.id, legacy.id], "older audits without an access mode still count");

    assert.equal(await findPreviousComparableAudit(db, shop.domain, unconfirmed), null, "an unconfirmed audit is not compared");
    assert.equal((await findPreviousComparableAudit(db, shop.domain, confirmed)).id, legacy.id);
    const publicLater = await completed(shop.id, { minutesAgo: 5, access: PUBLIC });
    assert.equal((await findPreviousComparableAudit(db, shop.domain, publicLater)).id, confirmed.id, "skips the unconfirmed one");

    const newestUnconfirmed = await completed(shop.id, { minutesAgo: 1, access: UNCONFIRMED });
    assert.equal((await findLatestCompletedAudit(db, shop.domain)).id, newestUnconfirmed.id, "the Audits page still shows it");
    assert.equal((await findLatestCompletedAudit(db, shop.domain, { reliableOnly: true })).id, publicLater.id);
  });

  test("the Dashboard's first-audit step: only a reliable COMPLETED audit of this shop counts", async () => {
    const setupFor = async (domain) => {
      const latest = await findLatestCompletedAudit(db, domain, { reliableOnly: true });
      const audits = await listAudits(db, domain);
      return {
        latest,
        unconfirmed: countUnconfirmedAudits(audits),
        step: setupTasks({
          hasCompletedAudit: Boolean(latest),
          unconfirmedAudits: countUnconfirmedAudits(audits),
          embed: null,
          settings: { configVersion: 1, syncedVersion: 1 },
          editorUrl: "",
        }).tasks[0],
      };
    };
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const other = await findOrCreateShop(db, testDb.newShopDomain());
    await completed(other.id, { minutesAgo: 50, access: PUBLIC });
    await db.auditRun.create({ data: { shopId: shop.id, requestedUrl: "https://s.example/", device: "MOBILE", status: "FAILED", errorMessage: "x" } });
    await db.auditRun.create({ data: { shopId: shop.id, requestedUrl: "https://s.example/", device: "MOBILE", status: "QUEUED" } });
    await completed(shop.id, { minutesAgo: 20, access: UNCONFIRMED });
    await completed(shop.id, { minutesAgo: 10, access: UNCONFIRMED });

    const before = await setupFor(shop.domain);
    assert.equal(before.latest, null, "another shop's audit, failed, queued and unconfirmed audits do not count");
    assert.equal(before.unconfirmed, 2);
    assert.equal(before.step.done, false);
    assert.match(before.step.note, /^2 audits through your preview link finished/);

    await completed(shop.id, { minutesAgo: 5, access: CONFIRMED });
    const after = await setupFor(shop.domain);
    assert.ok(after.latest, "a confirmed preview link audit completes the step");
    assert.equal(after.step.done, true);
    assert.equal(after.step.note, null);
  });

  test("fix verification waits for a confirmed or public audit", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const source = await completed(shop.id, { minutesAgo: 60, access: PUBLIC });
    const { action } = await createFixAction(db, shop.domain, { issue: MANUAL_ISSUE, audit: source });
    await markFixAttempted(db, shop.domain, action.id);
    // The fixture's LCP image now has fetchpriority, so a usable audit would verify the fix.
    const unconfirmed = await db.auditRun.create({
      data: { ...(await stripId(source)), createdAt: new Date(Date.now() + 60000), ...UNCONFIRMED },
    });
    assert.deepEqual(await verifyFixActions(db, unconfirmed.id), { verified: 0, failed: 0 });
    assert.equal((await listFixActions(db, shop.domain))[0].status, "VERIFICATION_PENDING");

    const confirmed = await db.auditRun.create({
      data: { ...(await stripId(source)), createdAt: new Date(Date.now() + 120000), ...CONFIRMED },
    });
    assert.deepEqual(await verifyFixActions(db, confirmed.id), { verified: 1, failed: 0 });
  });

  async function stripId(audit) {
    // eslint-disable-next-line no-unused-vars
    const { id, createdAt, completedAt, ...rest } = audit;
    return { ...rest, report: rest.report ?? undefined, runResults: undefined };
  }

  test("a password-only row from before the preview link still works", async () => {
    const domain = testDb.newShopDomain();
    const shop = await findOrCreateShop(db, domain);
    // As the row looked before the migration: only the password columns.
    await db.storefrontAccess.create({
      data: { shopId: shop.id, passwordCipher: encryptPassword("old-secret", domain, key), status: "OK", statusMessage: "Accepted" },
    });
    const state = await getStorefrontAccess(db, domain);
    assert.equal(state.saved, true);
    assert.equal(state.status, "OK");
    assert.equal(state.previewLink.saved, false);
    assert.equal(await readStorefrontPassword(db, domain, { key }), "old-secret");
    assert.deepEqual(await readPreviewLink(db, { shopDomain: domain }, { key }), { state: "none" });

    // Adding a link keeps the password and its status.
    await savePreviewLink(db, domain, `https://${domain}/?_bt=abcdefgh123`, { hosts: [domain], key });
    const both = await getStorefrontAccess(db, domain);
    assert.equal(both.status, "OK");
    assert.equal(both.previewLink.saved, true);
    assert.equal(await readStorefrontPassword(db, domain, { key }), "old-secret");
  });

  test("a preview-link-only row has no password anywhere", async () => {
    const domain = testDb.newShopDomain();
    await savePreviewLink(db, domain, `https://${domain}/?_bt=abcdefgh123`, { hosts: [domain], key });
    const row = await db.storefrontAccess.findFirst({ where: { shop: { domain } } });
    assert.equal(row.passwordCipher, null);
    assert.equal((await getStorefrontAccess(db, domain)).saved, false);
    assert.equal(await readStorefrontPassword(db, domain, { key }), null, "the scanner gets no password");
    assert.deepEqual(await testStorefrontAccess(db, domain, { key, login: async () => assert.fail("no login") }), { error: "Save a password first." });
    assert.deepEqual(await removeStorefrontPassword(db, domain), { removed: false });
    assert.equal((await getStorefrontAccess(db, domain)).previewLink.saved, true, "removing a missing password keeps the link");

    // Adding a password keeps the link.
    await saveStorefrontPassword(db, domain, "new-secret", { key });
    assert.equal((await getStorefrontAccess(db, domain)).previewLink.saved, true);
    assert.deepEqual(await removePreviewLink(db, domain), { removed: true });
    assert.deepEqual(await removePreviewLink(db, domain), { removed: false });
    assert.equal(await readStorefrontPassword(db, domain, { key }), "new-secret");
  });
});
