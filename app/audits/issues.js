/**
 * @file Turns a saved report's failing Lighthouse audits into the rows of
 * the "Detected issues" table. Pure and browser-safe.
 *
 * Everything shown comes from the report: savings are Lighthouse's own
 * estimates (metricSavings, overallSavingsMs/Bytes, or its display text) and
 * are left empty when Lighthouse gave none. The recommended actions are
 * fixed text per kind of issue; links go only to pages that exist in this
 * app (Resources, Settings). Step-by-step fixes with evidence live in the
 * Fix Center (app/fixes/rules.js); the report links there once, below the
 * table, rather than per row.
 */

const RESOURCES = { href: "/app/resources", label: "See which files load" };
const SETTINGS = { href: "/app/settings", label: "Open Settings" };

/**
 * Areas by Lighthouse audit ID, checked in order. `metrics` is used only
 * when the report holds no per-metric estimate for the audit.
 */
const AREAS = [
  {
    match: /third-party-facades/,
    area: "Third-party embeds",
    metrics: ["TBT"],
    action: "Load video players only when visitors reach them: turn on Lazy-load video embeds for YouTube and Vimeo players below the first screen.",
    link: SETTINGS,
  },
  {
    match: /render-blocking/,
    area: "Render-blocking resources",
    metrics: ["FCP", "LCP"],
    action: "Find the stylesheets and scripts that load before the page can show, and ask their theme or app provider to load them later.",
    link: RESOURCES,
  },
  {
    match: /lcp|largest-contentful|prioritize/,
    area: "Largest Contentful Paint",
    metrics: ["LCP"],
    action: "Make the main image or heading at the top of the page load first: do not lazy-load it, keep it small and avoid sliders above the fold.",
  },
  {
    match: /layout-shift|cls|unsized-images|non-composited/,
    area: "Layout shifts",
    metrics: ["CLS"],
    action: "Give images, embeds and announcement bars a fixed size so content does not move while the page loads.",
  },
  {
    match: /image|offscreen|responsive|animated-content/,
    area: "Image optimization",
    metrics: ["LCP"],
    action: "Upload smaller images and use the theme's image settings so Shopify can serve resized, modern formats; let images below the first screen load lazily.",
  },
  {
    match: /javascript|bootup|mainthread|long-tasks|third-part|forced-reflow|interactive|interaction/,
    area: "JavaScript execution",
    metrics: ["TBT"],
    action: "Remove apps you no longer use and ask app providers whether their scripts can load later. Check which scripts each page loads.",
    link: RESOURCES,
  },
  {
    match: /css/,
    area: "CSS loading",
    metrics: ["FCP"],
    action: "Remove unused theme or app styles, or ask the provider to split them per page.",
    link: RESOURCES,
  },
  {
    match: /font/,
    area: "Web fonts",
    metrics: ["FCP"],
    action: "Use fewer font families and weights, and fonts that show text while loading (font-display: swap).",
  },
  {
    match: /server-response|document-latency|redirects|text-compression/,
    area: "Server response",
    metrics: ["FCP", "LCP"],
    action: "Avoid redirects to the page and heavy Liquid loops; apps that change how pages render can also slow the response.",
  },
  {
    match: /cache/,
    area: "Caching",
    metrics: [],
    action: "Files from apps or other sites are cached only briefly. Ask their provider; Shopify already caches theme files.",
    link: RESOURCES,
  },
  {
    match: /dom-size|network-dependency|critical-request|total-byte-weight/,
    area: "Page weight",
    metrics: ["LCP"],
    action: "Show fewer sections, products or apps on this page, or move some lower down.",
  },
];

const OTHER_PERFORMANCE = {
  area: "Performance",
  metrics: [],
  action: "See Lighthouse's description for what to change.",
};

const CATEGORY_AREAS = {
  accessibility: {
    area: "Accessibility",
    action: "Fix in the theme editor (for example image alt text and labels) or ask your theme developer.",
  },
  seo: {
    area: "SEO",
    action: "Fix in the theme editor or the page's search engine listing settings.",
  },
};

function formatSaving(metric, value) {
  if (metric === "CLS") return `${metric} −${value.toFixed(2)}`;
  return `${metric} −${value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${Math.round(value)} ms`}`;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Lighthouse's estimate for one diagnostic as display text, or null.
 *
 * @param {object} diagnostic An entry of report.diagnostics.
 * @returns {string | null}
 */
export function describeSavings(diagnostic) {
  const parts = [];
  if (diagnostic.metricSavings) {
    for (const [metric, value] of Object.entries(diagnostic.metricSavings)) {
      if (typeof value === "number" && value > 0) parts.push(formatSaving(metric, value));
    }
  }
  if (typeof diagnostic.savingsBytes === "number" && diagnostic.savingsBytes > 0) {
    parts.push(`−${formatBytes(diagnostic.savingsBytes)}`);
  }
  if (parts.length === 0 && typeof diagnostic.savingsMs === "number" && diagnostic.savingsMs > 0) {
    parts.push(formatSaving("", diagnostic.savingsMs).trim());
  }
  if (parts.length > 0) return parts.join(", ");
  // Older reports kept only Lighthouse's text, such as "Est savings of 300 ms".
  if (diagnostic.displayValue && /saving/i.test(diagnostic.displayValue)) return diagnostic.displayValue;
  return null;
}

function rating(score, category) {
  // Reports saved before scores were kept: failing, but by how much is unknown.
  if (typeof score !== "number") return { label: "Below target", tone: "warning" };
  if (category !== "performance") return { label: "Failed", tone: "critical" };
  return score < 0.5 ? { label: "Poor", tone: "critical" } : { label: "Needs improvement", tone: "warning" };
}

/**
 * The issues table rows for one report, performance first (worst first,
 * as stored), then accessibility and SEO.
 *
 * @param {object | null | undefined} report AuditRun.report.
 * @returns {{ id: string, category: string, title: string, description: string,
 *   area: string, metrics: string[], rating: { label: string, tone: string },
 *   savings: string | null, action: string,
 *   link: { href: string, label: string } | null }[]}
 */
export function buildIssues(report) {
  const performance = (report?.diagnostics ?? []).map((diagnostic) => {
    const known = AREAS.find((entry) => entry.match.test(diagnostic.id)) ?? OTHER_PERFORMANCE;
    const measured = diagnostic.metricSavings ? Object.keys(diagnostic.metricSavings) : [];
    return {
      id: diagnostic.id,
      category: "performance",
      title: diagnostic.title,
      description: diagnostic.description,
      area: known.area,
      metrics: measured.length > 0 ? measured : known.metrics,
      rating: rating(diagnostic.score, "performance"),
      savings: describeSavings(diagnostic),
      action: known.action,
      link: known.link ?? null,
    };
  });

  const other = (report?.categoryIssues ?? []).map((issue) => {
    const known = CATEGORY_AREAS[issue.category] ?? CATEGORY_AREAS.seo;
    return {
      id: `${issue.category}:${issue.id}`,
      category: issue.category,
      title: issue.title,
      description: issue.description,
      area: known.area,
      metrics: [known.area],
      rating: rating(issue.score, issue.category),
      savings: null,
      action: known.action,
      link: null,
    };
  });

  return [...performance, ...other];
}
