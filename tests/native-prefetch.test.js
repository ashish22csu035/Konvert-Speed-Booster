/* eslint-env node */
// Native prefetch evidence (app/prefetch/native-rules.js) and how the admin
// reports prefetching (app/prefetch/status.js): Shopify's rules found, status
// unknown, never "absent", and never "Konvert is prefetching" from the
// setting alone.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  MAX_HEADER_LENGTH,
  NATIVE_PREFETCH_STATES,
  pageEvidence,
  parseSpeculationRulesHeader,
  summarizeNativePrefetch,
} from "../app/prefetch/native-rules.js";
import { PREFETCH_OUTCOMES, describePrefetch } from "../app/prefetch/status.js";

const SHOPIFY_RULES = "/cdn/shopifycloud/storefront/assets/storefront/storefronts.moderate.specrules-eb468f32.json";
const HEADER = `"${SHOPIFY_RULES}"`;
const scan = (pages, overrides = {}) => ({ status: "COMPLETED", createdAt: new Date("2026-12-28T10:00:00Z"), errorCode: null, pages, ...overrides });
const read = (path, pageType, header, tags) => ({ path, pageType, resourceCount: 1, nativeRules: pageEvidence(header, tags) });

test("the Speculation-Rules header is parsed as a list of rule-set URLs", () => {
  assert.deepEqual(parseSpeculationRulesHeader(HEADER), [SHOPIFY_RULES]);
  assert.deepEqual(parseSpeculationRulesHeader('"/a.json?v=1", "https://x.example/b.json#c"'), ["/a.json", "https://x.example/b.json"]);
  assert.deepEqual(parseSpeculationRulesHeader('"/1","/2","/3","/4","/5","/6"').length, 5);
  for (const value of [undefined, null, 1, "", "no quotes"]) assert.deepEqual(parseSpeculationRulesHeader(value), []);
});

test("page evidence keeps the header (clipped) and the number of rules tags", () => {
  assert.deepEqual(pageEvidence(HEADER, 1), { header: HEADER, ruleSets: [SHOPIFY_RULES], tags: 1 });
  assert.deepEqual(pageEvidence(null, 0), { header: null, ruleSets: [], tags: 0 });
  assert.deepEqual(pageEvidence("   ", -1), { header: null, ruleSets: [], tags: 0 });
  assert.equal(pageEvidence(`"${"/x".repeat(400)}"`, 0).header.length, MAX_HEADER_LENGTH);
});

test("native rules are 'present' when a header or a rules tag was seen", () => {
  const header = summarizeNativePrefetch(scan([read("/", "home", HEADER, 0), read("/products/a", "product", null, 0)]));
  assert.equal(header.state, NATIVE_PREFETCH_STATES.PRESENT);
  assert.equal(header.shopifyRules, true);
  assert.deepEqual(header.pages.map((page) => page.status), ["present", "not-observed"]);

  // An empty {} tag in the HTML counts too: Shopify prints it next to its header.
  const tagOnly = summarizeNativePrefetch(scan([read("/", "home", null, 1)]));
  assert.equal(tagOnly.state, NATIVE_PREFETCH_STATES.PRESENT);
  assert.equal(tagOnly.shopifyRules, false, "a tag alone does not say whose rules they are");
});

test("not seeing native rules is never treated as their absence", () => {
  const silent = summarizeNativePrefetch(scan([read("/", "home", null, 0), read("/products/a", "product", null, 0), read("/collections/c", "collection", null, 0)]));
  assert.equal(silent.state, NATIVE_PREFETCH_STATES.NOT_OBSERVED);
  assert.ok(!Object.values(NATIVE_PREFETCH_STATES).includes("absent"), "there is no 'absent' state");

  const failed = summarizeNativePrefetch(scan([], { status: "FAILED", errorCode: "PASSWORD_PAGE" }));
  assert.equal(failed.state, NATIVE_PREFETCH_STATES.CHECK_FAILED);
  assert.equal(failed.errorCode, "PASSWORD_PAGE");

  const partial = summarizeNativePrefetch(scan([read("/", "home", null, 0), { path: "/products/a", pageType: "product", resourceCount: 0, errorCode: "TIMEOUT" }]));
  assert.deepEqual(partial.pages.map((page) => [page.status, page.errorCode]), [["not-observed", null], ["failed", "TIMEOUT"]]);

  // Scans from before this evidence was recorded have pages without it.
  const old = summarizeNativePrefetch(scan([{ path: "/", pageType: "home", resourceCount: 3 }]));
  assert.equal(old.pages[0].status, "not-recorded");
  assert.equal(old.state, NATIVE_PREFETCH_STATES.NOT_OBSERVED);

  assert.equal(summarizeNativePrefetch(null).state, NATIVE_PREFETCH_STATES.NOT_CHECKED);
  assert.equal(summarizeNativePrefetch(scan("not an array")).pages.length, 0);
});

test("the admin separates native prefetch, unknown status, and the setting", () => {
  const synced = { optimizationEnabled: true, prefetchEnabled: true, configVersion: 4, syncedVersion: 4 };
  const present = summarizeNativePrefetch(scan([read("/", "home", HEADER, 1), read("/products/a", "product", null, 0)]));

  const native = describePrefetch(synced, present);
  assert.equal(native.state, "native-detected");
  assert.equal(native.label, "Shopify native prefetch detected");
  assert.match(native.message, /found on 1 of 2 scanned pages/);
  assert.match(native.message, /adds no rules of its own/);

  const cases = [
    [summarizeNativePrefetch(scan([read("/", "home", null, 0)])), /does not show that they are missing/],
    [summarizeNativePrefetch(scan([], { status: "FAILED" })), /could not read the storefront/],
    [summarizeNativePrefetch(null), /No server scan has run yet/],
    [null, /No server scan has run yet/],
  ];
  for (const [evidence, message] of cases) {
    const status = describePrefetch(synced, evidence);
    assert.equal(status.state, "unknown");
    assert.equal(status.label, "Status unknown");
    assert.match(status.message, message);
  }

  assert.equal(describePrefetch({ ...synced, prefetchEnabled: false }, present).state, "off");
  assert.equal(describePrefetch({ ...synced, optimizationEnabled: false }, present).state, "off");
  assert.equal(describePrefetch({ ...synced, syncedVersion: 3 }, present).state, "waiting");

  for (const settings of [synced, { ...synced, prefetchEnabled: false }, { ...synced, syncedVersion: 3 }]) {
    for (const evidence of [present, null]) {
      const status = describePrefetch(settings, evidence);
      assert.equal(status.konvertRules, false, "Konvert's own rules are never reported as active");
      assert.doesNotMatch(status.message, /Konvert is prefetching|Konvert prefetches/);
    }
  }
});

test("every runtime prefetch decision has an explanation", () => {
  const source = fs.readFileSync(new URL("../storefront/src/prefetch.js", import.meta.url), "utf8");
  const runtimeReasons = [...source.matchAll(/reason: "([a-z-]+)"/g)].map((match) => match[1]);
  assert.ok(runtimeReasons.length >= 7);
  const explained = PREFETCH_OUTCOMES.map((outcome) => outcome.reason);
  for (const reason of runtimeReasons) assert.ok(explained.includes(reason), reason);
});
