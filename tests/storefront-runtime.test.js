/* eslint-env node */
// The built storefront runtime (extensions/speed-booster/assets) run in an
// isolated VM, exactly as shipped: the core bundle, and the observer bundle
// loaded the way the core loads it.
//
// - Inactive states (missing, invalid or switched-off config): the fake page
//   allows only getElementById(config id) and reading its text; touching
//   anything else throws. So an inactive runtime provably does nothing.
// - Enabled states run on the fake page from tests/helpers/fake-dom.js, which
//   records every change.
//
// Also checked: the bundles are up to date with storefront/src, stay within
// their API limits and size budget, and agree with the Liquid and the server.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { CONFIG_KEY, CONFIG_NAMESPACE } from "../app/services/storefront-config.server.js";
import { toStorefrontConfig } from "../app/services/shop-settings.server.js";
import { validateBrowserReport } from "../app/services/resource-inventory.server.js";
import { buildStorefront } from "../scripts/build-storefront.mjs";
import { CONFIG_ELEMENT_ID } from "../storefront/src/config.js";
import { element, fakeIntersectionObserver, fakePage } from "./helpers/fake-dom.js";

const EXTENSION = new URL("../extensions/speed-booster/", import.meta.url);
const read = (path) => fs.readFileSync(new URL(path, EXTENSION), "utf8");
const CORE = read("assets/konvert-speed-booster.js");
const OBSERVER = read("assets/konvert-speed-booster-observer.js");
const EMBED = read("blocks/speed-booster-embed.liquid");
const RUNTIME_SRC = "https://shop.example/cdn/shop/extensions/abc/speed-booster/assets/konvert-speed-booster.js";
const OBSERVER_SRC = "https://shop.example/cdn/shop/extensions/abc/speed-booster/assets/konvert-speed-booster-observer.js";
const below = { top: 3000, bottom: 3360, width: 640, height: 360 };

const forbidden = (what) => {
  throw new Error(`runtime touched ${what}`);
};

// An inactive page: only the config element can be read.
function runInactive(configText, { throwOnLookup = false } = {}) {
  const configElement =
    configText === null
      ? null
      : new Proxy({}, {
          get: (_, key) => (key === "textContent" ? configText : forbidden(`element.${String(key)}`)),
          set: (_, key) => forbidden(`element.${String(key)} =`),
        });
  const document = new Proxy({}, {
    get: (_, key) =>
      key === "getElementById"
        ? (id) => {
            if (throwOnLookup) throw new Error("blocked");
            assert.equal(id, CONFIG_ELEMENT_ID);
            return configElement;
          }
        : forbidden(`document.${String(key)}`),
    set: (_, key) => forbidden(`document.${String(key)} =`),
  });
  const writes = [];
  const window = new Proxy({ document }, {
    get: (target, key) =>
      key in target ? target[key] : key === "KonvertSpeedBooster" ? undefined : forbidden(`window.${String(key)}`),
    has: (target, key) => key in target,
    set: (target, key, value) => {
      writes.push(String(key));
      target[key] = value;
      return true;
    },
  });
  vm.runInNewContext(CORE, { window, URL });
  assert.deepEqual(writes, ["KonvertSpeedBooster"], "only the status object is set");
  return window.KonvertSpeedBooster;
}

const configText = (overrides = {}, settings = {}) =>
  JSON.stringify({
    ...toStorefrontConfig({ optimizationEnabled: true, excludedScripts: ["cdn.example.com/a.js"], configVersion: 3, ...settings }),
    ...overrides,
  });

// An enabled page with a config, the runtime <script>, and `extra` elements.
// Returns helpers to fire the idle callback and the observer's load event.
function runEnabled(text, { extra = [], url = "https://shop.example/products/a", window = {}, observerSrc = OBSERVER_SRC } = {}) {
  const { FakeObserver, instances } = fakeIntersectionObserver();
  let idle = null;
  const page = fakePage(
    [
      element("script", { type: "application/json", id: CONFIG_ELEMENT_ID }, { text }),
      element("script", { id: "konvert-speed-booster-runtime", src: RUNTIME_SRC, "data-observer-src": observerSrc, defer: "" }),
      ...extra,
    ],
    {
      url,
      window: {
        IntersectionObserver: FakeObserver,
        HTMLScriptElement: { supports: (type) => type === "speculationrules" },
        requestIdleCallback: (callback) => {
          idle = callback;
        },
        setTimeout: () => 0,
        ...window,
      },
    },
  );
  const context = vm.createContext({ window: page.win, URL });
  vm.runInContext(CORE, context);
  return {
    ...page,
    observers: instances,
    api: () => page.win.KonvertSpeedBooster,
    runIdle: () => idle && idle(),
    // Runs the observer bundle and fires the <script> load event, as a browser would.
    loadObserver() {
      const script = page.nodes.find((node) => node.attributes["data-konvert"] === "observer");
      assert.ok(script, "the core requested the observer bundle");
      assert.equal(script.attributes.src, observerSrc);
      vm.runInContext(OBSERVER, context);
      script.dispatch("load");
    },
  };
}

test("missing or unreadable config fails safe and changes nothing", () => {
  const cases = [
    [runInactive(null), "config-missing"],
    [runInactive("null"), "config-missing"],
    [runInactive(""), "config-missing"],
    [runInactive(configText(), { throwOnLookup: true }), "config-unreadable"],
  ];
  for (const [state, reason] of cases) {
    assert.equal(state.status, "inactive");
    assert.equal(state.reason, reason);
    assert.equal(state.mode, "off");
    assert.equal(state.configVersion, null);
  }
});

test("invalid config fails safe and changes nothing", () => {
  for (const text of [
    "{not json", "[]", '"enabled"', "true",
    configText({ schema: 4 }), configText({ schema: undefined }),
    configText({ enabled: "true" }), configText({ enabled: 1 }),
    configText({ version: 0 }), configText({ version: 1.5 }), configText({ version: "3" }),
    configText({ excludedScripts: "cdn.example.com" }), configText({ excludedScripts: [1] }),
    configText({ features: [] }), configText({ features: "all" }),
  ]) {
    const state = runInactive(text);
    assert.equal(state.status, "inactive", `accepted ${text}`);
    assert.equal(state.reason, "config-invalid", `reason for ${text}`);
  }
});

test("the kill switch keeps the runtime inert, even with features on", () => {
  const state = runInactive(configText({ enabled: false }, { lazyEmbedsEnabled: true, prefetchEnabled: true }));
  assert.equal(state.status, "inactive");
  assert.equal(state.reason, "disabled");
  assert.ok(Object.isFrozen(state));
});

test("?konvert=off turns the runtime off for one page view", () => {
  const frame = element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below });
  const page = runEnabled(configText({}, { lazyEmbedsEnabled: true }), { extra: [frame], url: "https://shop.example/?konvert=off" });
  assert.equal(page.api().status, "inactive");
  assert.equal(page.api().reason, "disabled-for-this-page");
  page.runIdle();
  assert.deepEqual(page.doc.changes, []);
});

test("an old (schema 1) config runs in observe-only mode", () => {
  const page = runEnabled(JSON.stringify({ schema: 1, enabled: true, version: 2, excludedScripts: [] }), {
    extra: [element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below })],
  });
  assert.equal(page.api().status, "enabled");
  assert.equal(page.api().mode, "observe");
  assert.deepEqual({ ...page.api().features }, { lazyEmbeds: false, prefetch: false });
  assert.deepEqual(page.doc.changes, [], "no optimization ran");
});

test("observe-only mode loads the observer after idle and changes nothing else", async () => {
  const page = runEnabled(configText(), {
    extra: [
      element("script", { src: "https://www.googletagmanager.com/gtag/js" }),
      element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below }),
    ],
  });
  assert.equal(page.api().getInventory(), null, "nothing observed before idle");
  assert.deepEqual(page.doc.changes, [], "nothing happens before load and idle");

  page.runIdle();
  assert.deepEqual(page.doc.changes, [["appendChild", "script"]], "only the observer bundle is requested");
  page.loadObserver();

  const inventory = await page.api().whenObserved();
  assert.equal(page.api().reason, "observed");
  const gtag = inventory.find((item) => item.url === "https://www.googletagmanager.com/gtag/js");
  assert.equal(gtag.category, "analytics");
  assert.equal(gtag.outcome, "recommendation");
  const video = inventory.find((item) => item.url === "https://www.youtube.com/embed/a");
  assert.equal(video.outcome, "available", "lazy-loading exists but is switched off");
  assert.ok(inventory.every((item) => item.outcome !== "eligible"));
  assert.deepEqual(page.doc.changes, [["appendChild", "script"]], "the scan itself changed nothing");
  assert.equal(JSON.stringify(page.api().getActions()), "[]");
});

test("the browser report is accepted by the server's validation", async () => {
  const page = runEnabled(configText(), { extra: [element("script", { src: "https://cdn.example.com/w.js?token=abc" })] });
  page.runIdle();
  page.loadObserver();
  await page.api().whenObserved();
  const report = page.api().getReport();
  assert.ok(!report.includes("token=abc"), "no query strings in the report");
  const validation = validateBrowserReport(report);
  assert.ok(validation.value, validation.error);
  assert.equal(validation.value.page.host, "shop.example");
});

// A test-only permission for Konvert's own prefetch rules: the server never
// publishes `prefetchUntil` (see the server config test below).
const PERMITTED = () => ({ prefetchUntil: Date.now() + 60_000 });
const prefetchActions = (page) =>
  // `at` (a timestamp) is left out so decisions can be compared.
  JSON.parse(JSON.stringify(page.api().getActions().filter((action) => action.action === "prefetch"), (key, value) => (key === "at" ? undefined : value)));

test("enabled features run: lazy embeds at once, prefetch decided after idle", async () => {
  const frame = element("iframe", { src: "https://www.youtube.com/embed/a", title: "Video" }, { rect: below });
  const page = runEnabled(configText(PERMITTED(), { lazyEmbedsEnabled: true, prefetchEnabled: true }), { extra: [frame] });

  assert.deepEqual(page.doc.changes, [["replaceChild", "iframe"]], "the embed is held at once");
  page.runIdle();
  const prefetch = page.nodes.find((node) => node.attributes.type === "speculationrules");
  assert.ok(prefetch, "with permission, speculation rules are installed after idle");
  page.loadObserver();
  const inventory = await page.api().whenObserved();
  const video = inventory.find((item) => item.url === "https://www.youtube.com/embed/a");
  assert.equal(video.loading, "lazy (Konvert)");
  // Arrays from the VM have another Array prototype: compare as JSON.
  assert.equal(
    JSON.stringify(page.api().getActions().map((action) => `${action.action}:${action.event}`)),
    JSON.stringify(["lazy-load:held", "prefetch:installed"]),
  );
});

test("prefetch defers to Shopify's native rules unless explicitly permitted", () => {
  const settings = { prefetchEnabled: true };
  // The server's own config: no permission, so header rules are assumed.
  const assumed = runEnabled(configText({}, settings));
  assumed.runIdle();
  assert.deepEqual(prefetchActions(assumed), [{ action: "prefetch", event: "skipped", reason: "native-prefetch-assumed" }]);
  assert.equal(assumed.nodes.some((node) => node.attributes.type === "speculationrules"), false);

  // Shopify's empty {} tag (its real rules come in a header): never ignored.
  const native = element("script", { type: "speculationrules" }, { text: "{}" });
  const withTag = runEnabled(configText(PERMITTED(), settings), { extra: [native] });
  withTag.runIdle();
  assert.deepEqual(prefetchActions(withTag), [{ action: "prefetch", event: "skipped", reason: "page-has-speculation-rules" }]);
  assert.equal(withTag.nodes.filter((node) => node.attributes.type === "speculationrules").length, 1, "no duplicate rules");
  assert.equal(native.textContent, "{}", "the native tag is untouched");

  // An expired permission defers again.
  const expired = runEnabled(configText({ prefetchUntil: Date.now() - 1 }, settings));
  expired.runIdle();
  assert.equal(prefetchActions(expired)[0].reason, "native-prefetch-assumed");

  // Unsupported browsers are still reported as such first.
  const old = runEnabled(configText(PERMITTED(), settings), { window: { HTMLScriptElement: { supports: () => false } } });
  old.runIdle();
  assert.equal(prefetchActions(old)[0].reason, "speculation-rules-unsupported");
});

test("rollback removes only Konvert's own rules", () => {
  const page = runEnabled(configText(PERMITTED(), { prefetchEnabled: true }));
  page.runIdle();
  const native = element("script", { type: "speculationrules" }, { text: "{}" });
  page.doc.head.appendChild(native); // added by the page later
  page.api().rollback();
  const left = page.nodes.filter((node) => node.attributes.type === "speculationrules");
  assert.deepEqual(left, [native]);
});

test("the server never publishes a prefetch permission", () => {
  for (const settings of [{}, { prefetchEnabled: true }, { prefetchEnabled: true, optimizationEnabled: true }]) {
    const config = toStorefrontConfig({ optimizationEnabled: true, excludedScripts: [], configVersion: 1, ...settings });
    assert.equal("prefetchUntil" in config, false);
  }
});

test("merchant exclusions stop lazy loading", () => {
  const frame = element("iframe", { src: "https://www.youtube.com/embed/keep" }, { rect: below });
  const page = runEnabled(configText({ excludedScripts: ["youtube.com/embed/keep"] }, { lazyEmbedsEnabled: true }), { extra: [frame] });
  assert.deepEqual(page.doc.changes, []);
});

test("rollback() undoes every change immediately", () => {
  const frame = element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below });
  const page = runEnabled(configText(PERMITTED(), { lazyEmbedsEnabled: true, prefetchEnabled: true }), { extra: [frame] });
  page.runIdle();
  page.api().rollback();
  const placeholder = page.nodes.find((node) => node.tagName === "IFRAME");
  assert.equal(placeholder.getAttribute("src"), "https://www.youtube.com/embed/a");
  assert.equal(page.nodes.some((node) => node.attributes.type === "speculationrules"), false);
  assert.equal(page.api().status, "inactive");
  assert.equal(page.api().reason, "rolled-back");
});

test("an error inside an optimization disables the runtime and rolls back", async () => {
  const page = runEnabled(configText({}, { lazyEmbedsEnabled: true, prefetchEnabled: true }), {
    extra: [element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below })],
    window: {
      IntersectionObserver: class {
        constructor() {
          throw new Error("broken browser");
        }
      },
    },
  });
  assert.equal(page.api().status, "error");
  assert.equal(page.api().reason, "error-in-lazy-embeds");
  page.runIdle();
  assert.deepEqual(page.doc.changes, [], "nothing else runs after an error");
  assert.equal(await page.api().whenObserved(), null);
});

test("the observer is only loaded from the runtime's own host", async () => {
  const page = runEnabled(configText(), { observerSrc: "https://evil.example/observer.js" });
  page.runIdle();
  assert.deepEqual(page.doc.changes, [], "no script from another host");
  assert.equal(page.api().reason, "observer-unavailable");
  assert.equal(await page.api().whenObserved(), null);
});

test("a second copy of the runtime does nothing", () => {
  const existing = Object.freeze({ status: "inactive" });
  const window = new Proxy({ KonvertSpeedBooster: existing }, {
    get: (target, key) => (key in target ? target[key] : forbidden(`window.${String(key)}`)),
    set: () => forbidden("window write"),
  });
  vm.runInNewContext(CORE, { window, URL });
  assert.equal(window.KonvertSpeedBooster, existing);
});

test("the shipped bundles are up to date with storefront/src", async () => {
  const built = await buildStorefront();
  const normalise = (text) => text.replace(/\r\n/g, "\n");
  assert.equal(normalise(CORE), normalise(built["konvert-speed-booster.js"]), "run npm run build:storefront");
  assert.equal(normalise(OBSERVER), normalise(built["konvert-speed-booster-observer.js"]), "run npm run build:storefront");
});

test("the core stays within Shopify's 10 KB guidance for app JavaScript", () => {
  assert.ok(Buffer.byteLength(CORE) < 10_000, `core is ${Buffer.byteLength(CORE)} bytes`);
});

test("the bundles never use network, storage or page-rewriting APIs", () => {
  const banned = ["fetch(", "XMLHttpRequest", "sendBeacon", "localStorage", "sessionStorage", ".cookie", "eval(", "Function(", "console.", "document.write", "innerHTML", "outerHTML", "insertAdjacentHTML", "MutationObserver", "history.pushState"];
  for (const api of banned) {
    assert.ok(!CORE.includes(api), `core uses ${api}`);
    assert.ok(!OBSERVER.includes(api), `observer uses ${api}`);
  }
  // The observer only reads the page. Its one exception (T-29) is adding
  // the real-user monitoring <script> when that setting is on and the page
  // view is sampled (rum-loader.js): one createElement, one setAttribute and
  // one appendChild, nothing else. Behaviour is checked in
  // storefront-rum.test.js.
  const count = (api) => OBSERVER.split(api).length - 1;
  for (const api of ["insertBefore", "replaceChild", "removeChild", "removeAttribute"]) {
    assert.equal(count(api), 0, `observer uses ${api}`);
  }
  for (const api of ["createElement", "appendChild", "setAttribute"]) {
    assert.equal(count(api), 1, `observer uses ${api} ${count(api)} times`);
  }
  assert.ok(OBSERVER.includes('createElement("script")'));
});

test("the embed, runtime and server agree on names and format", () => {
  assert.ok(EMBED.includes(`id="${CONFIG_ELEMENT_ID}"`));
  assert.ok(CORE.includes(`"${CONFIG_ELEMENT_ID}"`));
  assert.ok(EMBED.includes(`app.metafields.${CONFIG_NAMESPACE}.${CONFIG_KEY}.value | json`));
  assert.ok(EMBED.includes("'konvert-speed-booster.js' | asset_url"));
  assert.ok(EMBED.includes("data-observer-src=\"{{ 'konvert-speed-booster-observer.js' | asset_url }}\""));
  assert.ok(EMBED.includes('id="konvert-speed-booster-runtime"'));
});

test("the embed's schema is a valid head app embed", () => {
  const schema = JSON.parse(EMBED.match(/{% schema %}([\s\S]*?){% endschema %}/)[1]);
  assert.equal(schema.target, "head");
  assert.ok(schema.name.length < 25, "Shopify limits block names to 25 characters");
  assert.ok(/<script[^>]+konvert-speed-booster-runtime[^>]+defer><\/script>/.test(EMBED), "the runtime never blocks parsing");
});
