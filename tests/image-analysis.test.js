// T-32 option A: read-only image analysis.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { analyseImages, isShopifyCdn } from "../app/images/analysis.js";
import { parsePageSpeedResponse } from "../app/services/psi-report.server.js";
import { RULES } from "../storefront/src/rules.js";

const realResponse = JSON.parse(
  readFileSync(new URL("./fixtures/psi-lh13-insights.json", import.meta.url), "utf8"),
);

test("recognises Shopify CDN images", () => {
  assert.equal(isShopifyCdn("https://store.example/cdn/shop/files/a.jpg"), true);
  assert.equal(isShopifyCdn("//cdn.shopify.com/s/files/a.jpg"), true);
  assert.equal(isShopifyCdn("https://cdn.vendor.example/brand/a.png"), false);
});

test("uses only Lighthouse's own estimates from the real fixture", () => {
  const report = parsePageSpeedResponse(realResponse);
  const analysis = analyseImages({ report });
  assert.equal(analysis.lighthouse.length, 4);
  const expected = report.insights.images.reduce((sum, image) => sum + image.wastedBytes, 0);
  assert.equal(analysis.lighthouseWastedBytes, expected);
  assert.equal(analysis.lighthouse[0].shopifyCdn, false);
  assert.equal(analysis.lighthouse[2].shopifyCdn, true);
});

test("empty inputs give empty results, not zeros", () => {
  assert.deepEqual(analyseImages(null, []), { lighthouse: [], lighthouseWastedBytes: null, scan: [] });
});

test("keeps only image findings from the scan", () => {
  const reason = (id) => RULES.find((rule) => rule.id === id).reason;
  const analysis = analyseImages(null, [
    { url: "https://store.example/cdn/shop/files/a.jpg", reason: reason("oversized-image"), recommendation: "Smaller." },
    { url: "https://a.example/x.js", reason: reason("defer-blocking-third-party-script"), recommendation: "Ask." },
  ]);
  assert.deepEqual(analysis.scan.map((item) => item.ruleId), ["oversized-image"]);
});
