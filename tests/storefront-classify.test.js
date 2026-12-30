/* eslint-env node */
// Classification (T-21) and the rules engine (T-25): pure functions shared by
// the storefront runtime and the server. The safety rules tested here are the
// heart of Phase 3: nothing critical, excluded or unknown may ever become
// eligible for an automatic change.
import test from "node:test";
import assert from "node:assert/strict";
import { classifyResource } from "../storefront/src/classify.js";
import { evaluateResource, RULES } from "../storefront/src/rules.js";
import { matchExclusion } from "../storefront/src/exclusions.js";
import { normalizeResourceUrl, hostMatches } from "../storefront/src/urls.js";
import { videoEmbedVendor } from "../storefront/src/video-hosts.js";

const STORE = "shop.example";
const context = { storeHosts: [STORE, "shop-example.myshopify.com"] };

function resource(url, kind, extra = {}) {
  const normalised = normalizeResourceUrl(url, `https://${STORE}/`);
  return { ...normalised, kind, loading: null, ...extra };
}
const classify = (url, kind, extra) => classifyResource(resource(url, kind, extra), context);
const decide = (url, kind, extra = {}, ctx = {}) => {
  const item = resource(url, kind, extra);
  return evaluateResource(item, classifyResource(item, context), ctx);
};

test("URLs are normalised without query strings or fragments", () => {
  const url = normalizeResourceUrl("//cdn.shopify.com/s/files/1/x.js?v=123&email=a@b.c#frag", "https://shop.example/");
  assert.equal(url.url, "https://cdn.shopify.com/s/files/1/x.js");
  assert.equal(url.extension, "js");
  for (const value of ["data:image/png;base64,xx", "javascript:alert(1)", "blob:https://x/y", "", null, 42]) {
    assert.equal(normalizeResourceUrl(value, "https://shop.example/"), null);
  }
});

test("hosts match exactly or as subdomains only", () => {
  assert.equal(hostMatches("www.youtube.com", "youtube.com"), true);
  assert.equal(hostMatches("youtube.com", "youtube.com"), true);
  assert.equal(hostMatches("notyoutube.com", "youtube.com"), false);
  assert.equal(hostMatches("youtube.com.evil.example", "youtube.com"), false);
});

test("a vendor name elsewhere in the URL does not count", () => {
  for (const url of [
    "https://evil.example/www.youtube.com/embed/x",
    "https://youtube.com.evil.example/embed/x",
    "https://evil.example/embed/x?host=youtube.com",
  ]) {
    const c = classify(url, "iframe");
    assert.notEqual(c.vendorId, "youtube", url);
    assert.equal(c.risk, "unknown", url);
    assert.equal(videoEmbedVendor(resource(url, "iframe")), null, url);
  }
  const fakeAnalytics = classify("https://cdn.example/googletagmanager.com/gtag.js", "script");
  assert.equal(fakeAnalytics.vendorId, null);
  assert.equal(fakeAnalytics.risk, "unknown");
});

test("Shopify-hosted files are classified by path", () => {
  const cases = [
    [`https://${STORE}/cdn/shop/t/12/assets/global.js`, "script", "theme", "first", "critical"],
    [`https://${STORE}/cdn/shop/t/12/compiled_assets/scripts.js`, "script", "theme", "first", "critical"],
    [`https://${STORE}/cdn/shop/t/12/assets/base.css`, "stylesheet", "theme", "first", "critical"],
    [`https://${STORE}/cdn/shop/files/hero.jpg`, "image", "images", "first", "investigate"],
    [`https://${STORE}/cdn/shop/videos/c/vp/abc/abc.HD-1080p.mp4`, "video", "video", "first", "investigate"],
    [`https://${STORE}/cdn/shopifycloud/portable-wallets/latest/accelerated-checkout-backwards-compat.css`, "stylesheet", "payment", "shopify", "critical"],
    [`https://${STORE}/cdn/shopifycloud/consent-tracking-api/v0.1/consent-tracking-api.js`, "script", "consent", "shopify", "critical"],
    [`https://${STORE}/cdn/shopifycloud/privacy-banner/storefront-banner.js`, "script", "consent", "shopify", "critical"],
    [`https://${STORE}/cdn/wpm/b1234w.js`, "script", "shopify-core", "shopify", "critical"],
    [`https://${STORE}/checkouts/internal/preloads.js`, "script", "checkout", "shopify", "critical"],
    [`https://${STORE}/cart.js`, "request", "cart", "first", "critical"],
    [`https://${STORE}/products/shirt.js`, "request", "product", "first", "critical"],
    ["https://cdn.shopify.com/shopifycloud/shop-js/modules/v2/client.js", "script", "payment", "shopify", "critical"],
    ["https://cdn.shopify.com/extensions/0123/reviews-app/assets/widget.js", "script", "app", "third", "investigate"],
    ["https://fonts.shopifycdn.com/inter/inter_n4.woff2", "font", "fonts", "shopify", "investigate"],
  ];
  for (const [url, kind, category, party, risk] of cases) {
    const c = classify(url, kind);
    assert.equal(c.category, category, url);
    assert.equal(c.party, party, url);
    assert.equal(c.risk, risk, url);
    assert.ok(c.confidence >= 80, `${url} confidence ${c.confidence}`);
    assert.ok(c.reason.length > 10);
  }
});

test("Konvert's own runtime is protected", () => {
  const c = classify("https://cdn.shopify.com/extensions/abc/speed-booster/assets/konvert-speed-booster.js", "script");
  assert.equal(c.vendorId, "konvert");
  assert.equal(c.risk, "critical");
});

test("known third parties get a vendor, category and risk", () => {
  const cases = [
    ["https://www.googletagmanager.com/gtag/js", "script", "analytics", "investigate"],
    ["https://connect.facebook.net/en_US/fbevents.js", "script", "advertising", "investigate"],
    ["https://static.klaviyo.com/onsite/js/klaviyo.js", "script", "marketing", "investigate"],
    ["https://cdn.judge.me/widget_preloader.js", "script", "reviews", "investigate"],
    ["https://widget.intercom.io/widget/abc", "script", "chat", "investigate"],
    ["https://cdn.cookielaw.org/scripttemplates/otSDKStub.js", "script", "consent", "critical"],
    ["https://js.stripe.com/v3/", "script", "payment", "critical"],
    ["https://www.paypal.com/sdk/js", "script", "payment", "critical"],
    ["https://js.hcaptcha.com/1/api.js", "script", "customer-account", "critical"],
    ["https://www.google.com/recaptcha/api.js", "script", "customer-account", "critical"],
    ["https://fonts.gstatic.com/s/inter/v1/a.woff2", "font", "fonts", "investigate"],
    ["https://www.youtube.com/embed/abc", "iframe", "video", "safe-candidate"],
    ["https://player.vimeo.com/video/123", "iframe", "video", "safe-candidate"],
  ];
  for (const [url, kind, category, risk] of cases) {
    const c = classify(url, kind);
    assert.equal(c.category, category, url);
    assert.equal(c.risk, risk, url);
    assert.equal(c.confidence, 90, url);
  }
  // www.google.com outside /recaptcha/ is not reCAPTCHA.
  assert.equal(classify("https://www.google.com/maps/embed", "iframe").vendorId, null);
});

test("unknown resources are observe-only with low confidence", () => {
  const c = classify("https://widgets.unknown-vendor.example/w.js", "script");
  assert.equal(c.risk, "unknown");
  assert.equal(c.party, "third");
  assert.ok(c.confidence < 50);
  const d = decide("https://widgets.unknown-vendor.example/w.js", "script", { loading: "blocking" });
  assert.equal(d.outcome, "observe");
  assert.equal(d.action, "observe");
});

test("critical resources are always protected, whatever their loading", () => {
  for (const [url, kind] of [
    [`https://${STORE}/cdn/shop/t/1/assets/product-form.js`, "script"],
    ["https://js.stripe.com/v3/", "script"],
    [`https://${STORE}/cdn/shopifycloud/privacy-banner/storefront-banner.js`, "script"],
  ]) {
    const d = decide(url, kind, { loading: "blocking" }, { features: { lazyEmbeds: true, prefetch: true } });
    assert.equal(d.outcome, "protected", url);
    assert.equal(d.action, "exclude", url);
  }
});

test("merchant exclusions outrank every rule", () => {
  const exclusions = ["https://www.youtube.com/embed/keep", "CDN.EXAMPLE.COM/widget.js"];
  const d = decide("https://www.youtube.com/embed/keep", "iframe", { loading: "eager" }, { exclusions, features: { lazyEmbeds: true } });
  assert.equal(d.outcome, "excluded");
  assert.equal(decide("https://cdn.example.com/widget.js", "script", {}, { exclusions }).outcome, "excluded");
  // Exclusions also protect critical files (reported as excluded).
  assert.equal(decide("https://js.stripe.com/v3/", "script", {}, { exclusions: ["js.stripe.com"] }).outcome, "excluded");
  assert.equal(matchExclusion("https://a.example/x.js", ["", "  "]), null);
});

test("video embeds are eligible only with the feature on and when they load with the page", () => {
  const url = "https://www.youtube.com/embed/abc";
  assert.equal(decide(url, "iframe", { loading: "eager" }, { features: { lazyEmbeds: true } }).outcome, "eligible");
  assert.equal(decide(url, "iframe", { loading: "eager" }, { features: { lazyEmbeds: false } }).outcome, "available");
  assert.equal(decide(url, "iframe", { loading: "eager" }, {}).outcome, "available");
  // Already lazy, or inside a <template>: the theme handles it.
  assert.equal(decide(url, "iframe", { loading: "lazy" }, { features: { lazyEmbeds: true } }).outcome, "observe");
  assert.equal(decide(url, "iframe", { loading: "on demand (template)" }, { features: { lazyEmbeds: true } }).outcome, "observe");
  // A YouTube page that is not the player is not a candidate.
  assert.notEqual(decide("https://www.youtube.com/watch", "iframe", { loading: "eager" }, { features: { lazyEmbeds: true } }).outcome, "eligible");
});

test("blocking third-party scripts get a deferral recommendation, never an automatic deferral", () => {
  const d = decide("https://www.googletagmanager.com/gtag/js", "script", { loading: "blocking" }, { features: { lazyEmbeds: true, prefetch: true } });
  assert.equal(d.action, "defer");
  assert.equal(d.outcome, "recommendation");
  assert.match(d.recommendation, /async or defer/);
  // async scripts get no deferral advice.
  assert.notEqual(decide("https://www.googletagmanager.com/gtag/js", "script", { loading: "async" }).action, "defer");
});

test("image rules use only measured browser facts", () => {
  const below = decide(`https://${STORE}/cdn/shop/files/a.jpg`, "image", { loading: "eager", inViewport: false });
  assert.equal(below.ruleId, "lazy-offscreen-image");
  assert.equal(below.outcome, "recommendation");
  const lcpRisk = decide(`https://${STORE}/cdn/shop/files/a.jpg`, "image", { loading: "lazy", inViewport: true });
  assert.equal(lcpRisk.ruleId, "eager-first-screen-image");
  const oversized = decide(`https://${STORE}/cdn/shop/files/a.jpg`, "image", { loading: "lazy", inViewport: false, naturalWidth: 3000, displayWidth: 400 });
  assert.equal(oversized.ruleId, "oversized-image");
  assert.match(oversized.recommendation, /3000 px.*400 px/);
  // Server scans know no viewport: no image rule fires.
  assert.equal(decide(`https://${STORE}/cdn/shop/files/a.jpg`, "image", { loading: "eager", inViewport: null }).ruleId, null);
});

test("third-party fonts get a preconnect recommendation", () => {
  const d = decide("https://fonts.gstatic.com/s/a.woff2", "font");
  assert.equal(d.action, "preconnect");
  assert.equal(d.outcome, "recommendation");
  assert.match(d.recommendation, /preconnect" href="https:\/\/fonts\.gstatic\.com"/);
});

test("every rule documents its contract", () => {
  const ids = new Set();
  let previous = Infinity;
  for (const rule of RULES) {
    assert.ok(!ids.has(rule.id), `duplicate rule ${rule.id}`);
    ids.add(rule.id);
    assert.ok(rule.priority <= previous, "rules are sorted by priority");
    previous = rule.priority;
    for (const field of ["action", "safety", "reason"]) assert.ok(rule[field], `${rule.id}.${field}`);
    assert.equal(typeof rule.match, "function");
    assert.ok(Array.isArray(rule.validation));
    assert.equal(typeof rule.enabled, "boolean");
    if (rule.action === "lazy-load" && rule.safety === "safe-candidate") assert.ok(rule.feature, "automatic rules need a setting");
  }
  // The only automatic, safe-candidate rule is the verified video one.
  const automatic = RULES.filter((rule) => rule.feature);
  assert.deepEqual(automatic.map((rule) => rule.id), ["lazy-video-embed"]);
});
