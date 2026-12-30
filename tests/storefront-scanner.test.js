/* eslint-env node */
// The storefront scanner (T-20), timing collection, lazy video embeds (T-27)
// and prefetching (T-23), on a fake page (tests/helpers/fake-dom.js).
import test from "node:test";
import assert from "node:assert/strict";
import { scanDocument } from "../storefront/src/scanner.js";
import { createTimingCollector } from "../storefront/src/timing.js";
import { createResourceSet, scriptLoading, kindFromTiming, MAX_RESOURCES } from "../storefront/src/resources.js";
import { checkEmbedEligibility, startLazyEmbeds, RESTORE_MARGIN_PX } from "../storefront/src/lazy-embeds.js";
import { buildSpeculationRules, checkPrefetchConditions, installPrefetch } from "../storefront/src/prefetch.js";
import { element, fakeIntersectionObserver, fakePage } from "./helpers/fake-dom.js";

const below = { top: 3000, bottom: 3360, width: 640, height: 360 };
const firstScreen = { top: 100, bottom: 460, width: 640, height: 360 };

test("script loading is described from its attributes", () => {
  assert.equal(scriptLoading({ type: "module" }), "module");
  assert.equal(scriptLoading({ async: true, defer: true }), "async");
  assert.equal(scriptLoading({ defer: true }), "defer");
  assert.equal(scriptLoading({ dynamic: true }), "dynamic");
  assert.equal(scriptLoading({}), "blocking");
  assert.equal(kindFromTiming("css", "woff2"), "font");
  assert.equal(kindFromTiming("fetch", "json"), "request");
  assert.equal(kindFromTiming("link", "css"), "stylesheet");
});

test("the resource set deduplicates by URL and keeps first known facts", () => {
  const set = createResourceSet("https://shop.example/");
  set.add("/a.js?v=1", "script", { loading: "defer" });
  set.add("https://shop.example/a.js?v=2", "script", { loading: "async", sizeBytes: 100 });
  set.add("data:image/png;base64,x", "image");
  const list = set.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].occurrences, 2);
  assert.equal(list[0].loading, "defer");
  assert.equal(list[0].sizeBytes, 100);
  assert.equal(list[0].durationMs, null, "unknown stays null, never 0");
});

test("the resource set is capped", () => {
  const set = createResourceSet("https://shop.example/");
  for (let i = 0; i < MAX_RESOURCES + 5; i += 1) set.add(`/file-${i}.js`, "script");
  assert.equal(set.list().length, MAX_RESOURCES);
  assert.equal(set.dropped, 5);
});

test("the scanner reads the page without changing it", () => {
  const video = element("video", { autoplay: "" }, { rect: below, children: [element("source", { src: "/cdn/shop/videos/v.mp4" })] });
  const { win, doc } = fakePage([
    element("script", { src: "/cdn/shop/t/1/assets/global.js", defer: "" }),
    element("script", { src: "https://www.googletagmanager.com/gtag/js?id=G-1" }),
    element("script", { src: "https://cdn.example/dyn.js" }, { props: { async: true } }),
    element("script", { type: "application/ld+json" }, { text: '{"@type":"Product"}' }),
    element("script", { type: "speculationrules" }, { text: "{}" }),
    element("script", {}, { text: "window.x = 1;" }),
    element("link", { rel: "stylesheet", href: "/cdn/shop/t/1/assets/base.css" }),
    element("link", { rel: "stylesheet", href: "/print.css", media: "print" }),
    element("link", { rel: "preconnect", href: "https://fonts.shopifycdn.com" }),
    element("link", { rel: "preload", as: "font", href: "https://fonts.shopifycdn.com/a.woff2" }),
    element("style", {}, { text: "body{}" }),
    element("img", { src: "/cdn/shop/files/hero.jpg", loading: "lazy", fetchpriority: "high" }, { rect: firstScreen, props: { naturalWidth: 2400, naturalHeight: 1200, currentSrc: "https://shop.example/cdn/shop/files/hero.jpg?width=2400" } }),
    element("img", { src: "/cdn/shop/files/footer.png" }, { rect: below, props: { naturalWidth: 0 } }),
    element("iframe", { src: "https://www.youtube.com/embed/abc?rel=0", title: "Video" }, { rect: below }),
    video,
    element("input", { type: "password", value: "secret" }),
  ]);
  const scan = scanDocument(win, [
    { name: "https://shop.example/cdn/shop/t/1/assets/global.js?v=9", initiatorType: "script", encodedBodySize: 4096, transferSize: 4396, duration: 35.4 },
    { name: "https://www.googletagmanager.com/gtag/js?id=G-1", initiatorType: "script", encodedBodySize: 0, transferSize: 0, duration: 120 },
    { name: "https://shop.example/cart.js", initiatorType: "fetch", encodedBodySize: 300, transferSize: 600, duration: 20 },
    { name: "https://fonts.shopifycdn.com/b.woff2?h1=x", initiatorType: "css", encodedBodySize: 20000, transferSize: 0, duration: 15 },
  ]);
  const byUrl = Object.fromEntries(scan.resources.map((item) => [item.url, item]));

  assert.deepEqual(doc.changes, [], "nothing on the page was changed");
  assert.equal(byUrl["https://shop.example/cdn/shop/t/1/assets/global.js"].loading, "defer");
  assert.equal(byUrl["https://shop.example/cdn/shop/t/1/assets/global.js"].sizeBytes, 4096);
  assert.equal(byUrl["https://shop.example/cdn/shop/t/1/assets/global.js"].durationMs, 35);
  const gtag = byUrl["https://www.googletagmanager.com/gtag/js"];
  assert.equal(gtag.loading, "blocking");
  assert.equal(gtag.sizeBytes, null, "cross-origin size not exposed: unavailable");
  assert.equal(gtag.durationMs, 120);
  assert.equal(byUrl["https://cdn.example/dyn.js"].loading, "dynamic");
  assert.equal(byUrl["https://shop.example/print.css"].loading, "non-blocking");
  assert.equal(byUrl["https://fonts.shopifycdn.com/a.woff2"].kind, "font");
  assert.equal(byUrl["https://fonts.shopifycdn.com/b.woff2"].kind, "font");
  assert.equal(byUrl["https://shop.example/cart.js"].kind, "request");

  const hero = byUrl["https://shop.example/cdn/shop/files/hero.jpg"];
  assert.equal(hero.inViewport, true);
  assert.equal(hero.loading, "lazy");
  assert.equal(hero.fetchPriority, "high");
  assert.equal(hero.naturalWidth, 2400);
  assert.equal(hero.displayWidth, 640);
  assert.equal(byUrl["https://shop.example/cdn/shop/files/footer.png"].naturalWidth, null);
  assert.equal(byUrl["https://www.youtube.com/embed/abc"].inViewport, false);
  assert.equal(byUrl["https://shop.example/cdn/shop/videos/v.mp4"].loading, "autoplay");

  assert.equal(scan.summary.inlineScripts, 1);
  assert.equal(scan.summary.speculationRules, 1);
  assert.equal(scan.summary.resourceHints.preconnect, 1);
  assert.equal(scan.page.path, "/products/a");
  assert.equal(scan.page.host, "shop.example");
  assert.ok(!JSON.stringify(scan).includes("secret"), "form values are never read");
  assert.ok(!JSON.stringify(scan).includes("G-1"), "query strings are dropped");
});

test("the timing collector falls back when PerformanceObserver is missing", () => {
  const collector = createTimingCollector({ performance: { getEntriesByType: () => [{ name: "https://a/x.js" }] } });
  assert.equal(collector.entries().length, 1);
  const broken = createTimingCollector({ performance: { getEntriesByType: () => { throw new Error("no"); } } });
  assert.deepEqual(broken.entries(), []);
});

test("the timing collector keeps entries from an early PerformanceObserver", () => {
  let callback;
  class Observer {
    static supportedEntryTypes = ["resource"];
    constructor(fn) {
      callback = fn;
    }
    observe(options) {
      assert.deepEqual(options, { type: "resource", buffered: true });
    }
    disconnect() {}
  }
  const collector = createTimingCollector({ PerformanceObserver: Observer });
  callback({ getEntries: () => [{ name: "https://a/1.js", initiatorType: "script", encodedBodySize: 1, transferSize: 1, duration: 1, serverTiming: ["x"] }] });
  assert.deepEqual(Object.keys(collector.entries()[0]).sort(), ["duration", "encodedBodySize", "initiatorType", "name", "transferSize"]);
});

const facts = (overrides = {}) => ({
  src: "https://www.youtube.com/embed/abc",
  loading: null,
  inForm: false,
  handled: false,
  hasSrcdoc: false,
  rect: below,
  viewportHeight: 800,
  pageUrl: "https://shop.example/",
  exclusions: [],
  ...overrides,
});

test("lazy embed eligibility follows every T-27 rule", () => {
  assert.deepEqual(checkEmbedEligibility(facts()), { eligible: true, reason: "below-first-screen" });
  assert.equal(checkEmbedEligibility(facts({ src: "https://player.vimeo.com/video/1" })).eligible, true);
  const refusals = [
    [{ src: "https://maps.google.com/embed" }, "not-a-verified-video-embed"],
    [{ src: "https://evil.example/www.youtube.com/embed/x" }, "not-a-verified-video-embed"],
    [{ src: "https://www.youtube.com/watch?v=1" }, "not-a-verified-video-embed"],
    [{ src: null }, "no-src"],
    [{ src: "https://www.youtube.com/embed/abc?enablejsapi=1" }, "controlled-by-page-scripts"],
    [{ src: "https://player.vimeo.com/video/1?api=1" }, "controlled-by-page-scripts"],
    [{ src: "https://www.youtube.com/embed/abc?autoplay=1" }, "autoplay"],
    [{ src: "https://player.vimeo.com/video/1?background=1" }, "autoplay"],
    [{ loading: "lazy" }, "loading-attribute-set"],
    [{ loading: "eager" }, "loading-attribute-set"],
    [{ inForm: true }, "inside-form"],
    [{ hasSrcdoc: true }, "srcdoc"],
    [{ handled: true }, "already-handled"],
    [{ exclusions: ["youtube.com/embed/abc"] }, "excluded"],
    [{ rect: { top: 0, bottom: 0, width: 0, height: 0 } }, "hidden"],
    [{ rect: null }, "hidden"],
    [{ rect: firstScreen }, "near-first-screen"],
    [{ rect: { top: 800 + RESTORE_MARGIN_PX - 1, bottom: 1500, width: 10, height: 10 } }, "near-first-screen"],
  ];
  for (const [override, reason] of refusals) {
    assert.deepEqual(checkEmbedEligibility(facts(override)), { eligible: false, reason }, JSON.stringify(override));
  }
});

test("held embeds keep their attributes and are restored near the viewport", () => {
  const { FakeObserver, instances } = fakeIntersectionObserver();
  const frame = element("iframe", { src: "https://www.youtube.com/embed/abc", width: "640", height: "360", title: "Our video", class: "video", allow: "encrypted-media" }, { rect: below });
  const other = element("iframe", { src: "https://maps.example/embed" }, { rect: below });
  const top = element("iframe", { src: "https://www.youtube.com/embed/top" }, { rect: firstScreen });
  const { win, nodes } = fakePage([frame, other, top], { window: { IntersectionObserver: FakeObserver } });
  const log = [];

  const lazy = startLazyEmbeds(win, { exclusions: [], log: (event) => log.push(event) });
  assert.equal(lazy.held, 1);
  assert.deepEqual(lazy.skipped, { "not-a-verified-video-embed": 1, "near-first-screen": 1 });

  const placeholder = nodes[0];
  assert.notEqual(placeholder, frame, "replaced by a copy");
  assert.equal(placeholder.getAttribute("src"), null);
  assert.equal(placeholder.getAttribute("data-konvert-src"), "https://www.youtube.com/embed/abc");
  for (const name of ["width", "height", "title", "class", "allow"]) {
    assert.equal(placeholder.getAttribute(name), frame.getAttribute(name), `${name} kept`);
  }
  assert.equal(nodes[1], other, "unknown iframe untouched");
  assert.equal(nodes[2], top, "first-screen iframe untouched");
  assert.equal(instances[0].options.rootMargin, `${RESTORE_MARGIN_PX}px 0px`);

  instances[0].trigger(placeholder, false);
  assert.equal(placeholder.getAttribute("src"), null, "not restored while far away");
  instances[0].trigger(placeholder, true);
  assert.equal(placeholder.getAttribute("src"), "https://www.youtube.com/embed/abc");
  assert.equal(placeholder.getAttribute("data-konvert-lazy"), "restored");
  assert.deepEqual(log.map((event) => event.event), ["held", "restored"]);
  assert.equal(lazy.restoreAll(), 0, "nothing left to restore");
});

test("restoreAll puts every held embed back at once (rollback)", () => {
  const { FakeObserver } = fakeIntersectionObserver();
  const { win, nodes } = fakePage(
    [element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below }), element("iframe", { src: "https://player.vimeo.com/video/2" }, { rect: below })],
    { window: { IntersectionObserver: FakeObserver } },
  );
  const lazy = startLazyEmbeds(win, { exclusions: [], log: () => {} });
  assert.equal(lazy.held, 2);
  assert.equal(lazy.restoreAll(), 2);
  assert.equal(nodes[0].getAttribute("src"), "https://www.youtube.com/embed/a");
  assert.equal(nodes[1].getAttribute("src"), "https://player.vimeo.com/video/2");
});

test("without IntersectionObserver nothing is held", () => {
  const { win, doc } = fakePage([element("iframe", { src: "https://www.youtube.com/embed/a" }, { rect: below })]);
  const lazy = startLazyEmbeds(win, { exclusions: [], log: () => {} });
  assert.equal(lazy.held, 0);
  assert.deepEqual(doc.changes, []);
});

const supported = { HTMLScriptElement: { supports: (type) => type === "speculationrules" } };

test("prefetch rules cover browsing pages only, with moderate eagerness", () => {
  const rules = buildSpeculationRules();
  assert.equal(rules.prefetch.length, 1);
  assert.equal(rules.prefetch[0].eagerness, "moderate");
  assert.ok(!("prerender" in rules), "prefetch only: no page scripts run");
  const text = JSON.stringify(rules);
  for (const segment of ["products", "collections", "pages", "blogs"]) assert.ok(text.includes(`/${segment}/*`));
  for (const segment of ["cart", "checkout", "checkouts", "account", "apps", "search"]) {
    assert.ok(text.includes(`/${segment}{/*}?`), `${segment} excluded`);
  }
  assert.ok(text.includes("rel~=nofollow"));
});

// A permission from the server (config `prefetchUntil`), still current.
const permitted = () => Date.now() + 60_000;

test("prefetch respects support, data saving and slow connections before anything else", () => {
  const page = (window, elements = []) => fakePage(elements, { window: { ...supported, ...window } }).win;
  const until = permitted();
  assert.equal(checkPrefetchConditions(page({ HTMLScriptElement: undefined }), until).reason, "speculation-rules-unsupported");
  assert.equal(checkPrefetchConditions(page({ HTMLScriptElement: { supports: () => false } }), until).reason, "speculation-rules-unsupported");
  assert.equal(checkPrefetchConditions(page({ navigator: { connection: { saveData: true } } }), until).reason, "data-saver");
  assert.equal(checkPrefetchConditions(page({ navigator: { connection: { effectiveType: "slow-2g" } } }), until).reason, "slow-connection");
  assert.equal(checkPrefetchConditions(page({ navigator: { connection: { effectiveType: "2g" } } }), until).reason, "slow-connection");
  assert.equal(checkPrefetchConditions(page({ navigator: { connection: { effectiveType: "4g" } } }), until).ok, true);
});

test("any speculation-rules tag on the page keeps Konvert out, even with permission", () => {
  const rulesTag = (text) => element("script", { type: "speculationrules" }, { text });
  const cases = {
    "empty {} (printed by Shopify next to its header rules)": "{}",
    "empty {} with spaces": " { } ",
    "no text": "",
    "prefetch rules": JSON.stringify({ prefetch: [{ where: { href_matches: "/products/*" }, eagerness: "moderate" }] }),
    "prerender rules": JSON.stringify({ prerender: [{ source: "list", urls: ["/collections/all"] }] }),
    "malformed JSON": "{ prefetch: [",
    "unrecognised JSON": JSON.stringify({ tag: "x", other: true }),
  };
  for (const [name, text] of Object.entries(cases)) {
    const { win, doc } = fakePage([rulesTag(text)], { window: supported });
    const check = checkPrefetchConditions(win, permitted());
    assert.deepEqual({ ...check }, { ok: false, reason: "page-has-speculation-rules" }, name);
    assert.equal(installPrefetch(win, permitted()).installed, false, name);
    assert.deepEqual(doc.changes, [], `${name}: the page's own tag is left untouched`);
  }
});

test("Konvert's own rules are never added twice, next to other tags too", () => {
  const ours = element("script", { type: "speculationrules", "data-konvert-prefetch": "" }, { text: "{}" });
  const theirs = element("script", { type: "speculationrules" }, { text: "{}" });
  for (const elements of [[ours], [theirs, ours]]) {
    const { win } = fakePage(elements, { window: supported });
    assert.equal(checkPrefetchConditions(win, permitted()).reason, "already-installed");
  }
});

test("without a current permission from the server, Shopify's header rules are assumed", () => {
  const page = () => fakePage([], { window: supported });
  for (const until of [undefined, null, 0, Date.now() - 1, "99999999999999", [99999999999999], { until: 1 }, true, Number.NaN]) {
    const { win, doc } = page();
    assert.equal(checkPrefetchConditions(win, until).reason, "native-prefetch-assumed", String(until));
    assert.equal(installPrefetch(win, until).installed, false);
    assert.deepEqual(doc.changes, [], "nothing is added");
  }
  assert.deepEqual({ ...checkPrefetchConditions(page().win, permitted()) }, { ok: true, reason: "installed" });
});

test("prefetch installs one rules script and removes it on rollback", () => {
  const { win, doc, nodes } = fakePage([], { window: supported });
  const first = installPrefetch(win, permitted());
  assert.equal(first.installed, true);
  const script = nodes.find((node) => node.tagName === "SCRIPT");
  assert.equal(script.attributes.type, "speculationrules");
  assert.equal(script.hasAttribute("data-konvert-prefetch"), true);
  assert.deepEqual(JSON.parse(script.textContent), buildSpeculationRules());
  assert.equal(installPrefetch(win, permitted()).reason, "already-installed", "never added twice");
  first.remove();
  assert.equal(nodes.filter((node) => node.tagName === "SCRIPT").length, 0);
  assert.deepEqual(doc.changes.map((change) => change[0]), ["appendChild", "removeChild"]);
});
