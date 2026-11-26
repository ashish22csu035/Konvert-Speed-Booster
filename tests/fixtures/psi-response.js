// A hand-written, trimmed imitation of a PageSpeed Insights response, used only
// by automated tests. It is not a recording of a real audit, and the app never
// shows it to anyone.
export function mockPsiResponse() {
  return {
    lighthouseResult: {
      lighthouseVersion: "13.0.0",
      finalDisplayedUrl: "https://shop.example.com/",
      runWarnings: [],
      categories: {
        performance: {
          score: 0.62,
          auditRefs: [
            { id: "largest-contentful-paint", group: "metrics" },
            { id: "render-blocking-insight", group: "insights" },
            { id: "unused-javascript", group: "diagnostics" },
            { id: "passing-audit", group: "diagnostics" },
            { id: "informative-audit", group: "diagnostics" },
            { id: "hidden-audit", group: "hidden" },
          ],
        },
        accessibility: { score: 0.88 },
        "best-practices": { score: 0.92 },
        seo: { score: 0 },
      },
      audits: {
        "largest-contentful-paint": { score: 0.2, numericValue: 3300 },
        "cumulative-layout-shift": { score: 1, numericValue: 0 },
        "total-blocking-time": { score: 0.5, numericValue: 450 },
        "first-contentful-paint": { score: 0.5, numericValue: 2100 },
        "speed-index": { score: 0.5, numericValue: 4000 },
        "render-blocking-insight": {
          id: "render-blocking-insight",
          score: 0.5,
          title: "Render blocking requests",
          description:
            "Requests are blocking the first paint. [Learn more](https://example.com/doc).",
          displayValue: "Est savings of 300 ms",
        },
        "unused-javascript": {
          id: "unused-javascript",
          score: 0,
          title: "Reduce unused JavaScript",
          description: "Remove `unused` code.",
        },
        "passing-audit": { id: "passing-audit", score: 1, title: "Fine" },
        "informative-audit": { id: "informative-audit", score: null, title: "Info" },
        "hidden-audit": { id: "hidden-audit", score: 0, title: "Hidden" },
      },
    },
  };
}
