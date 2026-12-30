/**
 * @file Fix Center rules v1 (T-31). Pure and browser-safe.
 *
 * Turns saved evidence — the latest PageSpeed audit (report.insights,
 * metrics, diagnostics; see services/psi-report.server.js) and the latest
 * resource scan (ScannedResource rows) — into issues. Every issue carries:
 *
 * - evidence: values copied from the saved audit or scan, never estimated;
 * - cause, fix steps, impact, risk and verification steps.
 *
 * Nothing here edits the theme or any setting. Fix steps never name theme
 * files or line numbers, because neither PageSpeed nor the scanner reports
 * them; they point at the element or URL that was actually observed. An
 * issue only counts as fixed when a later audit of the same page and device
 * no longer detects it (see findResolved), never because a button was
 * clicked.
 */
import { RULES as STOREFRONT_RULES } from "../../storefront/src/rules.js";

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);

const ms = (value) => (value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`);
// Same style as resources/format.js formatBytes, so both pages agree.
const kb = (bytes) =>
  bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${(bytes / 1024).toFixed(1)} KB`;

const MAX_EVIDENCE = 5;

// Thresholds follow Google's "good" limits for lab values where they exist.
export const THRESHOLDS = {
  ttfbMs: 600,
  cls: 0.1,
  tbtMs: 600,
  renderDelayMs: 1000,
  thirdPartyMainThreadMs: 250,
  imageWasteBytes: 100 * 1024,
};

export const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 };

/** Lighthouse's estimate for a diagnostic, as text, or null. */
function lighthouseEstimate(report, auditId) {
  const diagnostic = (report?.diagnostics ?? []).find((item) => item.id === auditId);
  if (!diagnostic) return null;
  const parts = Object.entries(diagnostic.metricSavings ?? {})
    .filter(([name]) => name !== "CLS")
    .map(([name, value]) => `${name} −${ms(value)}`);
  if (diagnostic.metricSavings?.CLS) parts.push(`CLS −${diagnostic.metricSavings.CLS.toFixed(2)}`);
  if (diagnostic.savingsBytes) parts.push(`−${kb(diagnostic.savingsBytes)}`);
  if (parts.length === 0 && diagnostic.displayValue) parts.push(diagnostic.displayValue);
  return parts.length > 0 ? `Lighthouse estimate for this test: ${parts.join(", ")}` : null;
}

const NO_ESTIMATE = "Lighthouse gave no estimate for this issue; the effect can only be measured by auditing again after the change.";

const reauditSteps = (extra) => [
  "After the change, run a new audit of the same page on the same device from the Audits page.",
  extra,
  "Compare the result with this audit in the report's \"Before and after\" section; a single run varies, so check a second run before drawing conclusions.",
];

// ---------------------------------------------------------------------------
// Rules on the latest audit. Each returns an issue or null.
// ---------------------------------------------------------------------------

const AUDIT_RULES = [
  {
    id: "lcp-lazy-loaded",
    check(report) {
      const lcp = report?.insights?.lcp;
      if (lcp?.checklist?.eagerlyLoaded !== false) return null;
      return {
        title: "The main (LCP) image is lazy-loaded",
        area: "Largest Contentful Paint",
        severity: "high",
        evidence: lcpElementEvidence(lcp),
        cause: "The element that finishes the page's largest paint has loading=\"lazy\", so the browser waits until layout before downloading it.",
        fix: [
          "In the theme editor, find the section that renders the element shown in the evidence (usually the first banner or slideshow).",
          "Make that image load eagerly: remove loading=\"lazy\" from it, or use the section's setting for the first image if the theme has one.",
          "Change only this first-screen image; images further down should stay lazy.",
        ],
        impact: lighthouseEstimate(report, "lcp-discovery-insight") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low: one image starts downloading earlier. Test the change on a duplicate, unpublished theme first." },
        verification: reauditSteps("In the new report, \"LCP image is not lazy-loaded\" should show Pass."),
      };
    },
  },
  {
    id: "lcp-no-fetchpriority",
    check(report) {
      const lcp = report?.insights?.lcp;
      if (lcp?.checklist?.priorityHinted !== false) return null;
      if (!/^<img\b/i.test(lcp.element?.snippet ?? "")) return null;
      return {
        title: "The main (LCP) image is not prioritised",
        area: "Largest Contentful Paint",
        severity: "medium",
        evidence: lcpElementEvidence(lcp),
        cause: "Without fetchpriority=\"high\", the browser treats the first-screen image like any other image and may download it after less important files.",
        fix: [
          "In the theme code for the section shown in the evidence, add fetchpriority=\"high\" to that one image.",
          "Do not add it to more than one or two images per page; prioritising everything prioritises nothing.",
        ],
        impact: lighthouseEstimate(report, "lcp-discovery-insight") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low: a hint the browser may ignore. Test on a duplicate, unpublished theme first." },
        verification: reauditSteps("In the new report, \"LCP image has fetchpriority=high\" should show Pass."),
      };
    },
  },
  {
    id: "lcp-not-discoverable",
    check(report) {
      const lcp = report?.insights?.lcp;
      if (lcp?.checklist?.requestDiscoverable !== false) return null;
      return {
        title: "The main (LCP) image is not in the initial HTML",
        area: "Largest Contentful Paint",
        severity: "high",
        evidence: lcpElementEvidence(lcp),
        cause: "The browser only learns about the image after a script or stylesheet runs (for example a JavaScript slider or a CSS background), which delays its download.",
        fix: [
          "Render the first-screen image as a normal <img> tag in the section's HTML rather than inserting it with JavaScript or as a CSS background.",
          "If the theme's slideshow builds its slides with JavaScript, consider a static first slide or ask the theme developer.",
        ],
        impact: lighthouseEstimate(report, "lcp-discovery-insight") ?? NO_ESTIMATE,
        risk: { level: "medium", text: "Medium: changes how a section renders. Test on a duplicate, unpublished theme and check the section on mobile and desktop." },
        verification: reauditSteps("In the new report, \"LCP resource is discoverable in the initial HTML\" should show Pass."),
      };
    },
  },
  {
    id: "lcp-render-delay",
    check(report) {
      const phases = report?.insights?.lcp?.phases ?? [];
      const delay = phases.find((phase) => phase.subpart === "elementRenderDelay");
      if (!delay || delay.durationMs < THRESHOLDS.renderDelayMs) return null;
      const largest = phases.reduce((max, phase) => (phase.durationMs > max.durationMs ? phase : max), phases[0]);
      if (largest.subpart !== "elementRenderDelay") return null;
      return {
        title: "The main content waits a long time to appear after downloading",
        area: "Largest Contentful Paint",
        severity: "medium",
        evidence: phases.map((phase) => ({ label: phase.label, value: ms(phase.durationMs) })),
        cause: "Most of the LCP time is spent after the content is available: render-blocking files, scripts that build the first section, or entrance animations hold it back.",
        fix: [
          "Check the render-blocking requests issue below, if present.",
          "Turn off entrance animations (fade-in, slide-in) for the first section in the theme editor, if the theme offers them.",
          "Avoid first-screen sections that only appear after a script has run.",
        ],
        impact: lighthouseEstimate(report, "lcp-breakdown-insight") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low for theme settings such as animations; test any code change on a duplicate, unpublished theme." },
        verification: reauditSteps("The \"Element render delay\" phase in the new report should be shorter."),
      };
    },
  },
  {
    id: "render-blocking",
    check(report) {
      const items = report?.insights?.renderBlocking ?? [];
      if (items.length === 0) return null;
      return {
        title: `${items.length} request${items.length === 1 ? "" : "s"} block the first render`,
        area: "Render-blocking resources",
        severity: items.some((item) => (item.durationMs ?? 0) >= 300) ? "high" : "medium",
        evidence: items.slice(0, MAX_EVIDENCE).map((item) => ({
          label: item.url,
          value: [isNumber(item.transferBytes) ? kb(item.transferBytes) : null, isNumber(item.durationMs) ? ms(item.durationMs) : null]
            .filter(Boolean)
            .join(" · ") || "No size or time reported",
        })),
        cause: "The browser must download these stylesheets or scripts before it can show anything.",
        fix: [
          "For files from apps, check in Resources which app adds them and ask its developer whether they can load later, or remove apps you no longer use.",
          "For the theme's own stylesheets, keep them: deferring core CSS causes unstyled flashes. Ask the theme developer whether unused CSS can be split out.",
          "Konvert does not defer these automatically: holding back scripts and styles can break the store.",
        ],
        impact: lighthouseEstimate(report, "render-blocking-insight") ?? NO_ESTIMATE,
        risk: { level: "medium", text: "Medium: loading a stylesheet or script later can change how the page looks or works. Test on a duplicate, unpublished theme." },
        verification: reauditSteps("The changed files should no longer appear under \"Render-blocking requests\" in the new report."),
        link: { href: "/app/resources", label: "See which files load" },
      };
    },
  },
  {
    id: "third-party-main-thread",
    check(report) {
      const items = (report?.insights?.thirdParties ?? []).filter((item) => isNumber(item.mainThreadMs));
      const total = items.reduce((sum, item) => sum + item.mainThreadMs, 0);
      if (total < THRESHOLDS.thirdPartyMainThreadMs) return null;
      return {
        title: `Third-party code used ${ms(total)} of main-thread time`,
        area: "Third-party code",
        severity: total >= 1000 ? "high" : "medium",
        evidence: items.slice(0, MAX_EVIDENCE).map((item) => ({
          label: item.entity,
          value: [ms(item.mainThreadMs), isNumber(item.transferBytes) ? kb(item.transferBytes) : null].filter(Boolean).join(" · "),
        })),
        cause: "Scripts from apps, analytics and other vendors run on the same thread that responds to taps and scrolls.",
        fix: [
          "Review the vendors listed. Remove apps and tracking tags you no longer use (in Shopify admin, or in your tag manager).",
          "For tag managers, check which tags fire on every page and whether they all need to.",
          "Konvert does not delay analytics, pixels or app scripts automatically.",
        ],
        impact: NO_ESTIMATE,
        risk: { level: "medium", text: "Medium: removing a script removes what it does (tracking, reviews, chat). Confirm with whoever relies on it." },
        verification: reauditSteps("The vendor's main-thread time under \"Third-party code\" should drop or disappear."),
        link: { href: "/app/resources", label: "See which files load" },
      };
    },
  },
  {
    id: "oversized-images",
    check(report) {
      const items = report?.insights?.images ?? [];
      const waste = items.reduce((sum, item) => sum + (item.wastedBytes ?? 0), 0);
      if (waste < THRESHOLDS.imageWasteBytes) return null;
      return {
        title: `Images could be about ${kb(waste)} smaller`,
        area: "Image optimization",
        severity: waste >= 500 * 1024 ? "high" : "medium",
        evidence: items.slice(0, MAX_EVIDENCE).map((item) => ({
          label: item.url,
          value: [isNumber(item.totalBytes) ? kb(item.totalBytes) : null, isNumber(item.wastedBytes) ? `could save ${kb(item.wastedBytes)}` : null]
            .filter(Boolean)
            .join(" · "),
        })),
        cause: "These images are larger than they are displayed or use older formats, as reported by Lighthouse.",
        fix: [
          "For images on Shopify's CDN (cdn/shop/...), make sure the theme requests a width close to the displayed size; Shopify then serves resized WebP/AVIF automatically.",
          "For images uploaded at very large sizes, upload a smaller version in Shopify admin. Konvert does not replace images.",
          "For images from other domains (apps, ad tools), ask that vendor.",
        ],
        impact: lighthouseEstimate(report, "image-delivery-insight") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low for theme width settings; replacing product images must keep their order, alt text and variant links." },
        verification: reauditSteps("The images should no longer appear under \"Images that could be smaller\" in the new report."),
        link: { href: "/app/image-optimizer", label: "Open Image Optimizer" },
      };
    },
  },
  {
    id: "slow-server-response",
    check(report) {
      const value = report?.metrics?.ttfbMs;
      if (!isNumber(value) || value < THRESHOLDS.ttfbMs) return null;
      return {
        title: "The store's HTML takes long to arrive",
        area: "Server response",
        severity: value >= 1200 ? "high" : "medium",
        evidence: [{ label: "Server response time (lab)", value: ms(value) }],
        cause: "Shopify builds the page before sending it. Complex Liquid (large loops, many sections or app blocks) makes that slower; a single lab run can also be slow by chance.",
        fix: [
          "Run the audit again to confirm it is consistent.",
          "Reduce the number of sections and app blocks on this page, and products shown per collection grid or slider.",
          "Ask the theme developer to check for heavy Liquid loops using Shopify's Theme Inspector.",
        ],
        impact: lighthouseEstimate(report, "server-response-time") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low: removing sections changes the page's content, so review with whoever manages it." },
        verification: reauditSteps("Server response time in the new report should be below 600 ms."),
      };
    },
  },
  {
    id: "layout-shift",
    check(report) {
      const value = report?.metrics?.cls;
      if (!isNumber(value) || value <= THRESHOLDS.cls) return null;
      return {
        title: "Content moves while the page loads",
        area: "Layout shifts",
        severity: value > 0.25 ? "high" : "medium",
        evidence: [{ label: "Cumulative Layout Shift (lab)", value: value.toFixed(2) }],
        cause: "Images, embeds, banners or fonts appear without reserved space and push content down.",
        fix: [
          "Give images and embeds width and height (or an aspect ratio) in the theme.",
          "Reserve space for announcement bars and app widgets that appear after loading.",
        ],
        impact: lighthouseEstimate(report, "cls-culprits-insight") ?? NO_ESTIMATE,
        risk: { level: "low", text: "Low: size attributes do not change behaviour. Test on a duplicate, unpublished theme." },
        verification: reauditSteps("Cumulative Layout Shift in the new report should be 0.1 or less."),
      };
    },
  },
  {
    id: "long-blocking-time",
    check(report) {
      const value = report?.metrics?.tbtMs;
      if (!isNumber(value) || value < THRESHOLDS.tbtMs) return null;
      return {
        title: "Scripts keep the page busy",
        area: "JavaScript execution",
        severity: value >= 1200 ? "high" : "medium",
        evidence: [{ label: "Total Blocking Time (lab)", value: ms(value) }],
        cause: "Long JavaScript tasks stop the page from responding while it loads.",
        fix: [
          "Check the third-party code issue, if present, and Resources for scripts that load on every page.",
          "Remove apps you no longer use; uninstalling an app does not always remove its code, so check the theme for leftovers with the app's developer.",
        ],
        impact: lighthouseEstimate(report, "bootup-time") ?? NO_ESTIMATE,
        risk: { level: "medium", text: "Medium: removing scripts removes their features." },
        verification: reauditSteps("Total Blocking Time in the new report should be lower."),
        link: { href: "/app/resources", label: "See which files load" },
      };
    },
  },
];

function lcpElementEvidence(lcp) {
  const evidence = [];
  if (lcp?.element?.selector) evidence.push({ label: "Element", value: lcp.element.selector });
  if (lcp?.element?.snippet) evidence.push({ label: "HTML (as reported by Lighthouse)", value: lcp.element.snippet });
  return evidence;
}

/**
 * Issues from one saved audit.
 *
 * @param {object | null} audit A COMPLETED AuditRun with `report`.
 * @returns {object[]} Each with `id`, `source: "audit"` and the fields above.
 */
export function auditIssues(audit) {
  if (!audit?.report) return [];
  return AUDIT_RULES.map((rule) => {
    const issue = rule.check(audit.report);
    return issue ? { id: rule.id, source: "audit", ...issue } : null;
  }).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Rules on the latest resource scan, grouped by the storefront rule that
// produced each recommendation (matched by its stored reason text).
// ---------------------------------------------------------------------------

const SCAN_ISSUES = {
  "lazy-video-embed": {
    title: "Video players load with the page",
    area: "Third-party embeds",
    severity: "medium",
    fix: ["Turn on \"Lazy-load video embeds\" in Settings. Konvert then loads eligible YouTube and Vimeo players when visitors scroll near them, keeping their space reserved."],
    risk: { level: "low", text: "Low: verified and reversible; players controlled by page scripts, autoplaying or inside forms are skipped. Try it on a duplicate, unpublished theme first." },
    verification: ["Turn the setting on and run a new scan or audit.", "Open the page and check each video still plays."],
    link: { href: "/app/settings", label: "Open Settings" },
  },
  "defer-blocking-third-party-script": {
    title: "Third-party scripts block the page",
    area: "Render-blocking resources",
    severity: "high",
    fix: ["Ask each vendor whether its script can load with async or defer, or through a Shopify app embed.", "Konvert does not defer scripts automatically."],
    risk: { level: "medium", text: "Medium: a script loaded later may miss events it expects. The vendor should confirm the change." },
    verification: ["Run a new resource scan: the script should no longer be listed as blocking."],
    link: { href: "/app/resources", label: "See which files load" },
  },
  "lazy-offscreen-image": {
    title: "Images below the first screen load immediately",
    area: "Image optimization",
    severity: "low",
    fix: ["Add loading=\"lazy\" to these images in the theme. Do not add it to the first-screen image."],
    risk: { level: "low", text: "Low: give lazy images width and height so they do not cause layout shifts." },
    verification: ["Run a new resource scan in the browser: the images should no longer be listed."],
  },
  "eager-first-screen-image": {
    title: "A first-screen image is lazy-loaded",
    area: "Largest Contentful Paint",
    severity: "high",
    fix: ["Remove loading=\"lazy\" from this image in the theme."],
    risk: { level: "low", text: "Low: one image starts downloading earlier." },
    verification: ["Run a new resource scan in the browser and a new audit of the page."],
  },
  "oversized-image": {
    title: "Images are much larger than displayed",
    area: "Image optimization",
    severity: "medium",
    fix: ["Request a width closer to the displayed size in the theme, or upload a smaller image. Konvert does not replace images."],
    risk: { level: "low", text: "Low for theme width settings." },
    verification: ["Run a new resource scan in the browser: the images should no longer be listed."],
    link: { href: "/app/image-optimizer", label: "Open Image Optimizer" },
  },
  "preconnect-third-party-font": {
    title: "Fonts load from another domain",
    area: "Fonts",
    severity: "low",
    fix: ["Add a preconnect hint for the font host near the top of the theme, or host the font on Shopify."],
    risk: { level: "low", text: "Low: a hint only." },
    verification: ["Run a new audit and compare First Contentful Paint."],
  },
};

const ruleIdByReason = new Map(STOREFRONT_RULES.map((rule) => [rule.reason, rule.id]));

/**
 * Issues from one resource scan's recommendations.
 *
 * @param {{ id: string, createdAt: Date | string } | null} scan
 * @param {{ url: string, vendor: string, kind: string, reason: string,
 *   recommendation: string, sizeBytes: number | null }[]} resources The
 *   scan's resources with outcome "recommendation" or "available".
 * @returns {object[]}
 */
export function scanIssues(scan, resources) {
  if (!scan) return [];
  const groups = new Map();
  for (const resource of resources ?? []) {
    const ruleId = ruleIdByReason.get(resource.reason);
    if (!ruleId || !SCAN_ISSUES[ruleId]) continue;
    if (!groups.has(ruleId)) groups.set(ruleId, []);
    groups.get(ruleId).push(resource);
  }

  return [...groups.entries()].map(([ruleId, items]) => {
    const template = SCAN_ISSUES[ruleId];
    return {
      id: `scan-${ruleId}`,
      source: "scan",
      ...template,
      title: `${template.title} (${items.length})`,
      evidence: items.slice(0, MAX_EVIDENCE).map((item) => ({
        label: item.url,
        value: item.recommendation,
      })),
      cause: items[0].reason,
      impact: "Not measured: resource scans list what loads, not how much time it costs. Run an audit to measure the page.",
    };
  });
}

// What each audit rule needs in a report to decide either way. A rule that
// returns nothing because its input is missing (an older report, an LCP
// element that is now text instead of an image) has not shown the issue is
// gone, so that report cannot verify or resolve it.
const isBoolean = (value) => typeof value === "boolean";
const EVALUABLE = {
  "lcp-lazy-loaded": (report) => isBoolean(report?.insights?.lcp?.checklist?.eagerlyLoaded),
  "lcp-no-fetchpriority": (report) =>
    isBoolean(report?.insights?.lcp?.checklist?.priorityHinted) && /^<img\b/i.test(report.insights.lcp.element?.snippet ?? ""),
  "lcp-not-discoverable": (report) => isBoolean(report?.insights?.lcp?.checklist?.requestDiscoverable),
  "lcp-render-delay": (report) => (report?.insights?.lcp?.phases ?? []).length > 0,
  "render-blocking": (report) => Boolean(report?.insights),
  "third-party-main-thread": (report) => Boolean(report?.insights),
  "oversized-images": (report) => Boolean(report?.insights),
  "slow-server-response": (report) => isNumber(report?.metrics?.ttfbMs),
  "layout-shift": (report) => isNumber(report?.metrics?.cls),
  "long-blocking-time": (report) => isNumber(report?.metrics?.tbtMs),
};

/**
 * Whether an audit's report contains what the rule `issueId` needs, so its
 * absence from auditIssues means "checked and not found".
 *
 * @param {string} issueId
 * @param {object | null} audit
 * @returns {boolean}
 */
export function canEvaluate(issueId, audit) {
  const check = EVALUABLE[issueId];
  return Boolean(check && audit?.report && check(audit.report));
}

/**
 * Audit issues that the earlier audit of the same page and device detected
 * but the latest audit checked and no longer finds. This is the only
 * "fixed" signal.
 *
 * @param {object | null} latest
 * @param {object | null} previous
 * @returns {{ id: string, title: string }[]}
 */
export function findResolved(latest, previous) {
  if (!latest || !previous) return [];
  const now = new Set(auditIssues(latest).map((issue) => issue.id));
  return auditIssues(previous)
    .filter((issue) => !now.has(issue.id) && canEvaluate(issue.id, latest))
    .map((issue) => ({ id: issue.id, title: issue.title }));
}

/**
 * All current issues, most severe first.
 *
 * @param {{ audit?: object | null, scan?: object | null, scanResources?: object[] }} input
 * @returns {object[]}
 */
export function buildFixList({ audit = null, scan = null, scanResources = [] } = {}) {
  return [...auditIssues(audit), ...scanIssues(scan, scanResources)].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  );
}
