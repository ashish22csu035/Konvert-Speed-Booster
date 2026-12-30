// T-31: Fix Center rules v1, checked against the trimmed real PageSpeed
// fixture and hand-made scan rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { parsePageSpeedResponse } from "../app/services/psi-report.server.js";
import {
  auditIssues,
  buildFixList,
  findResolved,
  scanIssues,
} from "../app/fixes/rules.js";
import { RULES } from "../storefront/src/rules.js";

const realResponse = JSON.parse(
  readFileSync(new URL("./fixtures/psi-lh13-insights.json", import.meta.url), "utf8"),
);

function auditFrom(response, overrides = {}) {
  const { scores, finalUrl, ...report } = parsePageSpeedResponse(response);
  void scores;
  void finalUrl;
  return { id: "a1", device: "MOBILE", requestedUrl: "https://store.example/", report, ...overrides };
}

const REQUIRED_FIELDS = ["id", "title", "area", "severity", "evidence", "cause", "fix", "impact", "risk", "verification"];

test("every issue from the real fixture has evidence, cause, fix, impact, risk and verification", () => {
  const issues = auditIssues(auditFrom(realResponse));
  assert.ok(issues.length >= 4);
  for (const issue of issues) {
    for (const field of REQUIRED_FIELDS) assert.ok(issue[field] !== undefined, `${issue.id}.${field}`);
    assert.ok(issue.evidence.length > 0, `${issue.id} has evidence`);
    assert.ok(issue.fix.length > 0);
    assert.ok(issue.verification.length > 0);
    assert.ok(["low", "medium", "high"].includes(issue.risk.level));
  }
});

test("detects what the real response shows, with its own values as evidence", () => {
  const issues = auditIssues(auditFrom(realResponse));
  const ids = issues.map((issue) => issue.id);
  // The fixture's checklist: eagerly loaded true, discoverable true, priority false.
  assert.ok(ids.includes("lcp-no-fetchpriority"));
  assert.ok(!ids.includes("lcp-lazy-loaded"));
  assert.ok(!ids.includes("lcp-not-discoverable"));
  assert.ok(ids.includes("lcp-render-delay"));
  assert.ok(ids.includes("render-blocking"));
  assert.ok(ids.includes("third-party-main-thread"));
  assert.ok(ids.includes("oversized-images"));

  const blocking = issues.find((issue) => issue.id === "render-blocking");
  assert.equal(blocking.evidence[0].label, "https://store.example/cdn/shop/t/4159/assets/theme.css");
  const lcp = issues.find((issue) => issue.id === "lcp-no-fetchpriority");
  assert.equal(lcp.evidence[0].value, "ul.swiper-wrapper > li.swiper-slide > span.hidden > img.block");
});

test("never names theme files or line numbers that were not observed", () => {
  const text = JSON.stringify(auditIssues(auditFrom(realResponse)));
  assert.doesNotMatch(text, /sections\/[\w-]+\.liquid|snippets\/|line \d+/i);
});

test("an audit without insights or bad metrics gives no issues", () => {
  assert.deepEqual(auditIssues({ report: { metrics: { cls: 0.02, tbtMs: 100, ttfbMs: 200 } } }), []);
  assert.deepEqual(auditIssues(null), []);
});

test("metric rules use the saved values", () => {
  const issues = auditIssues({ report: { metrics: { cls: 0.3, tbtMs: 700, ttfbMs: 1300 } } });
  const byId = Object.fromEntries(issues.map((issue) => [issue.id, issue]));
  assert.equal(byId["layout-shift"].evidence[0].value, "0.30");
  assert.equal(byId["layout-shift"].severity, "high");
  assert.equal(byId["slow-server-response"].evidence[0].value, "1.30 s");
  assert.equal(byId["long-blocking-time"].severity, "medium");
});

const reasonOf = (id) => RULES.find((rule) => rule.id === id).reason;

test("scan recommendations are grouped by storefront rule", () => {
  const scan = { id: "s1", createdAt: "2026-12-18T00:00:00Z" };
  const resources = [
    { url: "https://a.example/x.js", reason: reasonOf("defer-blocking-third-party-script"), recommendation: "Ask vendor A." },
    { url: "https://b.example/y.js", reason: reasonOf("defer-blocking-third-party-script"), recommendation: "Ask vendor B." },
    { url: "https://www.youtube.com/embed/1", reason: reasonOf("lazy-video-embed"), recommendation: "Turn on." },
    { url: "https://c.example/z.js", reason: "Unrecognised", recommendation: "?" },
  ];
  const issues = scanIssues(scan, resources);
  assert.equal(issues.length, 2);
  const blocking = issues.find((issue) => issue.id === "scan-defer-blocking-third-party-script");
  assert.equal(blocking.evidence.length, 2);
  assert.match(blocking.title, /\(2\)$/);
  assert.match(blocking.impact, /^Not measured/);
  assert.deepEqual(scanIssues(null, resources), []);
});

test("buildFixList sorts by severity", () => {
  const list = buildFixList({ audit: auditFrom(realResponse) });
  const order = { high: 0, medium: 1, low: 2 };
  for (let i = 1; i < list.length; i += 1) {
    assert.ok(order[list[i - 1].severity] <= order[list[i].severity]);
  }
});

test("an issue counts as resolved only when a later audit no longer detects it", () => {
  const previous = { report: { metrics: { cls: 0.3 } } };
  const latest = { report: { metrics: { cls: 0.05 } } };
  assert.deepEqual(findResolved(latest, previous).map((item) => item.id), ["layout-shift"]);
  assert.deepEqual(findResolved(previous, previous), []);
  assert.deepEqual(findResolved(latest, null), []);
});
