// T-13: structured diagnostics from Lighthouse 13 insight audits, checked
// against a trimmed real PageSpeed response (see the fixture's _note).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  extractInsights,
  parsePageSpeedResponse,
} from "../app/services/psi-report.server.js";
import { mockPsiResponse } from "./fixtures/psi-response.js";

const realResponse = JSON.parse(
  readFileSync(new URL("./fixtures/psi-lh13-insights.json", import.meta.url), "utf8"),
);

test("reads the LCP element, phases and checklist from a real response", () => {
  const { lcp } = extractInsights(realResponse.lighthouseResult);
  assert.equal(
    lcp.element.selector,
    "ul.swiper-wrapper > li.swiper-slide > span.hidden > img.block",
  );
  assert.match(lcp.element.snippet, /^<img /);
  assert.deepEqual(
    lcp.phases.map((phase) => phase.subpart),
    ["timeToFirstByte", "resourceLoadDelay", "resourceLoadDuration", "elementRenderDelay"],
  );
  assert.equal(lcp.phases[3].durationMs, 2977.721);
  assert.deepEqual(lcp.checklist, {
    eagerlyLoaded: true,
    requestDiscoverable: true,
    priorityHinted: false,
  });
});

test("reads render-blocking requests, keeping missing durations as null", () => {
  const { renderBlocking } = extractInsights(realResponse.lighthouseResult);
  assert.equal(renderBlocking.length, 4);
  assert.deepEqual(renderBlocking[0], {
    url: "https://store.example/cdn/shop/t/4159/assets/theme.css",
    transferBytes: 32953,
    durationMs: 316,
  });
  assert.equal(renderBlocking[1].durationMs, null);
});

test("summarises third parties by vendor, most main-thread time first", () => {
  const { thirdParties } = extractInsights(realResponse.lighthouseResult);
  assert.ok(thirdParties.length > 0);
  assert.equal(thirdParties[0].entity, "Google Tag Manager");
  for (let i = 1; i < thirdParties.length; i += 1) {
    assert.ok(thirdParties[i - 1].mainThreadMs >= thirdParties[i].mainThreadMs);
  }
  assert.equal("subItems" in thirdParties[0], false);
});

test("lists oversized images with Lighthouse's reasons", () => {
  const { images } = extractInsights(realResponse.lighthouseResult);
  assert.equal(images.length, 4);
  assert.equal(images[0].wastedBytes, 884317);
  assert.ok(images[0].reasons[0].startsWith("Using a modern image format"));
});

test("parsePageSpeedResponse includes insights", () => {
  const report = parsePageSpeedResponse(realResponse);
  assert.equal(report.insights.lcp.phases.length, 4);
});

test("returns empty parts, never invented values, when insights are missing", () => {
  assert.deepEqual(extractInsights(mockPsiResponse().lighthouseResult), {
    lcp: null,
    renderBlocking: [],
    thirdParties: [],
    images: [],
  });
  assert.deepEqual(extractInsights(undefined), {
    lcp: null,
    renderBlocking: [],
    thirdParties: [],
    images: [],
  });
});

test("ignores malformed items and truncates long text", () => {
  const insights = extractInsights({
    audits: {
      "render-blocking-insight": {
        details: { items: [{ url: 42 }, { url: `https://x.example/${"a".repeat(500)}` }] },
      },
      "lcp-discovery-insight": {
        details: { items: [{ type: "node", selector: "img", snippet: "x".repeat(900) }] },
      },
    },
  });
  assert.equal(insights.renderBlocking.length, 1);
  assert.equal(insights.renderBlocking[0].url.length, 300);
  assert.equal(insights.lcp.element.snippet.length, 300);
  assert.equal(insights.lcp.checklist, null);
});
