/* eslint-env node */
// Status wording on the Settings page. The key rule: nothing is shown as
// enabled unless Shopify (for the embed) or the synced settings (for the
// runtime) say so.
import test from "node:test";
import assert from "node:assert/strict";
import {
  describeEmbedStatus,
  describeRuntimeStatus,
  describeSyncStatus,
  EMBED_HANDLE,
  EXTENSION_HANDLE,
  summarizeExtensions,
  themeEditorUrl,
} from "../app/settings/status.js";

const extensionsWith = (status) => [
  {
    handle: EXTENSION_HANDLE,
    type: "theme_app_extension",
    activations: [
      { handle: EMBED_HANDLE, target: "head", status, activations: [] },
    ],
  },
];

test("the embed is enabled only when Shopify reports it active", () => {
  assert.equal(describeEmbedStatus(extensionsWith("active")).state, "enabled");
  assert.equal(describeEmbedStatus(extensionsWith("available")).state, "disabled");
  assert.equal(describeEmbedStatus(extensionsWith("unavailable")).state, "unavailable");
  assert.equal(describeEmbedStatus(extensionsWith("something-new")).state, "unknown");
});

test("no answer from Shopify is 'cannot verify', never enabled", () => {
  for (const value of [null, undefined, {}, "active"]) {
    assert.equal(describeEmbedStatus(value).state, "unknown");
  }
});

test("an extension missing from Shopify's list is 'cannot verify', not 'not found'", () => {
  // Shopify lists only released extensions. A dev-preview extension that the
  // theme editor shows and the storefront loads can be absent here.
  for (const list of [
    [],
    [{ handle: "checkout-block", type: "ui_extension", activations: [{ target: "purchase.thank-you.block.render" }] }],
    [{ handle: EXTENSION_HANDLE, type: "ui_extension", activations: [{ handle: EMBED_HANDLE, status: "active" }] }],
  ]) {
    const status = describeEmbedStatus(list);
    assert.equal(status.state, "unknown");
    assert.equal(status.label, "Cannot verify");
    assert.equal(status.reason, "extension-not-reported");
  }
});

test("'not found' only when Shopify lists our extension without the embed", () => {
  const status = describeEmbedStatus([
    { handle: EXTENSION_HANDLE, type: "theme_app_extension", activations: [{ handle: "other-block", target: "section", status: "active", activations: [] }] },
  ]);
  assert.equal(status.state, "not-found");
  assert.equal(status.label, "Not found");
});

test("the embed is recognised even if Shopify reports a different extension handle", () => {
  // extensions() lists only this app's extensions, so a theme extension
  // containing our embed block is ours.
  const list = [
    { handle: "speed-booster-1", type: "theme_app_extension", activations: [{ handle: EMBED_HANDLE, target: "head", status: "active", activations: [] }] },
  ];
  assert.equal(describeEmbedStatus(list).state, "enabled");
});

test("unexpected shapes from Shopify are 'cannot verify', never enabled", () => {
  for (const list of [
    [null, 42, "x"],
    [{ handle: EXTENSION_HANDLE, type: "theme_app_extension" }],
    [{ handle: EXTENSION_HANDLE, type: "theme_app_extension", activations: "active" }],
    [{ handle: EXTENSION_HANDLE, type: "theme_app_extension", activations: [{ handle: EMBED_HANDLE }] }],
    [{ handle: EXTENSION_HANDLE, type: "theme_app_extension", activations: [{ handle: EMBED_HANDLE, status: "ACTIVE" }] }],
  ]) {
    const status = describeEmbedStatus(list);
    assert.notEqual(status.state, "enabled");
    assert.ok(["unknown", "not-found"].includes(status.state));
  }
});

test("a failed request is 'cannot verify'", () => {
  // The page passes null when extensions() rejects, is missing or times out.
  const status = describeEmbedStatus(null);
  assert.equal(status.state, "unknown");
  assert.equal(status.reason, "no-answer");
});

test("published vs preview theme: Shopify's 'available' is reported as off in the published theme", () => {
  // An embed turned on only in an unpublished theme copy is reported by
  // Shopify as 'available' (published theme only). The page must say which
  // theme was checked rather than claim the embed is missing.
  const status = describeEmbedStatus([
    {
      handle: EXTENSION_HANDLE,
      type: "theme_app_extension",
      activations: [
        {
          handle: EMBED_HANDLE,
          target: "head",
          status: "available",
          activations: [{ target: "theme", themeId: "gid://shopify/OnlineStoreTheme/2" }],
        },
      ],
    },
  ]);
  assert.equal(status.state, "disabled");
  assert.match(status.message, /published theme/);
  assert.match(status.message, /unpublished copy/);
});

test("the summary of Shopify's answer holds handles and statuses only", () => {
  assert.equal(summarizeExtensions(null), "Shopify did not answer.");
  assert.equal(summarizeExtensions({}), "Shopify's answer had an unexpected format.");
  assert.equal(summarizeExtensions([]), "Shopify listed no extensions for this app.");
  const summary = summarizeExtensions([
    {
      handle: EXTENSION_HANDLE,
      type: "theme_app_extension",
      activations: [
        { handle: EMBED_HANDLE, status: "active", activations: [{ target: "theme", themeId: "gid://shopify/OnlineStoreTheme/123" }] },
      ],
    },
  ]);
  assert.equal(summary, `Shopify listed: theme_app_extension "${EXTENSION_HANDLE}" (${EMBED_HANDLE}: active).`);
  assert.doesNotMatch(summary, /OnlineStoreTheme|123/);
});

test("sync status compares the saved and published versions", () => {
  assert.equal(describeSyncStatus({ configVersion: 3, syncedVersion: 3, syncError: null }).state, "synced");
  assert.equal(describeSyncStatus({ configVersion: 3, syncedVersion: 2, syncError: null }).state, "pending");
  assert.equal(describeSyncStatus({ configVersion: 3, syncedVersion: null, syncError: null }).state, "pending");
  const failed = describeSyncStatus({ configVersion: 3, syncedVersion: 2, syncError: "Not sent." });
  assert.equal(failed.state, "failed");
  assert.equal(failed.message, "Not sent.");
});

test("optimizations count as on only when switched on and published", () => {
  assert.equal(describeRuntimeStatus({ optimizationEnabled: false, configVersion: 2, syncedVersion: 2 }).state, "off");
  assert.equal(describeRuntimeStatus({ optimizationEnabled: true, configVersion: 2, syncedVersion: 1 }).state, "waiting");
  assert.equal(describeRuntimeStatus({ optimizationEnabled: true, configVersion: 2, syncedVersion: null }).state, "waiting");
  assert.equal(describeRuntimeStatus({ optimizationEnabled: true, configVersion: 2, syncedVersion: 2 }).state, "on");
});

test("the theme editor link uses Shopify's documented deep-link format", () => {
  const url = new URL(themeEditorUrl("example.myshopify.com", "abc123"));
  assert.equal(url.origin, "https://example.myshopify.com");
  assert.equal(url.pathname, "/admin/themes/current/editor");
  assert.equal(url.searchParams.get("context"), "apps");
  assert.equal(url.searchParams.get("activateAppId"), `abc123/${EMBED_HANDLE}`);
});
