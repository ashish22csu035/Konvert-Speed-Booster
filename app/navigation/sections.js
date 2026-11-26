// The app's main sections, in the order merchants usually need them.
// Kept in one place so the sidebar links and the page headings cannot drift apart.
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
      "Reduce image sizes and add alt text, with originals kept for restoring.",
  },
  fixCenter: {
    path: "/app/fix-center",
    title: "Fix Center",
    description:
      "Step-by-step instructions for fixes that need a theme code change.",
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
