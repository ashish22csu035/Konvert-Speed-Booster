/* eslint-env node */
/**
 * @file Lab measurements for the two Phase 3 optimizations, in real
 * headless Chromium (Chrome, Edge), on local test pages that load the built
 * runtime exactly as the app embed does.
 *
 * 1. Lazy video embeds (T-27): a real YouTube player 3000 px down the page.
 *    Compares requests and bytes to YouTube/Google video hosts before the
 *    visitor scrolls, with the feature off and on; then scrolls and checks
 *    the player is restored, that no history entry was added and that there
 *    was no layout shift.
 * 2. Prefetch (T-23) next to native speculation rules, on fixtures that copy
 *    how Shopify delivers its rules: a `Speculation-Rules` response header
 *    pointing to a JSON rule set with Shopify's patterns (as observed in
 *    December 2026), with or without an empty
 *    `<script type="speculationrules">{}</script>`. Scenarios:
 *    - baseline: no native rules, Konvert's prefetch off;
 *    - native header + empty {} tag (even with a permission): Konvert skips;
 *    - native header only, no permission: Konvert skips (rules assumed);
 *    - no native rules + explicit permission (config `prefetchUntil`):
 *      Konvert installs its rules, the product page is prefetched on hover
 *      and reused on click, cart/account are never prefetched, and rollback
 *      removes only Konvert's tag;
 *    - native header only + permission: shows WHY the server never grants a
 *      permission it cannot back up: the runtime cannot see header rules,
 *      so it installs a duplicate rule set (expected, documented limitation).
 *    Each scenario hovers the cart, account and product links (a 600 ms
 *    response), clicks the product link and records which requests carried
 *    `Sec-Purpose: prefetch`, how often the product page was requested, and
 *    Chrome's deliveryType for the new page.
 *
 * Lab results only: real stores differ. Nothing here touches a store.
 *
 * Run: node tools/browser-lab/actions-lab.mjs [--only=prefetch|video]
 * Exits with code 1 if a prefetch expectation fails.
 */
import fs from "node:fs";
import http from "node:http";
import { findBrowsers, launchBrowser, sleep } from "./cdp.mjs";

const ASSETS = new URL("../../extensions/speed-booster/assets/", import.meta.url);
const VIDEO_ID = "aqz-KE-bpKQ"; // "Big Buck Bunny", Blender Foundation (public)
const VIDEO_HOSTS = /(^|\.)(youtube\.com|youtube-nocookie\.com|ytimg\.com|googlevideo\.com|ggpht\.com|doubleclick\.net|google\.com|gstatic\.com)$/;

const config = (features, extra = {}) =>
  JSON.stringify({ schema: 3, enabled: true, version: 1, excludedScripts: [], features, rum: { enabled: false, sampleRate: 10 }, ...extra });
const embed = (features, extra) =>
  `<script type="application/json" id="konvert-speed-booster-config">${config(features, extra)}</script>` +
  `<script src="/assets/konvert-speed-booster.js" id="konvert-speed-booster-runtime" data-observer-src="/assets/konvert-speed-booster-observer.js" defer></script>`;

const pages = {
  "/video": (features) => `<!doctype html><html><head><meta charset="utf-8"><title>video</title>${embed(features)}</head>
<body style="margin:0"><h1>Product</h1><div style="height:3000px">tall content</div>
<iframe width="560" height="315" src="https://www.youtube.com/embed/${VIDEO_ID}?rel=0" title="Big Buck Bunny" allow="encrypted-media; picture-in-picture" allowfullscreen></iframe>
<p>footer</p></body></html>`,
  "/": (features, extra, emptyTag) => `<!doctype html><html><head><meta charset="utf-8"><title>home</title>${
    emptyTag ? '<script type="speculationrules">{}</script>' : ""
  }${embed(features, extra)}</head>
<body><a id="product" href="/products/slow" style="display:block;padding:40px">Slow product</a>
<a id="cart" href="/cart" style="display:block;padding:40px">Cart</a>
<a id="account" href="/account" style="display:block;padding:40px">Account</a></body></html>`,
};

// The native rule set, with the patterns of Shopify's
// storefronts.moderate.specrules-*.json (December 2026).
const NATIVE_RULES_PATH = "/cdn/shopifycloud/storefront/assets/storefront/lab.moderate.specrules.json";
const NATIVE_RULES = JSON.stringify({
  tag: "lab_native_moderate",
  prefetch: [
    {
      where: {
        or: [
          { href_matches: "/(products|collections|pages|search|shop|blogs|policies){/*}?" },
          { href_matches: "/([a-z]{2,3}|zh-hans|zh-hant)(-[a-z]{2,3})?/(products|collections|pages|search|shop|blogs|policies){/*}?" },
          { href_matches: "/" },
          { href_matches: "/([a-z]{2,3}|zh-hans|zh-hant)(-[a-z]{2,3})?{/}?" },
        ],
      },
      eagerness: "moderate",
    },
  ],
});

function startServer() {
  const log = [];
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    log.push({ path: url.pathname, purpose: request.headers["sec-purpose"] || request.headers.purpose || null });
    if (url.pathname.startsWith("/assets/")) {
      const file = new URL(url.pathname.slice(8), ASSETS);
      response.writeHead(200, { "content-type": "application/javascript" });
      return response.end(fs.readFileSync(file));
    }
    if (url.pathname === NATIVE_RULES_PATH) {
      response.writeHead(200, { "content-type": "application/speculationrules+json" });
      return response.end(NATIVE_RULES);
    }
    if (url.pathname === "/products/slow" || url.pathname === "/cart" || url.pathname === "/account") {
      await sleep(600);
      response.writeHead(200, { "content-type": "text/html", "cache-control": "private, max-age=0" });
      return response.end(`<!doctype html><title>${url.pathname}</title><p>${url.pathname}</p>`);
    }
    const page = pages[url.pathname];
    if (!page) {
      response.writeHead(404);
      return response.end();
    }
    const features = { lazyEmbeds: url.searchParams.get("lazy") === "1", prefetch: url.searchParams.get("prefetch") === "1" };
    const native = url.searchParams.get("native") ?? "none"; // none | header | header+tag
    // The test-only permission the server never publishes (prefetch.js).
    const extra = url.searchParams.get("permit") === "1" ? { prefetchUntil: Date.now() + 10 * 60_000 } : {};
    const headers = { "content-type": "text/html" };
    if (native.startsWith("header")) headers["speculation-rules"] = `"${NATIVE_RULES_PATH}"`;
    response.writeHead(200, headers);
    response.end(page(features, extra, native === "header+tag"));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, log, origin: `http://127.0.0.1:${server.address().port}` })));
}

async function videoRun(browser, origin, lazy) {
  const page = await browser.newPage();
  await page.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const requests = new Map();
  let phase = "before-scroll";
  page.on("Network.requestWillBeSent", ({ requestId, request }) => {
    const host = new URL(request.url).hostname;
    if (VIDEO_HOSTS.test(host)) requests.set(requestId, { phase, bytes: 0 });
  });
  page.on("Network.loadingFinished", ({ requestId, encodedDataLength }) => {
    if (requests.has(requestId)) requests.get(requestId).bytes = encodedDataLength;
  });
  // The player runs in an out-of-process frame with its own CDP target:
  // attach to it paused, turn on Network there, then let it run, so none of
  // its requests are missed.
  page.on("Target.attachedToTarget", async ({ sessionId }) => {
    await page.callIn(sessionId, "Network.enable").catch(() => {});
    await page.callIn(sessionId, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
    await page.callIn(sessionId, "Runtime.runIfWaitingForDebugger").catch(() => {});
  });
  await page.call("Network.enable");
  await page.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await page.goto(`${origin}/video?lazy=${lazy ? 1 : 0}`);
  await page.evaluate(`window.__cls = 0; new PerformanceObserver((l) => l.getEntries().forEach((e) => { if (!e.hadRecentInput) window.__cls += e.value; })).observe({ type: "layout-shift", buffered: true }); 1`);
  await sleep(5000);
  const before = await page.evaluate(`({ history: history.length, src: document.querySelector('iframe').getAttribute('src'), held: document.querySelector('iframe').getAttribute('data-konvert-lazy'), status: KonvertSpeedBooster.status, actions: KonvertSpeedBooster.getActions().map((a) => a.event) })`);
  phase = "after-scroll";
  await page.evaluate("document.querySelector('iframe').scrollIntoView(); 1");
  await sleep(5000);
  const after = await page.evaluate(`({ history: history.length, src: document.querySelector('iframe').getAttribute('src'), state: document.querySelector('iframe').getAttribute('data-konvert-lazy'), cls: Math.round(window.__cls * 10000) / 10000, actions: KonvertSpeedBooster.getActions().map((a) => a.event) })`);
  const sum = (which) => {
    const list = [...requests.values()].filter((item) => item.phase === which);
    return { requests: list.length, kilobytes: Math.round(list.reduce((total, item) => total + item.bytes, 0) / 1024) };
  };
  await page.close();
  return { lazy, before, after, videoTrafficBeforeScroll: sum("before-scroll"), videoTrafficAfterScroll: sum("after-scroll") };
}

const SCENARIOS = [
  { name: "baseline: no native rules, Konvert prefetch off", query: "prefetch=0&native=none", expect: { reason: null, konvertTags: 0, productPrefetched: false } },
  { name: "native header + empty {} tag, with permission", query: "prefetch=1&native=header%2Btag&permit=1", expect: { reason: "page-has-speculation-rules", konvertTags: 0, productPrefetched: true, nativeTags: 1 } },
  { name: "native header only, no permission", query: "prefetch=1&native=header", expect: { reason: "native-prefetch-assumed", konvertTags: 0, productPrefetched: true } },
  { name: "no native rules + explicit permission", query: "prefetch=1&native=none&permit=1", expect: { reason: "installed", konvertTags: 1, productPrefetched: true, rollback: true } },
  { name: "LIMITATION: native header only + permission (duplicate rules)", query: "prefetch=1&native=header&permit=1", expect: { reason: "installed", konvertTags: 1, productPrefetched: true }, limitation: true },
];

async function prefetchRun(browser, origin, log, scenario) {
  const page = await browser.newPage();
  await page.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  log.length = 0;
  await page.goto(`${origin}/?${scenario.query}`);
  await sleep(1500);
  const state = await page.evaluate(`(() => {
    const tags = [...document.querySelectorAll('script[type=speculationrules]')];
    const decision = KonvertSpeedBooster.getActions().find((a) => a.action === "prefetch");
    return { konvertTags: tags.filter((t) => t.hasAttribute('data-konvert-prefetch')).length, nativeTags: tags.filter((t) => !t.hasAttribute('data-konvert-prefetch')).length, reason: decision ? decision.reason : null };
  })()`);
  const nativeRulesFetched = log.some((entry) => entry.path === NATIVE_RULES_PATH);
  const box = (id) => page.evaluate(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: r.x + 20, y: r.y + 20 }; })()`);
  const hover = async (id) => {
    const { x, y } = await box(id);
    await page.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await sleep(900);
    return { x, y };
  };
  await hover("cart");
  await hover("account");
  const { x, y } = await hover("product");
  const prefetchRequests = log.filter((entry) => entry.purpose && /prefetch/.test(entry.purpose)).map((entry) => entry.path);

  const loaded = page.waitFor("Page.loadEventFired");
  await page.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await page.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  await loaded;
  const nav = await page.evaluate(`(() => { const n = performance.getEntriesByType('navigation')[0]; return { responseStartMs: Math.round(n.responseStart), deliveryType: n.deliveryType ?? null }; })()`);
  const productRequests = log.filter((entry) => entry.path === "/products/slow").length;

  // Rollback on a fresh load (removing rules would cancel the prefetch above).
  let rollback = null;
  if (scenario.expect.rollback) {
    await page.goto(`${origin}/?${scenario.query}`);
    await sleep(1500);
    rollback = await page.evaluate(`(() => {
      const own = document.createElement('script');
      own.type = 'speculationrules';
      own.id = 'page-own-rules';
      own.textContent = JSON.stringify({ prefetch: [{ source: 'list', urls: ['/pages/never-visited'] }] });
      document.head.appendChild(own);
      KonvertSpeedBooster.rollback();
      return { konvertTagsAfter: document.querySelectorAll('script[data-konvert-prefetch]').length, pageTagKept: Boolean(document.getElementById('page-own-rules')), status: KonvertSpeedBooster.status };
    })()`);
  }

  await page.close();

  const result = {
    scenario: scenario.name,
    ...state,
    nativeRulesFetched,
    prefetchRequests,
    productPrefetched: prefetchRequests.includes("/products/slow"),
    cartOrAccountPrefetched: prefetchRequests.some((path) => path === "/cart" || path === "/account"),
    productRequests,
    rollback,
    ...nav,
  };
  const expect = scenario.expect;
  const checks = {
    decision: result.reason === expect.reason,
    konvertTags: result.konvertTags === expect.konvertTags,
    nativeTagsKept: expect.nativeTags === undefined || result.nativeTags === expect.nativeTags,
    nativeRulesLoaded: !scenario.query.includes("native=header") || result.nativeRulesFetched,
    productPrefetched: result.productPrefetched === expect.productPrefetched,
    cartAndAccountNeverPrefetched: !result.cartOrAccountPrefetched,
    navigationReusedPrefetch: !expect.productPrefetched || (result.deliveryType === "navigational-prefetch" && result.productRequests === 1),
    rollbackRemovesOnlyKonvert: !expect.rollback || (rollback && rollback.konvertTagsAfter === 0 && rollback.pageTagKept),
  };
  return { ...result, checks, passed: Object.values(checks).every(Boolean) };
}

const only = (process.argv.find((arg) => arg.startsWith("--only=")) ?? "").slice(7);
const { server, log, origin } = await startServer();
const results = {};
let failed = false;
for (const [name, executable] of Object.entries(findBrowsers())) {
  const browser = await launchBrowser(executable, { profileRoot: process.env.LAB_PROFILE_ROOT });
  results[name] = { version: browser.version };
  if (only !== "prefetch") {
    results[name].lazyEmbeds = [await videoRun(browser, origin, false), await videoRun(browser, origin, true)];
  }
  if (only !== "video") {
    results[name].prefetch = [];
    for (const scenario of SCENARIOS) {
      const run = await prefetchRun(browser, origin, log, scenario);
      results[name].prefetch.push(run);
      if (!run.passed) failed = true;
    }
  }
  await browser.close();
}
server.close();
console.log(JSON.stringify(results, null, 1));
for (const [name, result] of Object.entries(results)) {
  for (const run of result.prefetch ?? []) {
    const failures = Object.entries(run.checks).filter(([, ok]) => !ok).map(([check]) => check);
    console.log(`${run.passed ? "PASS" : "FAIL"} ${name}: ${run.scenario}${failures.length ? ` (failed: ${failures.join(", ")})` : ""}`);
  }
}
if (failed) process.exitCode = 1;
