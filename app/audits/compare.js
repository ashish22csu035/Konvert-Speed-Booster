/**
 * @file Live versus draft theme comparison for the Audits page. Pure and
 * browser-safe: it only regroups saved audits (listComparableAudits in
 * services/audit-store.server.js) and never creates a score.
 *
 * Two audits are compared only when they tested the same page path on the
 * same device: a mobile score is never set against a desktop one. Preview
 * link audits whose storefront was not confirmed are never compared
 * (isReliableAudit); listComparableAudits already leaves them out.
 */
import { pageTypeLabel } from "./targets.js";
import { isReliableAudit } from "./storefront-check.js";

function pathOf(audit) {
  try {
    return new URL(audit.requestedUrl).pathname || "/";
  } catch {
    return "/";
  }
}

const keyOf = (audit) => `${audit.device}|${pathOf(audit)}`;

function summary(audit) {
  return {
    auditId: audit.id,
    score: audit.performanceScore,
    createdAt: audit.createdAt,
    themeName: audit.themeName,
  };
}

/**
 * Groups audits into one comparison per draft theme.
 *
 * @param {object[]} audits From listComparableAudits, newest first.
 * @param {{ id: string, name: string, role: string }[] | null} themes The
 *   store's current themes, or null when unknown. When known, live audits
 *   count only if they tested today's live theme, and drafts that were
 *   deleted or published are left out.
 * @returns {{
 *   drafts: { themeId: string, themeName: string, rows: {
 *     key: string, pageLabel: string, path: string, device: string,
 *     live: object | null, draft: object, difference: number | null }[] }[],
 *   liveAuditCount: number,
 * }}
 */
export function buildComparison(audits, themes) {
  const liveTheme = themes?.find((theme) => theme.role === "MAIN") ?? null;
  const draftIds = themes ? new Set(themes.filter((theme) => theme.role !== "MAIN").map((theme) => theme.id)) : null;

  const live = new Map();
  const drafts = new Map();

  for (const audit of audits) {
    if (typeof audit.performanceScore !== "number" || !isReliableAudit(audit)) continue;
    const key = keyOf(audit);
    if (audit.themeRole === "MAIN") {
      if (liveTheme && audit.themeId !== liveTheme.id) continue;
      if (!live.has(key)) live.set(key, audit);
    } else if (audit.themeRole === "UNPUBLISHED" && audit.themeId) {
      if (draftIds && !draftIds.has(audit.themeId)) continue;
      if (!drafts.has(audit.themeId)) drafts.set(audit.themeId, new Map());
      const rows = drafts.get(audit.themeId);
      if (!rows.has(key)) rows.set(key, audit);
    }
  }

  return {
    liveAuditCount: live.size,
    drafts: [...drafts.entries()].map(([themeId, rows]) => {
      const current = themes?.find((theme) => theme.id === themeId);
      const first = rows.values().next().value;
      return {
        themeId,
        themeName: current?.name ?? first.themeName ?? `Theme ${themeId}`,
        rows: [...rows.entries()].map(([key, draftAudit]) => {
          const liveAudit = live.get(key) ?? null;
          const path = pathOf(draftAudit);
          const pageLabel = pageTypeLabel(draftAudit.pageType);
          return {
            key,
            pageLabel: ["product", "custom"].includes(draftAudit.pageType) ? `${pageLabel} (${path})` : pageLabel,
            path,
            device: draftAudit.device,
            live: liveAudit ? summary(liveAudit) : null,
            draft: summary(draftAudit),
            difference: liveAudit ? draftAudit.performanceScore - liveAudit.performanceScore : null,
          };
        }),
      };
    }),
  };
}

/**
 * Marks history rows whose theme has changed since: a live-theme audit when
 * another theme is now live, or a draft audit whose theme is gone or now
 * live. Null when the theme list is unknown or the audit recorded no theme.
 *
 * @param {object} audit A row from listAudits.
 * @param {object[] | null} themes
 * @returns {string | null} A short reason, e.g. "Theme no longer live".
 */
export function outdatedReason(audit, themes) {
  if (!themes || !audit.themeRole || !audit.themeId) return null;
  const theme = themes.find((item) => item.id === audit.themeId);
  if (audit.themeRole === "MAIN") return theme?.role === "MAIN" ? null : "Theme no longer live";
  if (!theme) return "Theme removed";
  if (theme.role === "MAIN") return "Theme now published";
  return null;
}
