/* eslint-env node */
// Server side of the resource inventory, without a database: the HTML
// scanner (storefront-scan.server.js), browser report validation, filters
// and display helpers. Network access is replaced by fakes.
import test from "node:test";
import assert from "node:assert/strict";
import {
  fetchStorefrontPage,
  parseAttributes,
  parseHtmlResources,
  scanStorefront,
} from "../app/services/storefront-scan.server.js";
import {
  parseInventoryFilters,
  toResourceRows,
  validateBrowserReport,
} from "../app/services/resource-inventory.server.js";
import { formatBytes, formatDuration, shortUrl, UNAVAILABLE } from "../app/resources/format.js";
import { describeRuntimeStatus } from "../app/settings/status.js";
import { ERROR_CODES } from "../app/services/audit-error.server.js";

const PAGE = `<!doctype html><html><head>
<link rel="preconnect" href="https://fonts.shopifycdn.com" crossorigin>
<link rel="stylesheet" href="//shop.example/cdn/shop/t/7/assets/base.css?v=1" media="all">
<link rel="preload" as="font" href="//shop.example/cdn/fonts/inter/inter_n4.woff2" crossorigin>
<script src="//shop.example/cdn/shop/t/7/assets/global.js?v=2" defer="defer"></script>
<script>var meta = {"x":"<img src=\\"/not-a-resource.jpg\\">"};</script>
<script type="application/ld+json">{"@type":"Product","image":"https://shop.example/cdn/shop/files/ld.jpg"}</script>
<script src="https://www.googletagmanager.com/gtag/js?id=G-SECRET"></script>
<style>@font-face{font-family:A;src:url("//shop.example/cdn/fonts/a.woff2?h1=x") format("woff2")}</style>
<!-- <script src="https://commented.example/x.js"></script> -->
</head><body>
<img src="//shop.example/cdn/shop/files/hero.jpg?width=1500" loading="eager" fetchpriority="high" alt="">
<img src="//shop.example/cdn/shop/files/b.jpg" loading="lazy" alt="">
<iframe src="https://www.youtube.com/embed/abc?rel=0" title="Video"></iframe>
<template><iframe src="https://www.youtube.com/embed/deferred?autoplay=1"></iframe></template>
<noscript><img src="https://tracker.example/pixel.gif"></noscript>
<video autoplay muted><source src="//shop.example/cdn/shop/videos/c/vp/x/x.HD-1080p.mp4?v=0" type="video/mp4"></video>
<a href="/products/shirt?variant=1">Shirt</a><a href="/collections/all">All</a><a href="/collections/sale">Sale</a>
<a href="https://other.example/products/x">Elsewhere</a>
<input type="email" value="customer@example.com">
</body></html>`;

test("attributes are parsed with and without quotes", () => {
  assert.deepEqual(parseAttributes(` src="a.js" async data-x='y' type=module defer`), {
    src: "a.js", async: "", "data-x": "y", type: "module", defer: "",
  });
  assert.equal(parseAttributes(`href="a?x=1&amp;y=2"`).href, "a?x=1&y=2");
});

test("the HTML scanner lists referenced resources", () => {
  const { resources, summary, links } = parseHtmlResources(PAGE, "https://shop.example/");
  const byUrl = Object.fromEntries(resources.map((item) => [item.url, item]));

  assert.equal(byUrl["https://shop.example/cdn/shop/t/7/assets/global.js"].loading, "defer");
  assert.equal(byUrl["https://www.googletagmanager.com/gtag/js"].loading, "blocking");
  assert.equal(byUrl["https://shop.example/cdn/shop/t/7/assets/base.css"].loading, "render-blocking");
  assert.equal(byUrl["https://shop.example/cdn/fonts/inter/inter_n4.woff2"].kind, "font");
  assert.equal(byUrl["https://shop.example/cdn/fonts/a.woff2"].kind, "font", "inline @font-face");
  assert.equal(byUrl["https://shop.example/cdn/shop/files/hero.jpg"].fetchPriority, "high");
  assert.equal(byUrl["https://shop.example/cdn/shop/files/b.jpg"].loading, "lazy");
  assert.equal(byUrl["https://www.youtube.com/embed/abc"].loading, "eager");
  assert.equal(byUrl["https://www.youtube.com/embed/deferred"].loading, "on demand (template)");
  assert.equal(byUrl["https://shop.example/cdn/shop/videos/c/vp/x/x.HD-1080p.mp4"].kind, "video");

  for (const absent of ["https://shop.example/not-a-resource.jpg", "https://commented.example/x.js", "https://tracker.example/pixel.gif", "https://shop.example/cdn/shop/files/ld.jpg"]) {
    assert.equal(byUrl[absent], undefined, `${absent} is not a loaded resource`);
  }
  for (const item of resources) {
    assert.equal(item.sizeBytes, null, "a server scan never claims a size");
    assert.equal(item.durationMs, null);
  }
  assert.equal(summary.inlineScripts, 1);
  assert.equal(summary.resourceHints.preconnect, 1);
  assert.equal(summary.templateResources, 1);
  assert.deepEqual(links, { product: "https://shop.example/products/shirt", collection: "https://shop.example/collections/sale" });
  const text = JSON.stringify(resources);
  assert.ok(!text.includes("G-SECRET") && !text.includes("customer@example.com"), "no query strings or form values");
});

// A fake network: path → response, redirects as { status, location }.
function fakeSend(routes, calls = []) {
  return async (url) => {
    calls.push(url.href);
    const route = routes[url.href];
    if (!route) return { status: 404, contentType: "text/html", body: "" };
    if (route instanceof Error) throw route;
    return { contentType: "text/html; charset=utf-8", body: "", ...route };
  };
}

test("fetching follows redirects and detects password pages", async () => {
  const page = await fetchStorefrontPage("https://a.myshopify.com/", {
    send: fakeSend({
      "https://a.myshopify.com/": { status: 301, location: "https://shop.example/" },
      "https://shop.example/": { status: 200, body: "<html></html>" },
    }),
  });
  assert.equal(page.url, "https://shop.example/");

  await assert.rejects(
    fetchStorefrontPage("https://a.myshopify.com/", { send: fakeSend({ "https://a.myshopify.com/": { status: 302, location: "/password" } }) }),
    { code: ERROR_CODES.PASSWORD_PAGE },
  );
  await assert.rejects(
    fetchStorefrontPage("https://a.myshopify.com/", { send: fakeSend({ "https://a.myshopify.com/": { status: 200, body: '<form method="post" action="/password">' } }) }),
    { code: ERROR_CODES.PASSWORD_PAGE },
  );
});

test("fetching refuses unsafe redirects and reports failures clearly", async () => {
  const cases = [
    [{ status: 302, location: "http://127.0.0.1/admin" }, ERROR_CODES.UNSAFE_URL],
    [{ status: 302, location: "http://metadata.internal/" }, ERROR_CODES.UNSAFE_URL],
    [{ status: 503 }, ERROR_CODES.UPSTREAM_SERVER_ERROR],
    [{ status: 404 }, ERROR_CODES.PAGE_NOT_FOUND],
    [{ status: 403 }, ERROR_CODES.UPSTREAM_REJECTED],
    [{ status: 429 }, ERROR_CODES.UPSTREAM_REJECTED],
    [{ status: 200, contentType: "application/json" }, ERROR_CODES.INVALID_RESPONSE],
    [new Error("socket hang up"), ERROR_CODES.NETWORK_ERROR],
  ];
  for (const [response, code] of cases) {
    await assert.rejects(
      fetchStorefrontPage("https://a.myshopify.com/", { send: fakeSend({ "https://a.myshopify.com/": response }) }),
      { code },
      JSON.stringify(response),
    );
  }
  let hops = 0;
  await assert.rejects(
    fetchStorefrontPage("https://a.myshopify.com/", { send: async () => ({ status: 302, location: `https://a.myshopify.com/${(hops += 1)}` }) }),
    { code: ERROR_CODES.TOO_MANY_REDIRECTS },
  );
});

test("a storefront scan covers home, one product and one collection page", async () => {
  const pages = {
    "https://a.myshopify.com/": `<a href="/products/p1">p</a><a href="/collections/c1">c</a><script src="/cdn/shop/t/1/assets/global.js" defer></script>`,
    "https://a.myshopify.com/products/p1": `<script src="/cdn/shop/t/1/assets/global.js" defer></script><script src="/cdn/shop/t/1/assets/product-form.js" defer></script>`,
  };
  const fetchPage = async (url) => {
    if (!pages[url]) throw Object.assign(new Error("gone"), { code: ERROR_CODES.PAGE_NOT_FOUND });
    return { url, html: pages[url] };
  };
  const result = await scanStorefront("a.myshopify.com", { fetchPage });
  assert.deepEqual(result.pages.map((page) => [page.pageType, page.path, page.errorCode ?? null]), [
    ["home", "/", null],
    ["product", "/products/p1", null],
    ["collection", "/collections/c1", ERROR_CODES.PAGE_NOT_FOUND],
  ]);
  assert.deepEqual(result.pages[0].nativeRules, { header: null, ruleSets: [], tags: 0 });
  assert.equal("nativeRules" in result.pages[2], false, "a page that was not read has no evidence");
  const global = result.resources.find((item) => item.url.endsWith("global.js"));
  assert.deepEqual(global.pages, ["home", "product"], "merged across pages");
  assert.deepEqual(result.storeHosts, ["a.myshopify.com"]);
});

test("the scan keeps each page's Speculation-Rules header and rules tags as evidence", async () => {
  const header = '"/cdn/shopifycloud/storefront/assets/storefront/storefronts.moderate.specrules-eb468f32.json"';
  const page = await fetchStorefrontPage("https://a.myshopify.com/", {
    send: fakeSend({ "https://a.myshopify.com/": { status: 200, body: "<html></html>", speculationRules: header } }),
  });
  assert.equal(page.speculationRules, header);

  const pages = {
    "https://a.myshopify.com/": { html: `<script type="speculationrules">{}</script><a href="/products/p1">p</a>`, speculationRules: header },
    "https://a.myshopify.com/products/p1": { html: "<p>no rules</p>", speculationRules: null },
  };
  const result = await scanStorefront("a.myshopify.com", { fetchPage: async (url) => ({ url, ...pages[url] }) });
  assert.deepEqual(result.pages.map((entry) => entry.nativeRules), [
    { header, ruleSets: ["/cdn/shopifycloud/storefront/assets/storefront/storefronts.moderate.specrules-eb468f32.json"], tags: 1 },
    { header: null, ruleSets: [], tags: 0 },
  ]);
});

test("rows are classified on the server with the shop's exclusions", () => {
  const resources = parseHtmlResources(PAGE, "https://shop.example/").resources;
  const rows = toResourceRows(resources, { storeHosts: ["shop.example"], exclusions: ["googletagmanager.com"], features: { lazyEmbeds: true } });
  const gtag = rows.find((row) => row.url === "https://www.googletagmanager.com/gtag/js");
  assert.equal(gtag.outcome, "excluded");
  const video = rows.find((row) => row.url === "https://www.youtube.com/embed/abc");
  assert.equal(video.risk, "safe-candidate");
  assert.equal(video.outcome, "eligible");
  const theme = rows.find((row) => row.url.endsWith("global.js"));
  assert.equal(theme.outcome, "protected");
  for (const row of rows) {
    assert.ok(row.recommendation.length <= 500 && row.reason.length <= 500);
    assert.ok(row.vendor.length <= 120);
  }
});

const report = (overrides = {}) =>
  JSON.stringify({
    format: "konvert-storefront-report",
    formatVersion: 1,
    runtimeVersion: "0.2.0",
    page: { host: "shop.example", path: "/products/a", pageType: "product" },
    summary: { inlineScripts: 3 },
    resources: [{ url: "https://cdn.example.com/a.js", host: "cdn.example.com", kind: "script", loading: "async", sizeBytes: 1200, durationMs: 40, risk: "safe-candidate", classification: { risk: "safe-candidate" } }],
    ...overrides,
  });

test("a browser report is validated and stripped to scanner facts", () => {
  const { value } = validateBrowserReport(report());
  assert.equal(value.resources.length, 1);
  assert.equal(value.resources[0].sizeBytes, 1200);
  assert.ok(!("risk" in value.resources[0]) && !("classification" in value.resources[0]), "labels from the report are ignored");
  assert.equal(value.summary.inlineScripts, 3);
});

test("malformed or hostile reports are refused", () => {
  const refused = [
    "", "{", "[]", JSON.stringify({ format: "other" }),
    report({ formatVersion: 2 }),
    report({ page: { host: "shop.example", path: "no-slash" } }),
    report({ page: { host: "<script>", path: "/" } }),
    report({ resources: "lots" }),
    report({ resources: Array.from({ length: 401 }, (_, i) => ({ url: `https://a.example/${i}.js`, kind: "script" })) }),
    report({ resources: [{ url: "javascript:alert(1)", kind: "script" }] }),
    report({ resources: [{ url: "/relative.js", kind: "script" }] }),
    report({ resources: [{ url: "https://a.example/x.js", kind: "virus" }] }),
    report({ resources: [{ url: "https://a.example/x.js", kind: "script", sizeBytes: -1 }] }),
    report({ resources: [{ url: "https://a.example/x.js", kind: "script", durationMs: 1.5 }] }),
    report({ resources: [{ url: "https://a.example/x.js", kind: "script", loading: "x".repeat(40) }] }),
    report({ resources: [{ url: "https://a.example/x.js", kind: "image", inViewport: "yes" }] }),
    "x".repeat(1_000_001),
  ];
  for (const text of refused) {
    assert.ok(validateBrowserReport(text).error, `accepted ${text.slice(0, 80)}`);
  }
});

test("inventory filters accept only known values", () => {
  const filters = parseInventoryFilters(new URLSearchParams("kind=script&risk=critical&category=payment&sort=size&q=%20gtag%20&vendor=Google&scan=clx1234567890abcdef&resource=bad id"));
  assert.deepEqual(filters, { scanId: "clx1234567890abcdef", resourceId: null, q: "gtag", kind: "script", vendor: "Google", category: "payment", risk: "critical", sort: "size" });
  const junk = parseInventoryFilters(new URLSearchParams("kind=virus&risk=x&category=y&sort=z"));
  assert.equal(junk.kind, "");
  assert.equal(junk.risk, "");
  assert.equal(junk.category, "");
  assert.equal(junk.sort, "risk");
});

test("display helpers never invent measurements", () => {
  for (const value of [null, undefined, 0, -5, Number.NaN]) {
    assert.equal(formatBytes(value), UNAVAILABLE);
    assert.equal(formatDuration(value), UNAVAILABLE);
  }
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");
  assert.equal(formatDuration(340.4), "340 ms");
  assert.equal(formatDuration(1500), "1.50 s");
  assert.equal(shortUrl("https://cdn.shopify.com/s/files/1/0/t/1/assets/global.js"), "cdn.shopify.com/…/global.js");
});

test("the runtime status lists only optimizations that are on", () => {
  const base = { optimizationEnabled: true, configVersion: 2, syncedVersion: 2 };
  assert.equal(describeRuntimeStatus(base).label, "Observing");
  const on = describeRuntimeStatus({ ...base, lazyEmbedsEnabled: true });
  assert.equal(on.label, "On");
  assert.match(on.message, /lazy-loading video embeds/);
  assert.doesNotMatch(on.message, /prefetching/);
  assert.equal(describeRuntimeStatus({ ...base, optimizationEnabled: false, prefetchEnabled: true }).state, "off");
  // The prefetch setting alone is never reported as Konvert prefetching.
  const prefetchOnly = describeRuntimeStatus({ ...base, prefetchEnabled: true });
  assert.equal(prefetchOnly.label, "Observing");
  assert.doesNotMatch(prefetchOnly.message, /storefront is prefetching|Konvert is prefetching/);
  assert.match(prefetchOnly.message, /Shopify's native prefetching/);
});
