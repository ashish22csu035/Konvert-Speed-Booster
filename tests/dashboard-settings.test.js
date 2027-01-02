/* eslint-env node */
// Dashboard decisions, the Settings exclusion rules, storefront password
// encryption and the scanner's password login. No network or database.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  buildAlerts,
  countUnconfirmedAudits,
  describeOptimizationBanner,
  scoreRange,
  setupTasks,
} from "../app/dashboard/overview.js";
import { exclusionError, PROTECTED_RESOURCES } from "../app/settings/exclusions.js";
import { validateSettingsInput } from "../app/services/shop-settings.server.js";
import {
  decryptPassword,
  encryptPassword,
  validatePassword,
} from "../app/services/storefront-access.server.js";
import { getCredentialsKey } from "../app/services/config.server.js";
import {
  createCookieJar,
  loginToStorefront,
  scanStorefront,
} from "../app/services/storefront-scan.server.js";

const EDITOR = "https://shop.myshopify.com/admin/themes/current/editor";
const settings = (overrides = {}) => ({
  optimizationEnabled: true,
  lazyEmbedsEnabled: true,
  prefetchEnabled: false,
  configVersion: 3,
  syncedVersion: 3,
  syncError: null,
  ...overrides,
});
const ENABLED = { state: "enabled" };
const DISABLED = { state: "disabled" };
const UNKNOWN = { state: "unknown" };

describe("dashboard banner", () => {
  const banner = (embed, overrides) => describeOptimizationBanner({ embed, settings: settings(overrides), editorUrl: EDITOR });

  test("embed off wins, with a theme editor action", () => {
    const result = banner(DISABLED, { optimizationEnabled: false });
    assert.equal(result.id, "embed-off");
    assert.equal(result.action.href, EDITOR);
  });
  test("sync failure, optimizations off, waiting", () => {
    assert.equal(banner(ENABLED, { syncedVersion: 2, syncError: "Shopify refused." }).id, "sync-failed");
    assert.equal(banner(ENABLED, { optimizationEnabled: false }).id, "optimizations-off");
    assert.equal(banner(ENABLED, { syncedVersion: 2 }).id, "waiting");
  });
  test("never claims success without a confirmed embed", () => {
    assert.equal(banner(UNKNOWN).id, "cannot-verify");
    assert.equal(banner(null).id, "cannot-verify");
    assert.equal(banner(null).heading, "Checking the app embed");
  });
  test("on: names the features and does not promise speed", () => {
    const result = banner(ENABLED);
    assert.equal(result.id, "on");
    assert.match(result.message, /lazy-loading video embeds/);
    assert.match(result.message, /does not by itself make your store faster/);
  });
});

describe("setup progress", () => {
  test("nothing done on a fresh install", () => {
    const setup = setupTasks({ hasCompletedAudit: false, embed: UNKNOWN, settings: settings({ configVersion: 1, syncedVersion: 1 }), editorUrl: EDITOR });
    assert.equal(setup.doneCount, 0);
    assert.equal(setup.total, 3);
    assert.match(setup.tasks[1].note, /cannot confirm/);
  });
  test("each step needs its own evidence", () => {
    const setup = setupTasks({ hasCompletedAudit: true, embed: ENABLED, settings: settings(), editorUrl: EDITOR });
    assert.equal(setup.doneCount, 3);
    const unsynced = setupTasks({ hasCompletedAudit: true, embed: ENABLED, settings: settings({ syncedVersion: 2 }), editorUrl: EDITOR });
    assert.equal(unsynced.tasks[2].done, false);
    const pending = setupTasks({ hasCompletedAudit: true, embed: null, settings: settings(), editorUrl: EDITOR });
    assert.equal(pending.tasks[1].done, false);
  });
  test("unconfirmed preview link audits are explained but never complete the audit step", () => {
    const audits = [
      { status: "COMPLETED", accessMode: "PREVIEW_LINK", storefrontCheck: "UNVERIFIED" },
      { status: "COMPLETED", accessMode: "PREVIEW_LINK", storefrontCheck: "UNVERIFIED" },
      { status: "FAILED", accessMode: null, storefrontCheck: null },
      { status: "RUNNING", accessMode: "PREVIEW_LINK", storefrontCheck: null },
    ];
    assert.equal(countUnconfirmedAudits(audits), 2);
    // A confirmed preview link audit and a public audit are reliable: not counted.
    assert.equal(countUnconfirmedAudits([
      { status: "COMPLETED", accessMode: "PREVIEW_LINK", storefrontCheck: "STOREFRONT_CONFIRMED" },
      { status: "COMPLETED", accessMode: "PUBLIC", storefrontCheck: null },
      { status: "COMPLETED", accessMode: null, storefrontCheck: null },
    ]), 0);

    const base = { embed: UNKNOWN, settings: settings({ configVersion: 1, syncedVersion: 1 }), editorUrl: EDITOR };
    const unconfirmed = setupTasks({ ...base, hasCompletedAudit: false, unconfirmedAudits: 2 });
    assert.equal(unconfirmed.tasks[0].done, false);
    assert.match(unconfirmed.tasks[0].note, /^2 audits through your preview link finished/);
    assert.match(unconfirmed.tasks[0].note, /not the password page/);
    assert.equal(unconfirmed.doneCount, 0);
    assert.match(setupTasks({ ...base, hasCompletedAudit: false, unconfirmedAudits: 1 }).tasks[0].note, /^An audit .* it does not count/);
    assert.equal(setupTasks({ ...base, hasCompletedAudit: false }).tasks[0].note, null);
    // A reliable audit completes the step; no note even if unconfirmed ones exist too.
    const done = setupTasks({ ...base, hasCompletedAudit: true, unconfirmedAudits: 2 });
    assert.equal(done.tasks[0].done, true);
    assert.equal(done.tasks[0].note, null);
    assert.equal(done.doneCount, 1);
  });
});

describe("scores and alerts", () => {
  const audit = (id, score, overrides = {}) => ({
    id,
    status: "COMPLETED",
    requestedUrl: "https://shop.example.com/",
    device: "MOBILE",
    performanceScore: score,
    ...overrides,
  });

  test("range only from the same page and device, at least two runs", () => {
    const audits = [audit("a", 60), audit("b", 70), audit("c", 90, { device: "DESKTOP" }), audit("d", 50), audit("e", null, { status: "FAILED" })];
    assert.deepEqual(scoreRange(audits, audits[0]), { count: 3, min: 50, max: 70, median: 60 });
    assert.equal(scoreRange([audit("a", 60)], audit("a", 60)), null);
    assert.equal(scoreRange([], null), null);
  });

  test("score drop alert needs 10 points on the same page and device", () => {
    const drop = buildAlerts({ settings: settings(), embed: ENABLED, audits: [audit("new", 55), audit("x", 99, { device: "DESKTOP" }), audit("old", 70)] });
    assert.deepEqual(drop.map((alert) => alert.id), ["score-drop"]);
    assert.equal(drop[0].href, "/app/audits/new");
    assert.deepEqual(buildAlerts({ settings: settings(), embed: ENABLED, audits: [audit("new", 65), audit("old", 70)] }), []);
  });

  test("sync failure and embed-off alerts come from real state only", () => {
    const alerts = buildAlerts({ settings: settings({ syncedVersion: 2, syncError: "Failed." }), embed: DISABLED, audits: [] });
    assert.deepEqual(alerts.map((alert) => alert.id), ["sync-failed", "embed-off"]);
    assert.deepEqual(buildAlerts({ settings: settings({ optimizationEnabled: false }), embed: UNKNOWN, audits: [] }), []);
  });
});

describe("excluded resources", () => {
  test("the page and the server apply the same rule", () => {
    for (const entry of ["cdn.example.com/widget.js", "example.com", "a b", 'x"y', "<script>", "x".repeat(201)]) {
      const pageOk = exclusionError(entry) === null;
      const serverOk = !validateSettingsInput({ optimizationEnabled: "false", excludedScripts: entry }).errors;
      assert.equal(pageOk, serverOk, entry);
    }
    assert.match(exclusionError(""), /Enter part/);
  });
  test("protected categories come from the classifier", () => {
    for (const label of ["Shopify core", "Checkout", "Payment", "Cart", "Consent management", "Customer accounts and security"]) {
      assert.ok(PROTECTED_RESOURCES.includes(label), label);
    }
    assert.ok(!PROTECTED_RESOURCES.includes("Analytics"));
  });
});

describe("storefront password encryption", () => {
  const key = crypto.randomBytes(32);

  test("round trip, and the stored value does not contain the password", () => {
    const stored = encryptPassword("hunter-2 secret", "a.myshopify.com", key);
    assert.ok(stored.startsWith("v1:"));
    assert.ok(!stored.includes("hunter"));
    assert.equal(decryptPassword(stored, "a.myshopify.com", key), "hunter-2 secret");
    assert.notEqual(encryptPassword("same", "a.myshopify.com", key), encryptPassword("same", "a.myshopify.com", key));
  });
  test("bound to the shop and the key; tampering is detected", () => {
    const stored = encryptPassword("pw", "a.myshopify.com", key);
    assert.equal(decryptPassword(stored, "b.myshopify.com", key), null);
    assert.equal(decryptPassword(stored, "a.myshopify.com", crypto.randomBytes(32)), null);
    const data = Buffer.from(stored.slice(3), "base64");
    data[data.length - 1] ^= 1;
    assert.equal(decryptPassword(`v1:${data.toString("base64")}`, "a.myshopify.com", key), null);
    assert.equal(decryptPassword("garbage", "a.myshopify.com", key), null);
  });
  test("password validation never echoes the value", () => {
    assert.ok(validatePassword("").error);
    assert.ok(validatePassword(undefined).error);
    assert.ok(validatePassword("x".repeat(101)).error);
    const bad = validatePassword("abc\u0000def");
    assert.ok(bad.error && !bad.error.includes("abc"));
    assert.equal(validatePassword("ok pass").value, "ok pass");
  });
  test("key from the environment: base64 or hex, exactly 32 bytes", () => {
    const original = process.env.STOREFRONT_CREDENTIALS_KEY;
    try {
      const raw = crypto.randomBytes(32);
      process.env.STOREFRONT_CREDENTIALS_KEY = raw.toString("base64");
      assert.deepEqual(getCredentialsKey(), raw);
      process.env.STOREFRONT_CREDENTIALS_KEY = raw.toString("hex");
      assert.deepEqual(getCredentialsKey(), raw);
      process.env.STOREFRONT_CREDENTIALS_KEY = "short";
      assert.equal(getCredentialsKey(), null);
      delete process.env.STOREFRONT_CREDENTIALS_KEY;
      assert.equal(getCredentialsKey(), null);
    } finally {
      if (original === undefined) delete process.env.STOREFRONT_CREDENTIALS_KEY;
      else process.env.STOREFRONT_CREDENTIALS_KEY = original;
    }
  });
});

describe("storefront password login", () => {
  const PASSWORD_PAGE = '<form method="post" action="/password"><input type="password" name="password"></form>';
  const HOME = "<html><body><a href='/products/hat'>Hat</a></body></html>";

  // A fake storefront: myshopify.com redirects to the primary domain; the
  // password is "open-sesame"; the session cookie unlocks the home page.
  function fakeStore({ challenge = false } = {}) {
    const requests = [];
    const send = async (url, signal, options = {}) => {
      requests.push({ host: url.hostname, path: url.pathname, search: url.search, method: options.method ?? "GET", cookie: options.cookie, body: options.body });
      if (url.hostname === "shop.myshopify.com") return { status: 301, location: `https://shop.example.com${url.pathname}`, setCookie: [] };
      if (options.method === "POST") {
        const password = new URLSearchParams(options.body).get("password");
        if (challenge) return { status: 302, location: "/challenge", setCookie: [] };
        return password === "open-sesame"
          ? { status: 302, location: "/", setCookie: ["storefront_digest=abc123; path=/; HttpOnly"] }
          : { status: 302, location: "/password", setCookie: [] };
      }
      const unlocked = options.cookie?.includes("storefront_digest=abc123");
      if (url.pathname === "/password") return { status: 200, contentType: "text/html", body: PASSWORD_PAGE, setCookie: [] };
      if (!unlocked) return { status: 302, location: "/password", setCookie: [] };
      return { status: 200, contentType: "text/html; charset=utf-8", body: HOME, setCookie: [] };
    };
    return { send, requests };
  }

  test("logs in on the primary domain; the password travels only in the POST body", async () => {
    const store = fakeStore();
    const { jar, url } = await loginToStorefront("shop.myshopify.com", "open-sesame", { send: store.send });
    assert.equal(url, "https://shop.example.com/");
    assert.equal(jar.header("shop.example.com"), "storefront_digest=abc123");
    const post = store.requests.find((request) => request.method === "POST");
    assert.equal(post.host, "shop.example.com");
    assert.equal(new URLSearchParams(post.body).get("form_type"), "storefront_password");
    assert.ok(store.requests.every((request) => !request.search.includes("open-sesame") && !request.path.includes("open-sesame")));
    // The cookie is never sent to the other host.
    assert.ok(store.requests.filter((request) => request.host === "shop.myshopify.com").every((request) => !request.cookie));
  });

  test("a wrong password is reported as rejected, without the password", async () => {
    await assert.rejects(loginToStorefront("shop.myshopify.com", "wrong-guess", { send: fakeStore().send }), (error) => {
      assert.equal(error.code, "PASSWORD_PAGE");
      assert.ok(!error.message.includes("wrong-guess"));
      return true;
    });
  });

  test("a captcha challenge is reported, not retried", async () => {
    await assert.rejects(loginToStorefront("shop.myshopify.com", "open-sesame", { send: fakeStore({ challenge: true }).send }), /human check/);
  });

  test("a store without a password needs no login", async () => {
    const send = async (url) =>
      url.pathname === "/password"
        ? { status: 302, location: "https://shop.example.com/", setCookie: [] }
        : { status: 200, contentType: "text/html", body: HOME, setCookie: [] };
    const { url } = await loginToStorefront("shop.myshopify.com", "anything", { send });
    assert.equal(url, "https://shop.example.com/");
  });

  test("the scanner uses the logged-in session for every page", async () => {
    const store = fakeStore();
    const result = await scanStorefront("shop.myshopify.com", {
      password: "open-sesame",
      login: (domain, password) => loginToStorefront(domain, password, { send: store.send }),
      fetchPage: (url, options) =>
        import("../app/services/storefront-scan.server.js").then(({ fetchStorefrontPage }) =>
          fetchStorefrontPage(url, { send: store.send, ...options }),
        ),
    });
    assert.deepEqual(result.pages.map((page) => page.pageType), ["home", "product"]);
    assert.equal(result.pages[1].errorCode, undefined);
  });

  test("cookie jar: per host, expiry removes", () => {
    const jar = createCookieJar();
    jar.store("a.com", ["x=1; Path=/", "y=2"]);
    jar.store("b.com", ["z=3"]);
    assert.equal(jar.header("a.com"), "x=1; y=2");
    jar.store("a.com", ["x=; Max-Age=0"]);
    assert.equal(jar.header("a.com"), "y=2");
    assert.equal(jar.header("c.com"), undefined);
  });
});
