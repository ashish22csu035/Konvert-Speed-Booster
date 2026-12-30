/**
 * @file What an audit can test: page types and theme roles, with their
 * labels. Safe to run in the browser (no server imports).
 *
 * The server side (services/audit-target.server.js) turns a choice into a
 * URL; the Audits page uses these labels for its form, comparison and
 * history.
 */

/**
 * Page types offered by the Audits page, in display order. `path` is the
 * storefront path tested; null means it is worked out when the audit runs
 * (product) or typed by the merchant (custom).
 */
export const PAGE_TYPES = [
  { value: "home", label: "Homepage", path: "/" },
  {
    value: "collection",
    label: "Collection page",
    path: "/collections/all",
    detail: "Your store's All products collection (/collections/all).",
  },
  {
    value: "product",
    label: "Product page",
    path: null,
    detail: "The first product linked from your home page.",
  },
  {
    value: "cart",
    label: "Cart page",
    path: "/cart",
    detail: "Tested with an empty cart, as a new visitor sees it.",
  },
  { value: "custom", label: "Custom URL", path: null },
];

export const PAGE_TYPE_VALUES = PAGE_TYPES.map((page) => page.value);

/** "Homepage", or "Not recorded" for audits from before page types existed. */
export function pageTypeLabel(pageType) {
  return PAGE_TYPES.find((page) => page.value === pageType)?.label ?? "Not recorded";
}

/** The theme roles an audit can record (Admin API ThemeRole values). */
export const THEME_ROLES = {
  MAIN: { label: "Live", tone: "success" },
  UNPUBLISHED: { label: "Draft", tone: "info" },
};

/**
 * The theme <select> value used for the live theme when the theme list is
 * unavailable. A plain storefront URL always shows the live theme.
 */
export const LIVE_THEME_VALUE = "live";

/** Theme column text for an audit, e.g. "Dawn (Live)". */
export function themeLabel(audit) {
  if (!audit.themeRole) return "Not recorded";
  const role = THEME_ROLES[audit.themeRole]?.label ?? audit.themeRole;
  return audit.themeName ? `${audit.themeName} (${role})` : `${role} theme`;
}
