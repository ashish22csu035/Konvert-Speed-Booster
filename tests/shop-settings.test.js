/* eslint-env node */
// Settings validation and the public storefront config. No database needed.
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_EXCLUDED_SCRIPTS,
  STOREFRONT_CONFIG_SCHEMA,
  toStorefrontConfig,
  validateSettingsInput,
} from "../app/services/shop-settings.server.js";

test("accepts a valid form and normalises the exclusion list", () => {
  const result = validateSettingsInput({
    optimizationEnabled: "true",
    excludedScripts:
      "  cdn.example.com/widget.js \r\n\n/cart.js\ncdn.example.com/widget.js\n",
  });

  assert.deepEqual(result, {
    value: {
      optimizationEnabled: true,
      excludedScripts: ["cdn.example.com/widget.js", "/cart.js"],
      lazyEmbedsEnabled: false,
      prefetchEnabled: false,
      rumEnabled: false,
    },
  });
});

test("an empty exclusion list and 'off' are valid", () => {
  assert.deepEqual(
    validateSettingsInput({ optimizationEnabled: "false", excludedScripts: "" }),
    { value: { optimizationEnabled: false, excludedScripts: [], lazyEmbedsEnabled: false, prefetchEnabled: false, rumEnabled: false } },
  );
});

test("real-user monitoring: exact on/off and a listed sample rate (T-29)", () => {
  const ok = validateSettingsInput({ optimizationEnabled: "true", rumEnabled: "true", rumSampleRate: "25" });
  assert.equal(ok.value.rumEnabled, true);
  assert.equal(ok.value.rumSampleRate, 25);
  assert.equal("rumSampleRate" in validateSettingsInput({ optimizationEnabled: "true" }).value, false, "absent keeps the saved rate");
  for (const rumSampleRate of ["0", "7", "101", "abc", "-5"]) {
    assert.ok(validateSettingsInput({ optimizationEnabled: "true", rumSampleRate }).errors?.rumSampleRate, rumSampleRate);
  }
  assert.ok(validateSettingsInput({ optimizationEnabled: "true", rumEnabled: "yes" }).errors?.rumEnabled);
});

test("the toggle must be exactly true or false", () => {
  for (const value of [undefined, "", "on", "1", true, "TRUE"]) {
    const result = validateSettingsInput({ optimizationEnabled: value });
    assert.ok(result.errors?.optimizationEnabled, `accepted ${String(value)}`);
  }
});

test("refuses entries that could break out of the storefront JSON", () => {
  for (const entry of [
    "</script><script>alert(1)</script>",
    'cdn.example.com/"x',
    "cdn.example.com/x y",
    "cdn.example.com/'x",
    "cdn.example.com/`x`",
    "a\\b",
  ]) {
    const result = validateSettingsInput({
      optimizationEnabled: "true",
      excludedScripts: entry,
    });
    assert.ok(result.errors?.excludedScripts, `accepted ${entry}`);
  }
});

test("limits the number and length of entries", () => {
  const many = Array.from(
    { length: MAX_EXCLUDED_SCRIPTS + 1 },
    (_, i) => `cdn.example.com/${i}.js`,
  ).join("\n");
  assert.ok(
    validateSettingsInput({ optimizationEnabled: "true", excludedScripts: many })
      .errors?.excludedScripts,
  );
  assert.ok(
    validateSettingsInput({
      optimizationEnabled: "true",
      excludedScripts: `cdn.example.com/${"a".repeat(200)}`,
    }).errors?.excludedScripts,
  );
});

test("a non-text exclusion value is refused", () => {
  const result = validateSettingsInput({
    optimizationEnabled: "true",
    excludedScripts: { evil: true },
  });
  assert.ok(result.errors?.excludedScripts);
});

test("the storefront config holds only public runtime fields", () => {
  const config = toStorefrontConfig({
    id: "settings-id",
    shopId: "shop-id",
    shop: { domain: "secret.myshopify.com" },
    optimizationEnabled: true,
    excludedScripts: ["cdn.example.com/a.js"],
    lazyEmbedsEnabled: true,
    prefetchEnabled: false,
    rumEnabled: true,
    rumSampleRate: 25,
    configVersion: 7,
    syncedVersion: 6,
    syncError: "x",
  });

  assert.deepEqual(config, {
    schema: STOREFRONT_CONFIG_SCHEMA,
    enabled: true,
    version: 7,
    excludedScripts: ["cdn.example.com/a.js"],
    features: { lazyEmbeds: true, prefetch: false },
    rum: { enabled: true, sampleRate: 25 },
  });
});

test("a malformed stored record still produces a disabled, valid config", () => {
  const config = toStorefrontConfig({
    optimizationEnabled: "yes",
    excludedScripts: "not-an-array",
    configVersion: 1,
  });
  assert.equal(config.enabled, false);
  assert.deepEqual(config.excludedScripts, []);
  assert.deepEqual(config.features, { lazyEmbeds: false, prefetch: false });
});

test("optimization toggles are optional, but must be true or false when sent", () => {
  const on = validateSettingsInput({ optimizationEnabled: "true", excludedScripts: "", lazyEmbedsEnabled: "true", prefetchEnabled: "true" });
  assert.equal(on.value.lazyEmbedsEnabled, true);
  assert.equal(on.value.prefetchEnabled, true);
  for (const value of ["on", "1", "TRUE", "yes"]) {
    const result = validateSettingsInput({ optimizationEnabled: "true", excludedScripts: "", prefetchEnabled: value });
    assert.ok(result.errors?.prefetchEnabled, `accepted ${value}`);
  }
});

test("the server and the runtime use the same config schema", async () => {
  const { CONFIG_SCHEMA, SUPPORTED_CONFIG_SCHEMAS } = await import("../storefront/src/config.js");
  assert.equal(STOREFRONT_CONFIG_SCHEMA, CONFIG_SCHEMA);
  assert.ok(SUPPORTED_CONFIG_SCHEMAS.includes(1), "configs published before Phase 3 stay readable");
});
