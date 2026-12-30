/* eslint-env node */
// The Admin API version is written in three places that Shopify tooling reads
// separately. This test keeps them in step and makes sure the version is one
// the installed Shopify library knows.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ApiVersion } from "@shopify/shopify-app-react-router/server";

const read = (path) => fs.readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// "ApiVersion.July26" in source code -> "2026-07".
function versionFromSource(path, pattern) {
  const match = read(path).match(pattern);
  assert.ok(match, `no API version found in ${path}`);
  const value = ApiVersion[match[1]];
  assert.ok(value, `${path} uses ApiVersion.${match[1]}, which the installed library does not know`);
  return value;
}

test("the Admin API, webhooks and GraphQL tooling use the same API version", () => {
  const app = versionFromSource(
    "app/shopify.server.js",
    /const API_VERSION = ApiVersion\.(\w+);/,
  );
  const graphqlTooling = versionFromSource(
    ".graphqlrc.js",
    /apiVersion: ApiVersion\.(\w+)/,
  );
  const webhooks = read("shopify.app.konvert-speed-booster.toml").match(
    /^api_version = "([\d-]+)"/m,
  )?.[1];

  assert.equal(webhooks, app, "shopify.app.konvert-speed-booster.toml [webhooks] api_version");
  assert.equal(graphqlTooling, app, ".graphqlrc.js apiVersion");
});

test("API_VERSION is the only version used by the server code", () => {
  const source = read("app/shopify.server.js");
  const uses = source.match(/ApiVersion\.\w+/g) ?? [];
  assert.equal(uses.length, 1, "set the version once, in API_VERSION");
});
