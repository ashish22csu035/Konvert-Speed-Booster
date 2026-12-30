/* eslint-env node */
/**
 * @file Phase 3 browser validation on real Shopify storefronts.
 *
 * Simulates the app embed on public theme demo stores: DevTools request
 * interception inserts the config element and the runtime <script> before
 * </head> of each page (as Shopify does for an enabled head app embed) and
 * serves the built bundles from the store's own domain under
 * /cdn/shop/extensions/konvert-lab/assets/ (as Shopify's CDN would). Nothing
 * is installed on or changed in any store; everything happens in a throwaway
 * headless browser profile.
 *
 * For each store and browser, a baseline run (no Konvert) and a run with all
 * features on are compared: page errors, the runtime's state, its own cost
 * (synchronous core time, observer scan time, long tasks) and, on the stores
 * in INTERACTION_STORES, variant selection, add to cart, navigation, search
 * and the login page.
 *
 * Run: node tools/browser-lab/runtime-lab.mjs [--json]
 */
import fs from "node:fs";
import { findBrowsers, launchBrowser, sleep } from "./cdp.mjs";

const ASSETS = new URL("../../extensions/speed-booster/assets/", import.meta.url);
const CORE = fs.readFileSync(new URL("konvert-speed-booster.js", ASSETS), "utf8");
const OBSERVER = fs.readFileSync(new URL("konvert-speed-booster-observer.js", ASSETS), "utf8");
const LAB_PATH = "/cdn/shop/extensions/konvert-lab/assets/";

export const STORES = {
  "Dawn (Shopify)": "https://theme-dawn-demo.myshopify.com",
  "Craft (Shopify)": "https://theme-craft-demo.myshopify.com",
  "Sense (Shopify)": "https://theme-sense-demo.myshopify.com",
  "Refresh (Shopify)": "https://theme-refresh-demo.myshopify.com",
  "Impulse (Archetype, commercial)": "https://impulse-theme-fashion.myshopify.com",
  "Prestige (Maestrooo, commercial)": "https://prestige-theme-allure.myshopify.com",
};
const INTERACTION_STORES = ["Dawn (Shopify)", "Impulse (Archetype, commercial)"];

const CONFIG = JSON.stringify({ schema: 2, enabled: true, version: 1, excludedScripts: [], features: { lazyEmbeds: true, prefetch: true } });
// Marks around the core's synchronous run, inserted after its "use strict".
const MEASURED_CORE = CORE.replace('"use strict";', '"use strict";performance.mark("ksb-core-start");') + ';performance.mark("ksb-core-end");';

const embedHtml = (origin) =>
  `<script type="application/json" id="konvert-speed-booster-config">${CONFIG}</script>` +
  `<script src="${origin}${LAB_PATH}konvert-speed-booster.js" id="konvert-speed-booster-runtime" data-observer-src="${origin}${LAB_PATH}konvert-speed-booster-observer.js" defer></script>`;

const toBase64 = (text) => Buffer.from(text, "utf8").toString("base64");

/** Intercepts documents (to add the embed) and the lab asset URLs. */
async function simulateEmbed(page) {
  page.on("Fetch.requestPaused", async (event) => {
    const { requestId, request, responseStatusCode, responseHeaders, resourceType } = event;
    try {
      if (request.url.includes(LAB_PATH)) {
        const body = request.url.endsWith("konvert-speed-booster.js") ? MEASURED_CORE : OBSERVER;
        await page.call("Fetch.fulfillRequest", {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: "content-type", value: "application/javascript" }],
          body: toBase64(body),
        });
        return;
      }
      if (resourceType === "Document" && responseStatusCode === 200) {
        const { body, base64Encoded } = await page.call("Fetch.getResponseBody", { requestId });
        const html = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
        const origin = new URL(request.url).origin;
        const patched = html.includes("</head>") ? html.replace("</head>", `${embedHtml(origin)}</head>`) : html;
        const headers = (responseHeaders || []).filter((header) => !/^(content-encoding|content-length)$/i.test(header.name));
        await page.call("Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: headers, body: toBase64(patched) });
        return;
      }
      await page.call("Fetch.continueRequest", { requestId });
    } catch {
      await page.call("Fetch.continueRequest", { requestId }).catch(() => {});
    }
  });
  await page.call("Fetch.enable", {
    patterns: [
      { urlPattern: "*", resourceType: "Document", requestStage: "Response" },
      { urlPattern: `*${LAB_PATH}*`, requestStage: "Request" },
    ],
  });
}

function trackErrors(page) {
  const errors = [];
  page.on("Runtime.exceptionThrown", ({ exceptionDetails }) =>
    errors.push((exceptionDetails.exception?.description ?? exceptionDetails.text ?? "").split("\n")[0].slice(0, 160)),
  );
  return errors;
}

const STATE = `(async () => {
  const k = window.KonvertSpeedBooster;
  if (!k) return { present: false };
  const inventory = await Promise.race([k.whenObserved(), new Promise((r) => setTimeout(() => r(null), 8000))]);
  const report = k.getReport && k.getReport();
  const core = performance.getEntriesByName("ksb-core-start")[0] && performance.measure("ksb-core", "ksb-core-start", "ksb-core-end");
  const outcomes = {};
  (inventory || []).forEach((item) => { outcomes[item.outcome] = (outcomes[item.outcome] || 0) + 1; });
  return {
    present: true,
    status: k.status,
    reason: k.reason,
    resources: inventory ? inventory.length : null,
    outcomes,
    actions: k.getActions().map((a) => a.action + ":" + a.event + (a.reason ? "(" + a.reason + ")" : "")),
    coreMs: core ? Math.round(core.duration * 100) / 100 : null,
    scanMs: report ? JSON.parse(report).summary.scanMs : null,
    reportBytes: report ? report.length : null,
    speculationRules: [...document.querySelectorAll('script[type="speculationrules"]')].map((s) => (s.hasAttribute("data-konvert-prefetch") ? "konvert:" : "page:") + s.textContent.replace(/\\s+/g, "").slice(0, 400)),
  };
})()`;

const LONG_TASKS = `new Promise((resolve) => {
  const tasks = [];
  try {
    const observer = new PerformanceObserver((list) => tasks.push(...list.getEntries()));
    observer.observe({ type: "longtask", buffered: true });
    setTimeout(() => { observer.disconnect(); resolve({ count: tasks.length, totalMs: Math.round(tasks.reduce((sum, task) => sum + task.duration, 0)) }); }, 50);
  } catch { resolve(null); }
})`;

async function loadPage(browser, url, { embed }) {
  const page = await browser.newPage();
  const errors = trackErrors(page);
  await page.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  if (embed) await simulateEmbed(page);
  await page.goto(url, { timeout: 45_000 });
  await sleep(1500);
  return { page, errors };
}

// Generic Shopify interactions, using the standard product form.
const INTERACT = {
  variant: `(() => {
    const form = document.querySelector('form[action*="/cart/add"]');
    const id = form && form.querySelector('[name="id"]');
    if (!id) return { ok: null, note: "no product form" };
    const before = id.value;
    const radios = [...document.querySelectorAll('variant-selects input[type=radio], variant-radios input[type=radio], .variant-input-wrap input[type=radio], [class*="variant"] input[type=radio]')].filter((r) => !r.checked && !r.disabled);
    if (!radios.length) return { ok: null, note: "no variant picker" };
    radios[0].click();
    return new Promise((resolve) => setTimeout(() => resolve({ ok: id.value !== before, before, after: id.value }), 1500));
  })()`,
  addToCart: `(async () => {
    const before = (await (await fetch('/cart.js')).json()).item_count;
    const button = [...document.querySelectorAll('form[action*="/cart/add"] [type="submit"], form[action*="/cart/add"] button[name="add"]')].find((b) => b.offsetParent !== null && !b.disabled);
    if (!button) return { ok: null, note: "no enabled add-to-cart button" };
    button.click();
    await new Promise((r) => setTimeout(r, 3500));
    const after = (await (await fetch('/cart.js')).json()).item_count;
    return { ok: after > before, before, after };
  })()`,
};

async function interactions(browser, origin, embed) {
  const results = {};
  const home = await loadPage(browser, `${origin}/`, { embed });
  const productUrls = await home.page.evaluate(`[...new Set([...document.querySelectorAll('a[href*="/products/"]')].map((a) => a.href.split('?')[0]))].slice(0, 3)`);
  const collectionUrl = await home.page.evaluate(`([...document.querySelectorAll('a[href*="/collections/"]')].find((a) => !/\\/collections\\/all$/.test(a.pathname)) || {}).href || null`);
  await home.page.close();

  // Up to three products, until one can be added to the cart (some are sold out).
  for (const productUrl of productUrls) {
    const product = await loadPage(browser, productUrl, { embed });
    results.variant = await product.page.evaluate(INTERACT.variant).catch((error) => ({ ok: false, note: error.message.slice(0, 80) }));
    results.addToCart = await product.page.evaluate(INTERACT.addToCart).catch((error) => ({ ok: false, note: error.message.slice(0, 80) }));
    results.productErrors = product.errors.slice(0, 5);
    await product.page.close();
    if (results.addToCart.ok !== null) break;
  }
  if (collectionUrl) {
    const collection = await loadPage(browser, collectionUrl, { embed });
    results.navigation = { ok: (await collection.page.evaluate("document.querySelectorAll('a[href*=\"/products/\"]').length")) > 0 };
    await collection.page.close();
  }
  const search = await loadPage(browser, `${origin}/search?q=a&type=product`, { embed });
  results.search = { ok: (await search.page.evaluate("document.querySelectorAll('a[href*=\"/products/\"]').length")) > 0 };
  await search.page.close();
  const login = await loadPage(browser, `${origin}/account/login`, { embed });
  results.login = { ok: await login.page.evaluate("!!document.querySelector('form[action*=\"/account/login\"], form[action*=\"login\"], input[type=email], a[href*=\"shopify.com/authentication\"], a[href*=\"/customer_authentication\"]')"), url: await login.page.evaluate("location.pathname + (location.hostname.includes('shopify.com') ? ' (' + location.hostname + ')' : '')") };
  await login.page.close();
  return results;
}

async function run() {
  const results = {};
  for (const [browserName, executable] of Object.entries(findBrowsers())) {
    const browser = await launchBrowser(executable, { profileRoot: process.env.LAB_PROFILE_ROOT });
    results[browserName] = { version: browser.version, stores: {} };
    for (const [store, origin] of Object.entries(STORES)) {
      const entry = {};
      try {
        const baseline = await loadPage(browser, `${origin}/`, { embed: false });
        entry.baselineErrors = baseline.errors.slice(0, 5);
        entry.baselineLongTasks = await baseline.page.evaluate(LONG_TASKS);
        await baseline.page.close();

        const withRuntime = await loadPage(browser, `${origin}/`, { embed: true });
        entry.runtime = await withRuntime.page.evaluate(STATE);
        entry.runtimeErrors = withRuntime.errors.slice(0, 5);
        entry.runtimeLongTasks = await withRuntime.page.evaluate(LONG_TASKS);
        entry.newErrors = withRuntime.errors.filter((error) => !baseline.errors.includes(error));
        await withRuntime.page.close();

        if (INTERACTION_STORES.includes(store)) {
          entry.interactionsBaseline = await interactions(browser, origin, false);
          entry.interactionsRuntime = await interactions(browser, origin, true);
        }
      } catch (error) {
        entry.labError = error.message.slice(0, 200);
      }
      results[browserName].stores[store] = entry;
    }
    await browser.close();
  }
  return results;
}

const results = await run();
console.log(JSON.stringify(results, null, process.argv.includes("--json") ? 2 : 1));
