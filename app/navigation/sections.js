/**
 * @file The app's main sections, in the order merchants usually need them.
 * Kept in one place so the sidebar links and the page headings cannot drift apart.
 *
 * Used by routes/app.jsx (sidebar, built in this order) and by each section's
 * page for its heading and placeholder text. A new section needs an entry here
 * and a route file whose URL matches `path`.
 */

/**
 * @type {Record<string, { path: string, title: string, description: string }>}
 * The `dashboard` key is special: app.jsx picks it out by name and makes it
 * the sidebar's home link, which Shopify shows as the app's name.
 */
export const SECTIONS = {
  dashboard: {
    path: "/app",
    title: "Dashboard",
    description:
      "An overview of your store's speed and the fixes worth doing first.",
  },
  audits: {
    path: "/app/audits",
    title: "Audits",
    description:
      "Measure your theme and pages, and see what is slowing them down.",
  },
  resources: {
    path: "/app/resources",
    title: "Resources",
    description:
      "Every script, stylesheet, image, font and embed your storefront loads, who provides it, and what could be improved.",
  },
  speedBooster: {
    path: "/app/speed-booster",
    title: "Speed Booster",
    description:
      "Turn on storefront optimizations that leave your theme files unchanged.",
  },
  imageOptimizer: {
    path: "/app/image-optimizer",
    title: "Image Optimizer",
    description:
      "See which images are larger than needed and how to fix them. Analysis only: images are never changed.",
  },
  fixCenter: {
    path: "/app/fix-center",
    title: "Fix Center",
    description:
      "Issues found in your audits and scans, with evidence and step-by-step fixes.",
  },
  monitoring: {
    path: "/app/monitoring",
    title: "Monitoring",
    description:
      "Track speed over time and get alerted when your store gets slower.",
  },
  settings: {
    path: "/app/settings",
    title: "Settings",
    description:
      "Manage your storefront password, alerts, plan and app data.",
  },
};
