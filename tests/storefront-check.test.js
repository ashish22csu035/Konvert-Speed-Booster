// Password-protected store audits: did PageSpeed test the storefront or the
// password page (app/audits/storefront-check.js), and the preview link
// helpers (app/services/storefront-access.server.js), without a database.
// The Lighthouse responses are hand-written imitations, not recordings.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CHECK_STATUSES,
  checkAuditedPage,
  combineStorefrontChecks,
  isReliableAudit,
  redactAccessTokens,
} from "../app/audits/storefront-check.js";
import {
  buildPreviewAuditUrl,
  checkPreviewLink,
  PREVIEW_LINK_EXPIRED_MESSAGE,
  previewLinkSecrets,
  rawQueryPairs,
  renderedThemeId,
  validatePreviewLink,
} from "../app/services/storefront-access.server.js";
import { buildComparison } from "../app/audits/compare.js";
import { AuditError, ERROR_CODES } from "../app/services/audit-error.server.js";

const node = (snippet, nodeLabel = "") => ({ type: "node", snippet, selector: "div", nodeLabel });

function lighthouse({ requested, final, nodes = [], requests = [], warnings = [] }) {
  return {
    lighthouseResult: {
      requestedUrl: requested,
      finalUrl: final,
      mainDocumentUrl: final,
      finalDisplayedUrl: final,
      runWarnings: warnings,
      audits: {
        "image-alt": { details: { type: "table", items: nodes.map((item) => ({ node: item })) } },
        "network-requests": { details: { type: "table", items: requests } },
      },
    },
  };
}

const PREVIEW_URL = "https://demo.myshopify.com/?_ab=0&_bt=SECRET.TOKEN--abc&_fd=0&_sc=1&preview_theme_id=111";
const STOREFRONT_NODES = [
  node('<a href="/products/by-the-beach" class="card__link">', "By the Beach"),
  node('<form method="post" action="/cart/add" id="product-form">'),
  node('<img alt="Product on sand with shells" class="slideshow-slide product-media-container">'),
];
const PRODUCT_IMAGE = { url: "https://demo.myshopify.com/cdn/shop/products/beach.jpg?v=1", resourceType: "Image" };

test("a result that ended on /password is the password page", () => {
  const check = checkAuditedPage(lighthouse({ requested: "https://demo.myshopify.com/", final: "https://demo.myshopify.com/password" }));
  assert.equal(check.status, CHECK_STATUSES.PASSWORD_PAGE);
  assert.ok(check.evidence.password.includes("final-url"));
});

test("password page content behind a normal URL is detected", () => {
  const check = checkAuditedPage(
    lighthouse({
      requested: PREVIEW_URL,
      final: "https://demo.myshopify.com/",
      nodes: [
        node('<form method="post" action="/password" id="login_form">'),
        node('<input type="password" name="password">'),
        node("<p>", "Enter store using password"),
      ],
    }),
  );
  assert.equal(check.status, CHECK_STATUSES.PASSWORD_PAGE);
  assert.deepEqual(check.evidence.password, ["password-form", "password-input", "password-text"]);
});

test("product content confirms the storefront, even with a redirect warning", () => {
  const check = checkAuditedPage(
    lighthouse({
      requested: PREVIEW_URL,
      final: "https://demo.myshopify.com/",
      nodes: STOREFRONT_NODES,
      requests: [PRODUCT_IMAGE],
      warnings: ["The page may not be loading as expected because your test URL (" + PREVIEW_URL + ") was redirected to https://demo.myshopify.com/."],
    }),
  );
  assert.equal(check.status, CHECK_STATUSES.CONFIRMED);
  assert.deepEqual(check.evidence.storefront, ["cart-form", "product-image", "product-link"]);
  assert.equal(check.redirectWarning, true);
  assert.equal(check.redirected, true);
  // Nothing in the check can carry the token.
  assert.doesNotMatch(JSON.stringify(check), /SECRET/);
});

test("one kind of storefront evidence is not enough", () => {
  const check = checkAuditedPage(
    lighthouse({
      requested: "https://demo.myshopify.com/",
      final: "https://demo.myshopify.com/",
      nodes: [node('<a href="/products/a">'), node('<a href="/products/b">'), node('<a href="/products/c">')],
    }),
  );
  assert.equal(check.status, CHECK_STATUSES.UNVERIFIED);
  assert.deepEqual(check.evidence.storefront, ["product-link"]);
});

test("a page with nothing recognisable cannot be confirmed", () => {
  const check = checkAuditedPage(lighthouse({ requested: PREVIEW_URL, final: "https://demo.myshopify.com/" }));
  assert.equal(check.status, CHECK_STATUSES.UNVERIFIED);
});

test("a password form next to storefront content is left unverified", () => {
  const check = checkAuditedPage(
    lighthouse({
      requested: "https://demo.myshopify.com/",
      final: "https://demo.myshopify.com/",
      nodes: [...STOREFRONT_NODES, node('<form action="/password" method="post">')],
    }),
  );
  assert.equal(check.status, CHECK_STATUSES.UNVERIFIED);
});

test("a missing or empty Lighthouse result is never confirmed", () => {
  assert.equal(checkAuditedPage({}).status, CHECK_STATUSES.UNVERIFIED);
  assert.equal(checkAuditedPage(null).status, CHECK_STATUSES.UNVERIFIED);
});

test("an audit is confirmed only if every run was", () => {
  const confirmed = { status: CHECK_STATUSES.CONFIRMED, reason: "ok", evidence: { password: [], storefront: ["cart-form"] } };
  const unverified = { status: CHECK_STATUSES.UNVERIFIED, reason: "not sure", evidence: { password: [], storefront: ["product-link"] } };
  assert.equal(combineStorefrontChecks([confirmed, confirmed]).status, CHECK_STATUSES.CONFIRMED);
  const mixed = combineStorefrontChecks([confirmed, unverified, confirmed]);
  assert.equal(mixed.status, CHECK_STATUSES.UNVERIFIED);
  assert.deepEqual(mixed.evidence.storefront, ["cart-form", "product-link"]);
  assert.equal(mixed.runs, 3);
  assert.equal(combineStorefrontChecks([undefined, null]), null);
});

test("bypass tokens are removed from every string in a report", () => {
  const report = {
    finalUrl: "https://demo.myshopify.com/?_bt=SECRET&preview_theme_id=1",
    warnings: [`redirected from ${PREVIEW_URL}`],
    insights: { urls: ["https://demo.myshopify.com/x?key=SECRETKEY&a=1"] },
    score: 50,
  };
  const clean = redactAccessTokens(report);
  assert.doesNotMatch(JSON.stringify(clean), /SECRET/);
  assert.equal(clean.finalUrl, "https://demo.myshopify.com/?_bt=[removed]&preview_theme_id=1");
  assert.equal(clean.score, 50);
});

const HOSTS = ["demo.myshopify.com", "www.demo.com"];

test("a theme preview link on the store's own domain is accepted", () => {
  assert.deepEqual(validatePreviewLink(`  ${PREVIEW_URL}#top `, HOSTS), { value: PREVIEW_URL });
  assert.ok(validatePreviewLink("https://www.demo.com/?_bt=abcdefgh123", HOSTS).value);
});

test("other links are refused without echoing them", () => {
  const refuse = (input) => {
    const result = validatePreviewLink(input, HOSTS);
    assert.ok(result.error, String(input));
    assert.ok(!String(result.error).includes("_bt=abc"));
    return result.error;
  };
  refuse("");
  refuse(undefined);
  refuse("not a url");
  refuse("http://demo.myshopify.com/?_bt=abc");
  refuse("https://user:pass@demo.myshopify.com/?_bt=abc");
  assert.match(refuse("https://other.myshopify.com/?_bt=abc"), /own store/);
  assert.match(refuse("https://abc123-456.shopifypreview.com/"), /shopifypreview/);
  assert.match(refuse("https://demo.myshopify.com/?preview_theme_id=1"), /_bt/);
  refuse(`https://demo.myshopify.com/?_bt=${"a".repeat(2100)}`);
});

test("the PageSpeed URL is the audited page with the link's token, for the audited theme", () => {
  // A draft theme: the audit URL's preview_theme_id wins over the link's.
  const draft = new URL(buildPreviewAuditUrl(PREVIEW_URL, "https://www.demo.com/products/hat?preview_theme_id=222"));
  assert.equal(draft.origin, "https://demo.myshopify.com");
  assert.equal(draft.pathname, "/products/hat");
  assert.equal(draft.searchParams.get("_bt"), "SECRET.TOKEN--abc");
  assert.equal(draft.searchParams.get("preview_theme_id"), "222");
  assert.equal(draft.searchParams.get("_fd"), "0");

  // The live theme: its own ID when known, otherwise no theme parameter.
  const live = new URL(buildPreviewAuditUrl(PREVIEW_URL, "https://www.demo.com/", "333"));
  assert.equal(live.searchParams.get("preview_theme_id"), "333");
  const unknown = new URL(buildPreviewAuditUrl(PREVIEW_URL, "https://www.demo.com/collections/all"));
  assert.equal(unknown.searchParams.has("preview_theme_id"), false);
  assert.equal(unknown.pathname, "/collections/all");
});

test("a preview link is checked with a cookie jar, and the password page means expired", async () => {
  const seen = [];
  await checkPreviewLink(PREVIEW_URL, {
    fetchPage: async (url, options) => {
      seen.push({ url, hasJar: Boolean(options?.jar) });
      return { url: "https://demo.myshopify.com/", html: "<html></html>" };
    },
  });
  assert.deepEqual(seen, [{ url: PREVIEW_URL, hasJar: true }]);

  await assert.rejects(
    checkPreviewLink(PREVIEW_URL, {
      fetchPage: async () => {
        throw new AuditError("password page", { code: ERROR_CODES.PASSWORD_PAGE });
      },
    }),
    (error) => error.code === ERROR_CODES.PASSWORD_PAGE && error.message === PREVIEW_LINK_EXPIRED_MESSAGE,
  );

  // Anything else (here a timeout) is passed on unchanged.
  await assert.rejects(
    checkPreviewLink(PREVIEW_URL, {
      fetchPage: async () => {
        throw new AuditError("slow", { code: ERROR_CODES.TIMEOUT, retryable: true });
      },
    }),
    { code: ERROR_CODES.TIMEOUT },
  );
});

// Shopify does not document the token's format; base64 with "+", "/", "="
// and a "--" signature is the common Rails form, so all of those are used.
const RAW_TOKEN = "eyJhYmMi+fQ/x==--0a1b2c3d";
const RAW_LINK = `https://demo.myshopify.com/?_ab=0&_bt=${RAW_TOKEN}&_fd=0&_sc=1&preview_theme_id=111`;
const ENCODED_LINK = "https://demo.myshopify.com/?_bt=eyJhYmMi%2BfQ%2Fx%3D%3D--0a1b2c3d&preview_theme_id=111";
const tokenOf = (url) => rawQueryPairs(new URL(url).search).find((pair) => pair.name === "_bt").value;

test("the token is copied byte for byte, raw or percent-encoded", () => {
  assert.ok(validatePreviewLink(RAW_LINK, HOSTS).value, "a raw + in the token is accepted");
  assert.equal(tokenOf(buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/")), RAW_TOKEN);
  assert.equal(tokenOf(buildPreviewAuditUrl(ENCODED_LINK, "https://www.demo.com/")), "eyJhYmMi%2BfQ%2Fx%3D%3D--0a1b2c3d");
  // The other preview flags come along unchanged, in the link's order.
  assert.match(buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/"), /\?_ab=0&_bt=[^&]+&_fd=0&_sc=1$/);
});

test("the audited page keeps its path and own parameters; access parameters only come from the link", () => {
  const url = buildPreviewAuditUrl(
    RAW_LINK,
    "https://www.demo.com/products/caf%C3%A9-mug?variant=42&_bt=FROM-TARGET&key=x&_sc=9&preview_theme_id=222",
  );
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/products/caf%C3%A9-mug");
  assert.equal(parsed.searchParams.get("variant"), "42");
  assert.equal(parsed.searchParams.getAll("_bt").length, 1);
  assert.equal(tokenOf(url), RAW_TOKEN);
  assert.equal(parsed.searchParams.has("key"), false, "a key in the audited URL is dropped");
  assert.deepEqual(parsed.searchParams.getAll("_sc"), ["1"], "the link's value wins, once");
  assert.deepEqual(parsed.searchParams.getAll("preview_theme_id"), ["222"]);

  const collection = new URL(buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/collections/all"));
  assert.equal(collection.pathname, "/collections/all");
});

test("the theme ID is replaced only with a numeric ID", () => {
  const live = new URL(buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/", "333"));
  assert.deepEqual(live.searchParams.getAll("preview_theme_id"), ["333"]);
  for (const bad of ["", "12a", "1&_bt=evil", null, undefined]) {
    const url = new URL(buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/", bad));
    assert.equal(url.searchParams.has("preview_theme_id"), false, String(bad));
    assert.equal(url.searchParams.getAll("_bt").length, 1);
  }
});

test("links with two tokens, a short token or no token are refused", () => {
  assert.ok(validatePreviewLink("https://demo.myshopify.com/?_bt=abcdefgh1&_bt=abcdefgh2", HOSTS).error);
  assert.ok(validatePreviewLink("https://demo.myshopify.com/?_bt=abc", HOSTS).error);
  assert.ok(validatePreviewLink("https://demo.myshopify.com/?_bt=", HOSTS).error);
});

test("the token's raw, decoded and encoded forms are all removed from reports", () => {
  const secrets = previewLinkSecrets(RAW_LINK);
  assert.ok(secrets.includes(RAW_TOKEN));
  assert.ok(secrets.includes(encodeURIComponent(RAW_TOKEN)));
  const report = {
    warnings: [`redirected from ${RAW_LINK}`],
    // A URL nested in another URL, as analytics requests carry the page address.
    insights: { url: `https://t.example/collect?dl=${encodeURIComponent(RAW_LINK)}&v=1` },
    other: `token alone: ${RAW_TOKEN}`,
  };
  const clean = JSON.stringify(redactAccessTokens(report, secrets));
  assert.ok(!clean.includes("eyJhYmMi"), clean);
  assert.match(clean, /v=1/, "the rest of the URL stays");
  // The pattern alone also catches the encoded form without knowing the token.
  assert.ok(!JSON.stringify(redactAccessTokens(report.insights)).includes("eyJhYmMi"));
});

test("the rendered theme is read from Shopify.theme and must match the requested one", async () => {
  const page = (id) => `<script>Shopify.theme = {"name":"Dawn","id":${id},"schema_name":"Dawn","role":"unpublished"};</script>`;
  assert.equal(renderedThemeId(page(222)), "222");
  assert.equal(renderedThemeId("<html></html>"), null);

  const draftUrl = buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/?preview_theme_id=222");
  const fetchWith = (html) => async () => ({ url: "https://demo.myshopify.com/", html });
  assert.deepEqual(await checkPreviewLink(draftUrl, { fetchPage: fetchWith(page(222)) }), { finalPath: "/", renderedThemeId: "222" });
  await assert.rejects(checkPreviewLink(draftUrl, { fetchPage: fetchWith(page(999)) }), { code: ERROR_CODES.PAGE_NOT_ANALYSABLE });
  // A page that does not say which theme it is cannot be checked, so it passes.
  assert.equal((await checkPreviewLink(draftUrl, { fetchPage: fetchWith("<html></html>") })).renderedThemeId, null);
  // Without a requested theme any theme passes.
  const noTheme = buildPreviewAuditUrl(RAW_LINK, "https://www.demo.com/");
  assert.equal((await checkPreviewLink(noTheme, { fetchPage: fetchWith(page(999)) })).renderedThemeId, "999");
});

test("only unconfirmed preview link audits are unreliable", () => {
  assert.equal(isReliableAudit({ accessMode: null, storefrontCheck: null }), true, "older audits");
  assert.equal(isReliableAudit({ accessMode: "PUBLIC", storefrontCheck: "UNVERIFIED" }), true);
  assert.equal(isReliableAudit({ accessMode: "PREVIEW_LINK", storefrontCheck: "STOREFRONT_CONFIRMED" }), true);
  assert.equal(isReliableAudit({ accessMode: "PREVIEW_LINK", storefrontCheck: "UNVERIFIED" }), false);
  assert.equal(isReliableAudit({ accessMode: "PREVIEW_LINK", storefrontCheck: null }), false);
  assert.equal(isReliableAudit(null), false);
});

test("the theme comparison never uses an unconfirmed audit", () => {
  const base = { requestedUrl: "https://s.example/", device: "MOBILE", pageType: "home", createdAt: "2026-12-30T10:00:00Z" };
  const themes = [{ id: "1", name: "Live", role: "MAIN" }, { id: "2", name: "Draft", role: "UNPUBLISHED" }];
  const audits = [
    { ...base, id: "live-unconfirmed", themeId: "1", themeRole: "MAIN", performanceScore: 99, accessMode: "PREVIEW_LINK", storefrontCheck: "UNVERIFIED" },
    { ...base, id: "draft", themeId: "2", themeRole: "UNPUBLISHED", performanceScore: 60, accessMode: "PREVIEW_LINK", storefrontCheck: "STOREFRONT_CONFIRMED" },
    { ...base, id: "live", themeId: "1", themeRole: "MAIN", performanceScore: 70, accessMode: "PUBLIC", storefrontCheck: "UNVERIFIED" },
  ];
  const [row] = buildComparison(audits, themes).drafts[0].rows;
  assert.equal(row.live.auditId, "live");
  assert.equal(row.draft.auditId, "draft");
});
