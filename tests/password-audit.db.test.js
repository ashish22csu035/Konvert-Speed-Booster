/* eslint-env node */
// PageSpeed audits of password-protected stores against a real MySQL test
// database: detection before queueing, the saved preview link (encrypted,
// never returned), the URL sent to PageSpeed, the storefront check, and that
// the bypass token is never stored, queued or logged. Shopify and PageSpeed
// are mocked. Skipped unless TEST_DATABASE_URL is set (tests/helpers/test-db.js).
import test, { after, before, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

// Every PageSpeed request carries its own ksb_run marker (run-audit.server.js);
// checks it is there and returns the URL without it.
function withoutRunMarker(sentUrl) {
  const url = new URL(sentUrl);
  assert.match(url.searchParams.get("ksb_run") ?? "", /^[0-9a-f-]{36}$/);
  url.searchParams.delete("ksb_run");
  return url.href;
}
import crypto from "node:crypto";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findAudit, findOrCreateShop } from "../app/services/audit-store.server.js";
import {
  ACCESS_REFUSAL_CODES,
  PASSWORD_PROTECTED_MESSAGE,
  processAuditJob,
  startAudit,
} from "../app/services/run-audit.server.js";
import {
  getStorefrontAccess,
  PREVIEW_LINK_EXPIRED_MESSAGE,
  readPreviewLink,
  removePreviewLink,
  removeStorefrontPassword,
  savePreviewLink,
  saveStorefrontPassword,
  testPreviewLink,
} from "../app/services/storefront-access.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const TOKEN = "BYPASS-TOKEN-1234567890";
const node = (snippet, nodeLabel = "") => ({ type: "node", snippet, selector: "div", nodeLabel });

// A PageSpeed response for the given page content, mimicking Shopify's
// preview redirect: the requested URL has the token, the final one not.
function psiResponse(sentUrl, nodes) {
  const response = mockPsiResponse();
  const final = new URL(sentUrl);
  final.search = "";
  Object.assign(response.lighthouseResult, {
    requestedUrl: sentUrl,
    finalUrl: final.href,
    mainDocumentUrl: final.href,
    finalDisplayedUrl: final.href,
    runWarnings: [`The page may not be loading as expected because your test URL (${sentUrl}) was redirected to ${final.href}.`],
  });
  response.lighthouseResult.audits["image-alt"] = { details: { type: "table", items: nodes.map((item) => ({ node: item })) } };
  response.lighthouseResult.audits["network-requests"] = {
    details: { type: "table", items: [{ url: sentUrl, resourceType: "Document" }] },
  };
  return response;
}
const STOREFRONT = [node('<a href="/products/by-the-beach">'), node('<form action="/cart/add" method="post">')];
const PASSWORD_PAGE = [node('<form method="post" action="/password">'), node('<input type="password" name="password">')];

describe("Password-protected store audits", { skip: skipReason }, () => {
  let testDb;
  let db;
  const key = crypto.randomBytes(32);
  const originalKey = process.env.STOREFRONT_CREDENTIALS_KEY;
  const logged = [];
  const originals = {};

  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
    process.env.STOREFRONT_CREDENTIALS_KEY = key.toString("base64");
    // Every log line is kept, to prove the token never reaches one.
    for (const level of ["log", "info", "warn", "error"]) {
      originals[level] = console[level];
      console[level] = (...args) => logged.push(args.map(String).join(" "));
    }
  });
  beforeEach(() => {
    logged.length = 0;
  });
  after(async () => {
    Object.assign(console, originals);
    if (originalKey === undefined) delete process.env.STOREFRONT_CREDENTIALS_KEY;
    else process.env.STOREFRONT_CREDENTIALS_KEY = originalKey;
    await testDb.cleanup();
  });

  const link = (shop) => `https://${shop}/?_ab=0&_bt=${TOKEN}&_fd=0&_sc=1&preview_theme_id=999`;
  const hostsOf = (shop) => [shop];

  // Records every call the audit makes to the outside world.
  function fakeSteps({ protectedStore = false, preflightError = null, linkCheck = async () => {}, content = STOREFRONT } = {}) {
    const calls = { reachable: [], linkChecks: [], pagespeed: [] };
    return {
      calls,
      steps: {
        validatePublicUrl: async (url) => url,
        checkPageIsReachable: async (url) => {
          calls.reachable.push(url);
          if (preflightError) throw preflightError;
          if (protectedStore) {
            throw new AuditError("password", { code: ERROR_CODES.PASSWORD_PAGE });
          }
          return url;
        },
        checkPreviewLink: async (url) => {
          calls.linkChecks.push(url);
          return linkCheck(url);
        },
        fetchPageSpeed: async ({ url }) => {
          calls.pagespeed.push(url);
          return psiResponse(url, content);
        },
      },
    };
  }

  async function start(shop, steps, target = { pageType: "home", theme: { id: "555", name: "Live", role: "MAIN" }, keepRequestedUrl: false }) {
    const jobs = [];
    const result = await startAudit({
      db,
      shopDomain: shop,
      url: `https://${shop}/`,
      device: "mobile",
      target,
      steps,
      runCount: 1,
      enqueue: async (name, data, options) => {
        jobs.push({ name, data, options });
        return { id: options.jobId };
      },
    });
    return { result, jobs };
  }

  const run = (auditId, steps) =>
    processAuditJob({ db, data: { auditId }, attempt: 1, maxAttempts: 1, apiKey: "test-key", steps }).catch((error) => error);

  test("a public store is audited as before, without an extra request", async () => {
    const shop = testDb.newShopDomain();
    const { steps, calls } = fakeSteps();
    const { result } = await start(shop, steps, { pageType: "home", theme: null, keepRequestedUrl: false, passwordEnabled: false });
    assert.equal(result.status, "QUEUED");
    assert.equal(calls.reachable.length, 0, "the Admin API said public: no preflight");

    await run(result.auditId, steps);
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.accessMode, "PUBLIC");
    assert.deepEqual(calls.pagespeed.map(withoutRunMarker), [`https://${shop}/`]);
    assert.equal(calls.linkChecks.length, 0);
    // The check runs on public audits too but changes nothing shown.
    assert.equal(audit.storefrontCheck, "STOREFRONT_CONFIRMED");
  });

  test("a protected store without a preview link is refused with a link to Settings", async () => {
    const shop = testDb.newShopDomain();
    const { steps, calls } = fakeSteps({ protectedStore: true });
    const { result, jobs } = await start(shop, steps);
    assert.equal(result.code, ACCESS_REFUSAL_CODES.PASSWORD_PROTECTED);
    assert.equal(result.error, PASSWORD_PROTECTED_MESSAGE);
    assert.equal(jobs.length, 0);
    assert.equal(calls.pagespeed.length, 0);
    const shopRow = await findOrCreateShop(db, shop);
    assert.equal(await db.auditRun.count({ where: { shopId: shopRow.id } }), 0, "no audit is recorded");
  });

  test("a failed preflight is not mistaken for password protection", async () => {
    const shop = testDb.newShopDomain();
    const { steps } = fakeSteps({
      preflightError: new AuditError("could not connect", { code: ERROR_CODES.NETWORK_ERROR, retryable: true }),
    });
    const { result } = await start(shop, steps);
    assert.equal(result.status, "QUEUED");
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.accessMode, "PUBLIC");
  });

  test("with a saved link, PageSpeed gets the token but nothing stores it", async () => {
    const shop = testDb.newShopDomain();
    assert.deepEqual(await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key }), { ok: true });
    const { steps, calls } = fakeSteps({ protectedStore: true });
    const { result, jobs } = await start(shop, steps);
    assert.equal(result.status, "QUEUED");
    assert.equal(calls.linkChecks.length, 1);
    assert.match(calls.linkChecks[0], new RegExp(`_bt=${TOKEN}`));
    // The live theme is previewed by its own ID, not the link's draft.
    assert.equal(new URL(calls.linkChecks[0]).searchParams.get("preview_theme_id"), "555");
    assert.doesNotMatch(JSON.stringify(jobs), new RegExp(TOKEN), "the job payload has no token");

    await run(result.auditId, steps);
    assert.equal(calls.pagespeed.length, 1);
    assert.match(calls.pagespeed[0], new RegExp(`_bt=${TOKEN}`));

    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.accessMode, "PREVIEW_LINK");
    assert.equal(audit.storefrontCheck, "STOREFRONT_CONFIRMED");
    assert.equal(audit.report.storefrontCheck.redirectWarning, true);
    assert.equal(audit.requestedUrl, `https://${shop}/`);
    assert.doesNotMatch(JSON.stringify(audit), new RegExp(TOKEN), "nothing saved on the audit holds the token");
    assert.match(JSON.stringify(audit.report.warnings), /_bt=\[removed\]/);

    const row = await db.storefrontAccess.findFirst({ where: { shop: { domain: shop } } });
    assert.ok(!row.previewLinkCipher.includes(TOKEN), "stored only encrypted");
    assert.equal(row.previewLinkStatus, "OK");
    assert.doesNotMatch(logged.join("\n"), new RegExp(TOKEN), "never logged");
  });

  test("an expired link is caught before queueing", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps, calls } = fakeSteps({
      protectedStore: true,
      linkCheck: async () => {
        throw new AuditError(PREVIEW_LINK_EXPIRED_MESSAGE, { code: ERROR_CODES.PASSWORD_PAGE });
      },
    });
    const { result } = await start(shop, steps, { pageType: "home", theme: null, keepRequestedUrl: false, passwordEnabled: true });
    assert.equal(result.code, ACCESS_REFUSAL_CODES.PREVIEW_LINK_EXPIRED);
    assert.equal(calls.reachable.length, 0, "the Admin API said protected: no preflight");
    assert.equal(calls.pagespeed.length, 0);
    assert.equal((await getStorefrontAccess(db, shop)).previewLink.status, "EXPIRED");
  });

  test("an unexpected error while checking the link never carries the URL out", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps } = fakeSteps({
      protectedStore: true,
      // Node puts the URL on some errors (for example TypeError's `input`).
      linkCheck: async (url) => {
        throw Object.assign(new TypeError("Invalid URL"), { input: url });
      },
    });
    const { result } = await start(shop, steps);
    assert.equal(result.status, "QUEUED", "treated as 'could not check now'; the worker checks again");
    assert.doesNotMatch(JSON.stringify(result), new RegExp(TOKEN));
    assert.doesNotMatch(logged.join("\n"), new RegExp(TOKEN));
    assert.match(logged.join("\n"), /Preview link check failed before queueing \(TypeError\)/);
  });

  test("a link that shows another theme is refused before queueing", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps, calls } = fakeSteps({
      protectedStore: true,
      linkCheck: async () => {
        throw new AuditError("Shopify showed a different theme", { code: ERROR_CODES.PAGE_NOT_ANALYSABLE });
      },
    });
    const { result, jobs } = await start(shop, steps);
    assert.match(result.error, /different theme/);
    assert.equal(jobs.length, 0);
    assert.equal(calls.pagespeed.length, 0);
  });

  test("a PageSpeed result showing the password page fails the audit and expires the link", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps } = fakeSteps({ protectedStore: true, content: PASSWORD_PAGE });
    const { result } = await start(shop, steps);
    const error = await run(result.auditId, steps);
    assert.equal(error.code, ERROR_CODES.PASSWORD_PAGE);

    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.errorMessage, PREVIEW_LINK_EXPIRED_MESSAGE);
    assert.equal(audit.performanceScore, null, "no password-page metrics are kept");
    assert.equal((await getStorefrontAccess(db, shop)).previewLink.status, "EXPIRED");
    assert.doesNotMatch(logged.join("\n"), new RegExp(TOKEN));
  });

  test("a result that cannot be confirmed is saved, marked UNVERIFIED", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps } = fakeSteps({ protectedStore: true, content: [] });
    const { result } = await start(shop, steps);
    await run(result.auditId, steps);
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "COMPLETED");
    assert.equal(audit.storefrontCheck, "UNVERIFIED");
    assert.match(audit.report.storefrontCheck.reason, /did not show enough storefront content/);
  });

  test("a link removed after queueing fails the audit instead of reaching the password page", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const { steps, calls } = fakeSteps({ protectedStore: true });
    const { result } = await start(shop, steps);
    await removePreviewLink(db, shop);
    await run(result.auditId, steps);
    const audit = await findAudit(db, shop, result.auditId);
    assert.equal(audit.status, "FAILED");
    assert.equal(audit.errorMessage, PASSWORD_PROTECTED_MESSAGE);
    assert.equal(calls.pagespeed.length, 0);
  });

  test("the link and the password are stored apart, never returned, and per shop", async () => {
    const shop = testDb.newShopDomain();
    const stranger = testDb.newShopDomain();
    await saveStorefrontPassword(db, shop, "door-password", { key });
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });

    const state = await getStorefrontAccess(db, shop);
    assert.equal(state.saved, true);
    assert.equal(state.previewLink.saved, true);
    assert.equal(state.previewLink.status, "UNTESTED");
    assert.doesNotMatch(JSON.stringify(state), new RegExp(`${TOKEN}|door-password|Cipher`));

    assert.deepEqual(await readPreviewLink(db, { shopDomain: stranger }, { key }), { state: "none" });
    assert.equal((await readPreviewLink(db, { shopDomain: shop }, { key })).link, link(shop));

    // A password ciphertext cannot be read as a preview link.
    const row = await db.storefrontAccess.findFirst({ where: { shop: { domain: shop } } });
    await db.storefrontAccess.update({ where: { id: row.id }, data: { previewLinkCipher: row.passwordCipher } });
    assert.deepEqual(await readPreviewLink(db, { shopDomain: shop }, { key }), { state: "unreadable" });
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });

    // Removing one keeps the other.
    assert.deepEqual(await removeStorefrontPassword(db, shop), { removed: true });
    assert.equal((await getStorefrontAccess(db, shop)).saved, false);
    assert.equal((await getStorefrontAccess(db, shop)).previewLink.saved, true);
    await saveStorefrontPassword(db, shop, "door-password", { key });
    assert.deepEqual(await removePreviewLink(db, shop), { removed: true });
    assert.equal((await getStorefrontAccess(db, shop)).saved, true);
    assert.equal((await getStorefrontAccess(db, shop)).previewLink.saved, false);
    // With both gone the row is deleted.
    await removeStorefrontPassword(db, shop);
    assert.equal(await db.storefrontAccess.count({ where: { shop: { domain: shop } } }), 0);
  });

  test("a link for another store is refused", async () => {
    const shop = testDb.newShopDomain();
    const result = await savePreviewLink(db, shop, "https://someone-else.myshopify.com/?_bt=x", { hosts: hostsOf(shop), key });
    assert.match(result.error, /own store/);
    assert.equal(await db.storefrontAccess.count({ where: { shop: { domain: shop } } }), 0);
  });

  test("testing the link records OK or EXPIRED, at most every few seconds", async () => {
    const shop = testDb.newShopDomain();
    await savePreviewLink(db, shop, link(shop), { hosts: hostsOf(shop), key });
    const checked = [];
    const ok = await testPreviewLink(db, shop, { key, check: async (url) => checked.push(url) });
    assert.equal(ok.status, "OK");
    assert.match(checked[0], new RegExp(`^https://${shop}/\\?.*_bt=${TOKEN}`));
    assert.doesNotMatch(ok.message, new RegExp(TOKEN));

    const tooSoon = await testPreviewLink(db, shop, { key, check: async () => {} });
    assert.match(tooSoon.error, /just tested/);

    const later = new Date(Date.now() + 60_000);
    const expired = await testPreviewLink(db, shop, {
      key,
      now: later,
      check: async () => {
        throw new AuditError(PREVIEW_LINK_EXPIRED_MESSAGE, { code: ERROR_CODES.PASSWORD_PAGE });
      },
    });
    assert.equal(expired.status, "EXPIRED");
    assert.equal((await getStorefrontAccess(db, shop)).previewLink.status, "EXPIRED");
  });
});
