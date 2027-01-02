/**
 * @file Decisions behind the Dashboard: the storefront status banner, setup
 * progress, the score range and the alerts. Pure and browser-safe, so the
 * page and the tests use the same logic.
 *
 * Inputs are real records only: the shop's settings (shop-settings.server.js),
 * its audits (audit-store.server.js) and the embed status from App Bridge
 * (settings/status.js). Nothing is assumed: an embed Shopify cannot confirm
 * never counts as enabled, and settings count as configured only once the
 * merchant saved them and the storefront received them.
 */
import { isSyncedSettings } from "./settings-state.js";
import { isReliableAudit } from "../audits/storefront-check.js";

export { isSyncedSettings };

/**
 * How many listed audits COMPLETED but are left out because their storefront
 * was not confirmed (isReliableAudit). They do not complete setup or show
 * scores; the count is only used to say so instead of "no audit yet".
 *
 * @param {object[]} audits From listAudits.
 * @returns {number}
 */
export function countUnconfirmedAudits(audits) {
  return audits.filter((audit) => audit.status === "COMPLETED" && !isReliableAudit(audit)).length;
}

/** Score drop that raises an alert: single runs vary, so small changes do not. */
export const SCORE_DROP_ALERT = 10;

const OFF_EMBED_STATES = ["disabled", "not-found", "unavailable"];

/**
 * The storefront optimization banner.
 *
 * @param {{ embed: { state: string } | null, settings: object, editorUrl: string }} input
 *   `embed` is null while Shopify is being asked.
 * @returns {{ id: string, tone: string, heading: string, message: string,
 *   action: { label: string, href: string, external?: boolean } | null }}
 */
export function describeOptimizationBanner({ embed, settings, editorUrl }) {
  const toEditor = { label: "Open App embeds in the theme editor", href: editorUrl, external: true };
  const toSettings = { label: "Open Settings", href: "/app/settings" };

  if (embed && OFF_EMBED_STATES.includes(embed.state)) {
    return {
      id: "embed-off",
      tone: "warning",
      heading: "The Konvert app embed is not on in your published theme",
      message:
        "Shopify reports that your live theme does not load the Konvert app embed, so no storefront optimization runs. Turn it on under App embeds and save the theme.",
      action: toEditor,
    };
  }
  if (settings.syncError && !isSyncedSettings(settings)) {
    return {
      id: "sync-failed",
      tone: "critical",
      heading: "Your storefront does not have your latest settings",
      message: `Sending your settings to Shopify failed: ${settings.syncError}`,
      action: { label: "Retry in Settings", href: "/app/settings" },
    };
  }
  if (!settings.optimizationEnabled) {
    return {
      id: "optimizations-off",
      tone: "info",
      heading: "Storefront optimizations are off",
      message:
        "The master switch in Settings is off, so the storefront script does nothing. Turn it on, and choose which optimizations to use.",
      action: toSettings,
    };
  }
  if (!isSyncedSettings(settings)) {
    return {
      id: "waiting",
      tone: "warning",
      heading: "Your latest settings have not reached your storefront yet",
      message: "Until they do, the storefront keeps optimizations off.",
      action: toSettings,
    };
  }
  if (!embed || embed.state !== "enabled") {
    return {
      id: "cannot-verify",
      tone: "info",
      heading: embed ? "Shopify cannot confirm the app embed" : "Checking the app embed",
      message:
        "Optimizations are on in Settings, but Shopify has not confirmed that your live theme loads the Konvert app embed. Check App embeds in the theme editor.",
      action: toEditor,
    };
  }
  // Prefetching is left out: Konvert defers to Shopify's native prefetching
  // (prefetch/status.js), so the setting alone changes nothing.
  const features = [settings.lazyEmbedsEnabled && "lazy-loading video embeds"].filter(Boolean);
  return {
    id: "on",
    tone: "success",
    heading: "Storefront optimizations are on",
    message: `${
      features.length > 0
        ? `Konvert is ${features.join(" and ")}, and observing which files your pages load.`
        : "Konvert observes which files your pages load; no optimization that changes pages is turned on."
    }${
      settings.prefetchEnabled ? " Prefetching is left to Shopify's native prefetching." : ""
    } Being on does not by itself make your store faster: compare audits before and after to see the effect.`,
    action: null,
  };
}

/**
 * The setup checklist. A task is done only when the data shows it.
 *
 * @param {{ hasCompletedAudit: boolean, unconfirmedAudits?: number,
 *   embed: { state: string } | null, settings: object, editorUrl: string }} input
 *   `hasCompletedAudit`: a COMPLETED audit that passes isReliableAudit.
 *   `unconfirmedAudits`: COMPLETED preview link audits whose storefront was
 *   not confirmed; they never complete the step, but are explained.
 * @returns {{ tasks: { id: string, title: string, description: string,
 *   done: boolean, note: string | null, action: object }[],
 *   doneCount: number, total: number }}
 */
export function setupTasks({ hasCompletedAudit, unconfirmedAudits = 0, embed, settings, editorUrl }) {
  const auditNote =
    !hasCompletedAudit && unconfirmedAudits > 0
      ? `${unconfirmedAudits === 1 ? "An audit" : `${unconfirmedAudits} audits`} through your preview link finished, but PageSpeed's result did not confirm that your storefront, not the password page, was tested, so ${unconfirmedAudits === 1 ? "it does" : "they do"} not count yet.`
      : null;
  const embedNote = !embed
    ? "Checking…"
    : embed.state === "unknown"
      ? "Shopify cannot confirm this yet. Check App embeds in the theme editor."
      : null;
  const tasks = [
    {
      id: "audit",
      title: "Run your first audit",
      description: "Measure your storefront with Google PageSpeed Insights.",
      done: hasCompletedAudit,
      note: auditNote,
      action: { label: "Go to Audits", href: "/app/audits" },
    },
    {
      id: "embed",
      title: "Turn on the Konvert app embed",
      description: "In your live theme, under App embeds. The storefront script loads only when it is on.",
      done: embed?.state === "enabled",
      note: embedNote,
      action: { label: "Open App embeds", href: editorUrl, external: true },
    },
    {
      id: "settings",
      title: "Save your optimization settings",
      description: "Choose the optimizations to use and save, so your storefront receives them.",
      // configVersion starts at 1 and goes up only when a save changes
      // something; the storefront must also have that version.
      done: settings.configVersion > 1 && isSyncedSettings(settings),
      note: null,
      action: { label: "Open Settings", href: "/app/settings" },
    },
  ];
  const doneCount = tasks.filter((task) => task.done).length;
  return { tasks, doneCount, total: tasks.length };
}

const samePage = (a, b) => a.requestedUrl === b.requestedUrl && a.device === b.device;

/**
 * Performance scores of completed audits of the same URL and device as the
 * latest report, when there are at least two.
 *
 * @param {object[]} audits From listAudits, newest first.
 * @param {object | null} latest The latest completed audit.
 * @returns {{ count: number, min: number, max: number, median: number } | null}
 */
export function scoreRange(audits, latest) {
  if (!latest) return null;
  const scores = audits
    .filter((audit) => audit.status === "COMPLETED" && typeof audit.performanceScore === "number" && samePage(audit, latest))
    .map((audit) => audit.performanceScore)
    .sort((a, b) => a - b);
  if (scores.length < 2) return null;
  const middle = Math.floor(scores.length / 2);
  const median = scores.length % 2 ? scores[middle] : Math.round((scores[middle - 1] + scores[middle]) / 2);
  return { count: scores.length, min: scores[0], max: scores[scores.length - 1], median };
}

/**
 * Alerts the existing data supports, most important first: from settings,
 * the embed status and saved audits.
 *
 * @param {{ settings: object, embed: { state: string } | null, audits: object[] }} input
 * @returns {{ id: string, tone: string, title: string, message: string,
 *   href: string | null }[]}
 */
export function buildAlerts({ settings, embed, audits }) {
  const alerts = [];
  if (settings.syncError && !isSyncedSettings(settings)) {
    alerts.push({
      id: "sync-failed",
      tone: "critical",
      title: "Settings were not sent to your storefront",
      message: settings.syncError,
      href: "/app/settings",
    });
  }
  if (embed && OFF_EMBED_STATES.includes(embed.state) && settings.optimizationEnabled) {
    alerts.push({
      id: "embed-off",
      tone: "warning",
      title: "The app embed is off",
      message: "Optimizations are on in Settings, but your live theme does not load the Konvert app embed.",
      href: null,
    });
  }
  const completed = audits.filter((audit) => audit.status === "COMPLETED" && typeof audit.performanceScore === "number");
  const [latest] = completed;
  const previous = latest ? completed.slice(1).find((audit) => samePage(audit, latest)) : undefined;
  if (latest && previous && previous.performanceScore - latest.performanceScore >= SCORE_DROP_ALERT) {
    alerts.push({
      id: "score-drop",
      tone: "warning",
      title: "Performance score dropped",
      message: `From ${previous.performanceScore} to ${latest.performanceScore} between your last two ${
        latest.device === "DESKTOP" ? "desktop" : "mobile"
      } audits of the same page. Single runs vary, so run it again to confirm.`,
      href: `/app/audits/${latest.id}`,
    });
  }
  return alerts;
}
