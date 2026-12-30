/* eslint-env node */
// The Audits page redesign: report parsing (issues, field data), the issues
// table, the live/draft comparison and audit targets. No network or database.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { parsePageSpeedResponse } from "../app/services/psi-report.server.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";
import {
  findProductPath,
  loadStoreContext,
  resolveAuditTarget,
  lookupStorefrontPath,
  themeNumericId,
} from "../app/services/audit-target.server.js";
import { buildIssues, describeSavings } from "../app/audits/issues.js";
import { buildComparison, outdatedReason } from "../app/audits/compare.js";
import { CORE_WEB_VITALS, formatDate, rateVital } from "../app/audits/format.js";
import { themeLabel } from "../app/audits/targets.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

function richResponse() {
  const response = mockPsiResponse();
  const lighthouse = response.lighthouseResult;
  lighthouse.audits["render-blocking-insight"].metricSavings = { FCP: 300, LCP: 450, CLS: 0 };
  lighthouse.audits["unused-javascript"].details = { overallSavingsBytes: 51200, overallSavingsMs: 150 };
  lighthouse.audits["server-response-time"] = { score: 1, numericValue: 212.4 };
  lighthouse.categories.accessibility.auditRefs = [
    { id: "image-alt", weight: 10, group: "a11y-names-labels" },
    { id: "color-contrast", weight: 7 },
    { id: "manual-check", weight: 0 },
  ];
  lighthouse.categories.seo.auditRefs = [{ id: "meta-description", weight: 1 }];
  Object.assign(lighthouse.audits, {
    "image-alt": { id: "image-alt", score: 0, title: "Images do not have `alt` attributes" },
    "color-contrast": { id: "color-contrast", score: 1, title: "Contrast is fine" },
    "manual-check": { id: "manual-check", score: 0, title: "Manual" },
    "meta-description": { id: "meta-description", score: 0, title: "No meta description" },
  });
  return response;
}

describe("PageSpeed report parsing for the redesigned report", () => {
  test("keeps Lighthouse's own savings estimates, and nothing it did not give", () => {
    const report = parsePageSpeedResponse(richResponse());
    const blocking = report.diagnostics.find((d) => d.id === "render-blocking-insight");
    const unused = report.diagnostics.find((d) => d.id === "unused-javascript");

    assert.deepEqual(blocking.metricSavings, { FCP: 300, LCP: 450 }); // zero dropped
    assert.equal(blocking.score, 0.5);
    assert.equal(unused.metricSavings, null);
    assert.equal(unused.savingsBytes, 51200);
    assert.equal(unused.savingsMs, 150);
    assert.equal(report.metrics.ttfbMs, 212.4);
  });

  test("lists failing accessibility and SEO checks, not passing or unweighted ones", () => {
    const report = parsePageSpeedResponse(richResponse());
    assert.deepEqual(
      report.categoryIssues.map((issue) => `${issue.category}:${issue.id}`),
      ["accessibility:image-alt", "seo:meta-description"],
    );
    assert.equal(report.categoryIssues[0].title, "Images do not have alt attributes");
  });

  test("field data: page level preferred, origin labelled, absent is null", () => {
    const withPage = richResponse();
    withPage.loadingExperience = {
      overall_category: "AVERAGE",
      metrics: {
        LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2900, category: "AVERAGE" },
        INTERACTION_TO_NEXT_PAINT: { percentile: 180, category: "FAST" },
        CUMULATIVE_LAYOUT_SHIFT_SCORE: { percentile: 5, category: "FAST" },
      },
    };
    const page = parsePageSpeedResponse(withPage).field;
    assert.equal(page.scope, "page");
    assert.deepEqual(page.lcpMs, { value: 2900, category: "AVERAGE" });
    assert.deepEqual(page.inpMs, { value: 180, category: "FAST" });
    assert.equal(page.cls.value, 0.05); // CrUX reports CLS x 100

    const originOnly = richResponse();
    originOnly.loadingExperience = { initial_url: "https://shop.example.com/" };
    originOnly.originLoadingExperience = {
      metrics: { LARGEST_CONTENTFUL_PAINT_MS: { percentile: 2000, category: "FAST" } },
    };
    const origin = parsePageSpeedResponse(originOnly).field;
    assert.equal(origin.scope, "origin");
    assert.equal(origin.inpMs, null);

    assert.equal(parsePageSpeedResponse(mockPsiResponse()).field, null);
  });

  test("lab results never contain INP", () => {
    const report = parsePageSpeedResponse(richResponse());
    assert.equal("inpMs" in report.metrics, false);
  });
});

describe("issues table", () => {
  test("rows carry area, metrics, rating, estimate and an existing link", () => {
    const issues = buildIssues(parsePageSpeedResponse(richResponse()));
    const unused = issues.find((issue) => issue.id === "unused-javascript");
    const blocking = issues.find((issue) => issue.id === "render-blocking-insight");
    const alt = issues.find((issue) => issue.id === "accessibility:image-alt");

    assert.equal(unused.area, "JavaScript execution");
    assert.deepEqual(unused.rating, { label: "Poor", tone: "critical" });
    assert.equal(unused.savings, "−50 KB");
    assert.equal(unused.link.href, "/app/resources");

    assert.equal(blocking.area, "Render-blocking resources");
    assert.deepEqual(blocking.metrics, ["FCP", "LCP"]);
    assert.equal(blocking.savings, "FCP −300 ms, LCP −450 ms");

    assert.equal(alt.area, "Accessibility");
    assert.equal(alt.savings, null);
    assert.equal(alt.link, null);
    // No link ever points at the Fix Center, which has no fixes yet.
    assert.ok(issues.every((issue) => !issue.link || !issue.link.href.includes("fix-center")));
  });

  test("no estimate is made up", () => {
    assert.equal(describeSavings({ displayValue: "3 resources found" }), null);
    assert.equal(describeSavings({ displayValue: "Est savings of 300 ms" }), "Est savings of 300 ms");
    assert.equal(describeSavings({ metricSavings: { CLS: 0.12 } }), "CLS −0.12");
    assert.equal(describeSavings({ savingsMs: 1500 }), "−1.5 s");
  });

  test("reports saved before this change still render", () => {
    const issues = buildIssues({
      diagnostics: [{ id: "unused-javascript", title: "Reduce unused JavaScript", description: "", displayValue: null }],
    });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].savings, null);
    assert.equal(issues[0].rating.label, "Below target");
    assert.deepEqual(buildIssues(null), []);
  });
});

describe("live versus draft comparison", () => {
  const themes = [
    { id: "1", name: "Dawn", role: "MAIN" },
    { id: "2", name: "Dawn copy", role: "UNPUBLISHED" },
  ];
  const audit = (id, themeId, themeRole, device, path, score, minutesAgo) => ({
    id,
    requestedUrl: `https://shop.example.com${path}${themeRole === "UNPUBLISHED" ? `?preview_theme_id=${themeId}` : ""}`,
    device,
    pageType: path === "/" ? "home" : "collection",
    themeId,
    themeName: themeId === "1" ? "Dawn" : "Dawn copy",
    themeRole,
    performanceScore: score,
    createdAt: new Date(Date.UTC(2026, 11, 17, 12, 0) - minutesAgo * 60_000),
  });

  test("pairs the same page and device, newest audit wins", () => {
    const result = buildComparison(
      [
        audit("d1", "2", "UNPUBLISHED", "MOBILE", "/", 71, 1),
        audit("l1", "1", "MAIN", "MOBILE", "/", 60, 2),
        audit("l0", "1", "MAIN", "MOBILE", "/", 40, 30),
        audit("l2", "1", "MAIN", "DESKTOP", "/", 90, 3),
      ],
      themes,
    );
    assert.equal(result.drafts.length, 1);
    const [row] = result.drafts[0].rows;
    assert.equal(row.device, "MOBILE");
    assert.equal(row.live.auditId, "l1");
    assert.equal(row.difference, 11);
  });

  test("never compares across devices", () => {
    const result = buildComparison(
      [audit("d1", "2", "UNPUBLISHED", "DESKTOP", "/", 80, 1), audit("l1", "1", "MAIN", "MOBILE", "/", 60, 2)],
      themes,
    );
    assert.equal(result.drafts[0].rows[0].live, null);
    assert.equal(result.drafts[0].rows[0].difference, null);
  });

  test("ignores audits of a theme that is no longer live, and deleted drafts", () => {
    const result = buildComparison(
      [
        audit("old-live", "9", "MAIN", "MOBILE", "/", 50, 5),
        audit("gone", "8", "UNPUBLISHED", "MOBILE", "/", 70, 1),
      ],
      themes,
    );
    assert.equal(result.drafts.length, 0);
    assert.equal(result.liveAuditCount, 0);
  });

  test("outdated reasons", () => {
    assert.equal(outdatedReason({ themeRole: "MAIN", themeId: "9" }, themes), "Theme no longer live");
    assert.equal(outdatedReason({ themeRole: "UNPUBLISHED", themeId: "8" }, themes), "Theme removed");
    assert.equal(outdatedReason({ themeRole: "UNPUBLISHED", themeId: "1" }, themes), "Theme now published");
    assert.equal(outdatedReason({ themeRole: "MAIN", themeId: "1" }, themes), null);
    assert.equal(outdatedReason({ themeRole: null }, themes), null);
    assert.equal(outdatedReason({ themeRole: "MAIN", themeId: "9" }, null), null);
  });
});

describe("audit targets", () => {
  const context = {
    storeUrl: "https://shop.example.com",
    passwordEnabled: false,
    themesStatus: "ok",
    themes: [
      { id: "1", name: "Dawn", role: "MAIN" },
      { id: "2", name: "Dawn copy", role: "UNPUBLISHED" },
    ],
  };
  const resolve = (input, extra = {}) =>
    resolveAuditTarget({ input, context, shopDomain: "shop.myshopify.com", ...extra });

  test("live theme pages use plain URLs", async () => {
    assert.deepEqual(await resolve({ pageType: "home", theme: "live" }), {
      url: "https://shop.example.com/",
      pageType: "home",
      theme: { id: "1", name: "Dawn", role: "MAIN" },
      keepRequestedUrl: false,
    });
    assert.equal((await resolve({ pageType: "collection", theme: "live" })).url, "https://shop.example.com/collections/all");
    assert.equal((await resolve({ pageType: "cart", theme: "live" })).url, "https://shop.example.com/cart");
  });

  test("draft themes use the preview link, and keep it for Google", async () => {
    const target = await resolve({ pageType: "cart", theme: "2" });
    assert.equal(target.url, "https://shop.example.com/cart?preview_theme_id=2");
    assert.equal(target.keepRequestedUrl, true);
    assert.equal(target.theme.role, "UNPUBLISHED");
  });

  test("product pages come from the home page", async () => {
    const target = await resolve(
      { pageType: "product", theme: "2" },
      { findProduct: async () => "/products/blue-shirt" },
    );
    assert.equal(target.url, "https://shop.example.com/products/blue-shirt?preview_theme_id=2");

    const failed = await resolve(
      { pageType: "product", theme: "live" },
      {
        findProduct: async () => {
          throw new AuditError("No product link was found.", { code: ERROR_CODES.PAGE_NOT_FOUND });
        },
      },
    );
    assert.equal(failed.error, "No product link was found.");
  });

  // T-15 changed the rule: custom URLs on other sites were allowed on the
  // live theme before; now every audited URL must be on the store.
  test("custom URLs must be on the store itself; other sites are refused", async () => {
    const own = await resolve({ pageType: "custom", theme: "2", url: "https://shop.myshopify.com/pages/about?preview_theme_id=99" });
    assert.equal(own.url, "https://shop.myshopify.com/pages/about?preview_theme_id=2");
    const primary = await resolve({ pageType: "custom", theme: "live", url: "https://shop.example.com/pages/faq" });
    assert.equal(primary.url, "https://shop.example.com/pages/faq");
    assert.equal(primary.theme.role, "MAIN");

    for (const url of [
      "https://elsewhere.example.org/",
      "https://shop.example.com.evil.example/",
      "http://shop.example.com/",
      "https://evil.example/?u=https://shop.example.com/",
    ]) {
      assert.match((await resolve({ pageType: "custom", theme: "live", url })).error, /own store/, url);
    }
    assert.match((await resolve({ pageType: "custom", theme: "2", url: "https://elsewhere.example.org/" })).error, /own store/);
    assert.match((await resolve({ pageType: "custom", theme: "live", url: "not a url" })).error, /full address/);
  });

  test("a chosen product or collection is looked up through the Admin API", async () => {
    const lookups = [];
    const lookupPath = async (kind, handle) => {
      lookups.push([kind, handle]);
      return handle === "known" ? `/${kind === "product" ? "products" : "collections"}/known` : null;
    };
    const product = await resolve({ pageType: "product", theme: "live", handle: "known" }, { lookupPath, findProduct: async () => assert.fail("not used") });
    assert.equal(product.url, "https://shop.example.com/products/known");
    assert.equal(product.pageType, "product");
    const collection = await resolve({ pageType: "collection", theme: "2", handle: "known" }, { lookupPath });
    assert.equal(collection.url, "https://shop.example.com/collections/known?preview_theme_id=2");
    assert.equal(collection.pageType, "collection");
    assert.match((await resolve({ pageType: "product", theme: "live", handle: "missing" }, { lookupPath })).error, /not found/);
    assert.deepEqual(lookups, [["product", "known"], ["collection", "known"], ["product", "missing"]]);
    // Without a lookup (no Admin client) a handle is refused, not trusted.
    assert.match((await resolve({ pageType: "product", theme: "live", handle: "known" })).error, /unavailable/);
    // No handle: the defaults stay.
    assert.equal((await resolve({ pageType: "collection", theme: "live", handle: "" }, { lookupPath })).url, "https://shop.example.com/collections/all");
  });

  test("rejects unknown pages and themes", async () => {
    assert.match((await resolve({ pageType: "checkout", theme: "live" })).error, /Choose a page/);
    assert.match((await resolve({ pageType: "home", theme: "42" })).error, /no longer available/);
    const noThemes = await resolveAuditTarget({
      input: { pageType: "home", theme: "live" },
      context: { ...context, themes: null },
      shopDomain: "shop.myshopify.com",
    });
    assert.deepEqual(noThemes.theme, { id: null, name: null, role: "MAIN" });
  });

  test("findProductPath reads the first product link", async () => {
    const fetchPage = async (url) => ({
      url,
      html: '<a href="/collections/all">All</a><a href="/products/red-hat">Hat</a>',
    });
    assert.equal(await findProductPath("https://shop.example.com", { fetchPage }), "/products/red-hat");
    await assert.rejects(
      findProductPath("https://shop.example.com", { fetchPage: async (url) => ({ url, html: "<p>none</p>" }) }),
      /No product link/,
    );
  });
});

describe("store context", () => {
  const admin = (answers, calls = []) => ({
    async graphql(query) {
      calls.push(query);
      const name = /query (\w+)/.exec(query)[1];
      const answer = answers[name];
      if (answer instanceof Error) throw answer;
      return new Response(JSON.stringify({ data: answer }));
    },
  });
  const answers = {
    AuditStoreContext: { shop: { primaryDomain: { url: "https://shop.example.com/" } } },
    AuditStorefrontPassword: { onlineStore: { passwordProtection: { enabled: true } } },
    AuditThemes: {
      themes: {
        nodes: [
          { id: "gid://shopify/OnlineStoreTheme/2", name: "Old copy", role: "UNPUBLISHED", processing: false, processingFailed: false, updatedAt: "2026-11-01T00:00:00Z" },
          { id: "gid://shopify/OnlineStoreTheme/3", name: "New copy", role: "UNPUBLISHED", processing: false, processingFailed: false, updatedAt: "2026-12-01T00:00:00Z" },
          { id: "gid://shopify/OnlineStoreTheme/4", name: "Uploading", role: "UNPUBLISHED", processing: true, processingFailed: false, updatedAt: "2026-12-02T00:00:00Z" },
          { id: "gid://shopify/OnlineStoreTheme/1", name: "Dawn", role: "MAIN", processing: false, processingFailed: false, updatedAt: "2026-10-01T00:00:00Z" },
        ],
      },
    },
  };

  test("reads domain, password state and themes (live first, processing left out)", async () => {
    const context = await loadStoreContext(admin(answers), { shop: "shop.myshopify.com", scope: "read_themes" });
    assert.equal(context.storeUrl, "https://shop.example.com");
    assert.equal(context.passwordEnabled, true);
    assert.equal(context.themesStatus, "ok");
    assert.deepEqual(context.themes.map((theme) => theme.id), ["1", "3", "2"]);
  });

  test("without read_themes, themes are not requested", async () => {
    const calls = [];
    const context = await loadStoreContext(admin(answers, calls), { shop: "shop.myshopify.com", scope: "" });
    assert.equal(context.themesStatus, "missing-scope");
    assert.equal(context.themes, null);
    assert.ok(calls.every((query) => !query.includes("themes(")));
  });

  test("failures are unknown, never guessed", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const context = await loadStoreContext(
        admin({ AuditStoreContext: new Error("down"), AuditStorefrontPassword: new Error("denied"), AuditThemes: new Error("down") }),
        { shop: "shop.myshopify.com", scope: "read_themes" },
      );
      assert.equal(context.storeUrl, "https://shop.myshopify.com");
      assert.equal(context.passwordEnabled, null);
      assert.equal(context.themesStatus, "unavailable");
      assert.equal(context.themes, null);
    } finally {
      console.error = original;
    }
  });

  test("with read_products, recent products on the Online Store and collections fill the picker", async () => {
    const picker = {
      ...answers,
      AuditPagePicker: {
        products: {
          nodes: [
            { handle: "blue-shirt", title: "Blue shirt", onlineStoreUrl: "https://shop.example.com/products/blue-shirt" },
            { handle: "draft-only", title: "Not on the Online Store", onlineStoreUrl: null },
            { handle: "bad handle/../x", title: "Malformed", onlineStoreUrl: "https://shop.example.com/x" },
          ],
        },
        collections: { nodes: [{ handle: "summer", title: "Summer" }] },
      },
    };
    const context = await loadStoreContext(admin(picker), { shop: "shop.myshopify.com", scope: "read_themes,read_products" });
    assert.equal(context.pagesStatus, "ok");
    assert.deepEqual(context.products, [{ handle: "blue-shirt", title: "Blue shirt" }]);
    assert.deepEqual(context.collections, [{ handle: "summer", title: "Summer" }]);

    const calls = [];
    const without = await loadStoreContext(admin(picker, calls), { shop: "shop.myshopify.com", scope: "read_themes" });
    assert.equal(without.pagesStatus, "missing-scope");
    assert.equal(without.products, null);
    assert.ok(calls.every((query) => !query.includes("products(")));
  });

  test("lookupStorefrontPath checks the handle in the shop's own catalogue", async () => {
    const seen = [];
    const client = (data) => ({
      async graphql(query, options) {
        seen.push(options?.variables);
        return new Response(JSON.stringify({ data }));
      },
    });
    assert.equal(
      await lookupStorefrontPath(client({ productByIdentifier: { handle: "blue-shirt", status: "ACTIVE", onlineStoreUrl: "https://x/products/blue-shirt" } }), "product", "blue-shirt"),
      "/products/blue-shirt",
    );
    assert.equal(await lookupStorefrontPath(client({ productByIdentifier: { handle: "hidden", onlineStoreUrl: null } }), "product", "hidden"), null);
    assert.equal(await lookupStorefrontPath(client({ productByIdentifier: null }), "product", "other-shops-product"), null);
    assert.equal(await lookupStorefrontPath(client({ collectionByIdentifier: { handle: "summer" } }), "collection", "summer"), "/collections/summer");
    assert.equal(await lookupStorefrontPath(client({}), "collection", "../admin"), null, "malformed handles are not even sent");
    assert.deepEqual(seen.at(-1), { handle: "summer" });
  });

  test("theme IDs", () => {
    assert.equal(themeNumericId("gid://shopify/OnlineStoreTheme/129690763353"), "129690763353");
    assert.equal(themeNumericId("gid://shopify/Product/1"), null);
    assert.equal(themeNumericId(undefined), null);
  });
});

describe("formatting", () => {
  test("vital ratings and labels", () => {
    const lcp = CORE_WEB_VITALS.find((vital) => vital.short === "LCP");
    assert.equal(rateVital(lcp, 2500).label, "Good");
    assert.equal(rateVital(lcp, 3000).label, "Needs improvement");
    assert.equal(rateVital(lcp, 4100).label, "Poor");
    assert.equal(rateVital(lcp, null).label, "Not available");
    assert.equal(formatDate("2026-12-17T04:57:00Z"), "Dec 17, 2026");
    assert.equal(themeLabel({ themeRole: "UNPUBLISHED", themeName: "Copy" }), "Copy (Draft)");
    assert.equal(themeLabel({ themeRole: "MAIN", themeName: null }), "Live theme");
    assert.equal(themeLabel({ themeRole: null }), "Not recorded");
  });
});
