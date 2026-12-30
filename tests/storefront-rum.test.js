// T-29: the storefront side of real-user monitoring — when the RUM script is
// loaded (rum-loader.js, observer bundle) and what it sends (rum.js) — with
// minimal fake browser objects.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { startRumLoader, validateRumConfig } from "../storefront/src/rum-loader.js";
import { deviceClass, pageTypeFromTemplate, RUM_ENDPOINT, startRum } from "../storefront/src/rum.js";

const CDN = "https://shop.example/cdn/shop/extensions/abc/speed-booster/assets/";
const RUM_BUNDLE = fs.readFileSync(new URL("../extensions/speed-booster/assets/konvert-rum.js", import.meta.url), "utf8");

function fakeWindow({ runtimeSrc = `${CDN}konvert-speed-booster.js`, rumSrc = `${CDN}konvert-rum.js`, pageType = "product", saveData = false, wide = false } = {}) {
  const appended = [];
  const listeners = {};
  const beacons = [];
  const runtime = {
    getAttribute: (name) => ({ src: runtimeSrc, "data-rum-src": rumSrc, "data-page-type": pageType })[name] ?? null,
  };
  const doc = {
    visibilityState: "visible",
    getElementById: (id) => (id === "konvert-speed-booster-runtime" ? runtime : null),
    querySelector: () => null,
    createElement: (tag) => {
      const attributes = {};
      return { tag, attributes, setAttribute: (key, value) => { attributes[key] = value; } };
    },
    head: { appendChild: (node) => appended.push(node) },
  };
  const win = {
    document: doc,
    location: { href: "https://shop.example/products/secret-product?ref=email&token=abc" },
    navigator: {
      connection: { saveData },
      sendBeacon: (url, blob) => {
        beacons.push({ url, blob });
        return true;
      },
    },
    matchMedia: (query) => ({ matches: query.includes("max-width") ? !wide : false }),
    addEventListener: (type, fn) => {
      (listeners[type] ??= []).push(fn);
    },
    Blob: class {
      constructor(parts, options) {
        this.text = parts.join("");
        this.type = options.type;
      }
    },
  };
  return { win, appended, listeners, beacons };
}

test("RUM config: only an explicit enabled flag with a rate in (0, 100]", () => {
  assert.deepEqual(validateRumConfig({ enabled: true, sampleRate: 10 }), { sampleRate: 10 });
  for (const raw of [undefined, null, {}, { enabled: "true", sampleRate: 10 }, { enabled: true }, { enabled: true, sampleRate: 0 }, { enabled: true, sampleRate: 101 }, { enabled: true, sampleRate: "10" }]) {
    assert.equal(validateRumConfig(raw), null, JSON.stringify(raw));
  }
});

test("RUM off (default) or invalid: nothing is added to the page", () => {
  const { win, appended } = fakeWindow();
  assert.equal(startRumLoader(win, undefined), "off");
  assert.equal(startRumLoader(win, { enabled: false, sampleRate: 100 }), "off");
  assert.equal(appended.length, 0);
});

test("sampling: the script loads only for the sampled share of page views", () => {
  const { win, appended } = fakeWindow();
  assert.equal(startRumLoader(win, { enabled: true, sampleRate: 10 }, () => 0.5), "not-sampled");
  assert.equal(appended.length, 0);
  assert.equal(startRumLoader(win, { enabled: true, sampleRate: 10 }, () => 0.05), "loading");
  assert.equal(appended.length, 1);
  assert.equal(appended[0].src, `${CDN}konvert-rum.js`);
  assert.equal(appended[0].async, true);
  assert.equal(appended[0].attributes["data-konvert"], "rum");
});

test("data saver and foreign script hosts are respected", () => {
  assert.equal(startRumLoader(fakeWindow({ saveData: true }).win, { enabled: true, sampleRate: 100 }, () => 0), "data-saver");
  const foreign = fakeWindow({ rumSrc: "https://evil.example/konvert-rum.js" });
  assert.equal(startRumLoader(foreign.win, { enabled: true, sampleRate: 100 }, () => 0), "unavailable");
  assert.equal(foreign.appended.length, 0);
});

test("the loader never throws", () => {
  const broken = { document: null };
  assert.equal(startRumLoader(broken, { enabled: true, sampleRate: 100 }, () => 0), "error");
});

test("page types come only from known template names", () => {
  assert.equal(pageTypeFromTemplate("index"), "home");
  assert.equal(pageTypeFromTemplate("product"), "product");
  assert.equal(pageTypeFromTemplate("list-collections"), "collection");
  assert.equal(pageTypeFromTemplate("customers/account"), "other");
  assert.equal(pageTypeFromTemplate("<script>"), "other");
  assert.equal(pageTypeFromTemplate(null), "other");
});

test("device class follows the viewport width", () => {
  assert.equal(deviceClass(fakeWindow().win), "mobile");
  assert.equal(deviceClass(fakeWindow({ wide: true }).win), "desktop");
});

test("sends page type, device and metric values only, once hidden, to the App Proxy", () => {
  const { win, listeners, beacons } = fakeWindow();
  const reporters = {};
  const metrics = Object.fromEntries(["LCP", "INP", "CLS", "FCP", "TTFB"].map((name) => [name, (report) => { reporters[name] = report; }]));
  startRum(win, { metrics });
  reporters.LCP({ name: "LCP", value: 2345.6789 });
  reporters.CLS({ name: "CLS", value: 0.0512 });
  reporters.TTFB({ name: "TTFB", value: Number.NaN });
  assert.equal(beacons.length, 0, "nothing is sent while the page is visible");

  win.document.visibilityState = "hidden";
  listeners.visibilitychange.forEach((fn) => fn());
  assert.equal(beacons.length, 1);
  assert.equal(beacons[0].url, RUM_ENDPOINT);
  assert.equal(beacons[0].url, "/apps/konvert/rum");
  const body = JSON.parse(beacons[0].blob.text);
  assert.deepEqual(body, { v: 1, page: "product", device: "mobile", metrics: { LCP: 2345.679, CLS: 0.051 } });
  assert.equal(beacons[0].blob.text.includes("secret-product"), false, "no URL");
  assert.equal(beacons[0].blob.text.includes("token"), false, "no query string");

  // A late metric is sent once; already-sent metrics are not repeated.
  reporters.INP({ name: "INP", value: 180 });
  reporters.LCP({ name: "LCP", value: 9999 });
  listeners.pagehide.forEach((fn) => fn());
  assert.equal(beacons.length, 2);
  assert.deepEqual(JSON.parse(beacons[1].blob.text).metrics, { INP: 180 });
  listeners.pagehide.forEach((fn) => fn());
  assert.equal(beacons.length, 2, "nothing new, nothing sent");
});

test("the RUM bundle reads no storage, cookies or page address and writes nothing to the page", () => {
  for (const api of ["localStorage", "sessionStorage", ".cookie", "location.href", "location.search", "innerHTML", "document.write", "eval("]) {
    assert.equal(RUM_BUNDLE.includes(api), false, `RUM bundle uses ${api}`);
  }
  assert.ok(RUM_BUNDLE.includes('"/apps/konvert/rum"'));
});
