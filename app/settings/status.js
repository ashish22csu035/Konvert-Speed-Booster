/**
 * @file Status descriptions for the Settings page: app embed, storefront sync
 * and runtime. Pure functions with no server imports, so they run in the
 * browser and in unit tests. Used by routes/app.settings.jsx.
 *
 * The embed status comes only from Shopify (App Bridge's
 * `shopify.app.extensions()`), never from our own settings: saving
 * "optimizations on" says nothing about whether the theme loads the embed.
 */

/** The theme app extension's handle (extensions/speed-booster). */
export const EXTENSION_HANDLE = "speed-booster";
/** The app embed block's handle: its file name without `.liquid`. */
export const EMBED_HANDLE = "speed-booster-embed";

/**
 * Link that opens the live theme's editor at App embeds with the Konvert embed
 * selected for activation. Format documented at
 * https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration
 *
 * @param {string} shopDomain The myshopify.com domain from the session.
 * @param {string} apiKey The app's client ID (public).
 * @returns {string}
 */
export function themeEditorUrl(shopDomain, apiKey) {
  const params = new URLSearchParams({
    context: "apps",
    activateAppId: `${apiKey}/${EMBED_HANDLE}`,
  });
  return `https://${shopDomain}/admin/themes/current/editor?${params}`;
}

const UNKNOWN = {
  state: "unknown",
  reason: "no-answer",
  tone: "neutral",
  label: "Cannot verify",
  message:
    "Shopify did not report the app embed's status. Open the theme editor and check App embeds to see whether Konvert Speed Booster is turned on.",
};

// Shopify answered, but its list of this app's extensions does not include
// the Konvert theme extension. This was seen with an extension that existed
// only as a `shopify app dev` preview: the theme editor showed the embed and
// the storefront loaded it, but App Bridge did not list it (most likely
// because it lists released versions only; Shopify's docs do not say). That is not proof the embed is missing, so it is
// "Cannot verify", never "Not found" and never "Enabled".
const NOT_REPORTED = {
  state: "unknown",
  reason: "extension-not-reported",
  tone: "neutral",
  label: "Cannot verify",
  message:
    "Shopify's list of this app's extensions does not include the Konvert theme extension yet. This can happen while the extension is only a development preview and has not been released. Check App embeds in the theme editor to see whether Konvert Speed Booster is turned on.",
};

const isThemeExtension = (item) =>
  item?.type === "theme_app_extension" && Array.isArray(item?.activations);

/**
 * Finds the Konvert theme extension in the list. `extensions()` returns only
 * this app's own extensions, so a theme extension that contains our embed
 * block is ours even if Shopify reports its handle differently.
 */
function findOurExtension(extensions) {
  return (
    extensions.find(
      (item) => isThemeExtension(item) && item.handle === EXTENSION_HANDLE,
    ) ??
    extensions.find(
      (item) =>
        isThemeExtension(item) &&
        item.activations.some((block) => block?.handle === EMBED_HANDLE),
    )
  );
}

/**
 * Interprets the result of App Bridge's `shopify.app.extensions()`
 * (types: @shopify/app-bridge-types `ExtensionInfo`/`ThemeExtensionActivation`).
 *
 * Shopify reports activation on the published theme only. An embed turned on
 * in an unpublished copy of the theme, or only in the theme editor's unsaved
 * preview, shows here as not enabled.
 *
 * - "Enabled" only when Shopify reports our embed with status "active".
 * - "Not found" only when Shopify lists our extension without the embed.
 * - "Cannot verify" when the call failed, the answer had an unexpected shape,
 *   the extension is not in the list, or the status is unrecognised.
 *
 * @param {unknown} extensions The resolved array, or null when the call was
 *   not possible or failed.
 * @returns {{ state: "enabled" | "disabled" | "unavailable" | "not-found" | "unknown",
 *   reason?: string, tone: string, label: string, message: string }}
 */
export function describeEmbedStatus(extensions) {
  if (!Array.isArray(extensions)) return UNKNOWN;

  const extension = findOurExtension(extensions);
  if (!extension) return NOT_REPORTED;

  const embed = extension.activations.find(
    (item) => item?.handle === EMBED_HANDLE,
  );

  if (!embed) {
    return {
      state: "not-found",
      tone: "warning",
      label: "Not found",
      message:
        "Shopify lists the Konvert theme extension, but not its app embed. The released version of the extension may be out of date.",
    };
  }
  if (embed.status === "active") {
    return {
      state: "enabled",
      tone: "success",
      label: "Enabled",
      message: "The Konvert app embed is turned on in your published theme.",
    };
  }
  if (embed.status === "available") {
    return {
      state: "disabled",
      tone: "warning",
      label: "Not enabled",
      message:
        "Shopify reports the Konvert app embed as turned off in your published theme. If you turned it on in an unpublished copy of your theme, that copy is not checked here.",
    };
  }
  if (embed.status === "unavailable") {
    return {
      state: "unavailable",
      tone: "critical",
      label: "Unavailable",
      message: "Shopify reports that the Konvert app embed cannot be used in your published theme.",
    };
  }
  return UNKNOWN;
}

/**
 * A short, safe description of what `shopify.app.extensions()` returned, shown
 * on the Settings page when the embed is not confirmed as enabled, so a
 * developer can see Shopify's actual answer. Includes only extension types,
 * handles and statuses: no theme IDs, shop data or tokens.
 *
 * @param {unknown} extensions The resolved value, or null when the call failed.
 * @returns {string}
 */
export function summarizeExtensions(extensions) {
  if (extensions === null || extensions === undefined) {
    return "Shopify did not answer.";
  }
  if (!Array.isArray(extensions)) return "Shopify's answer had an unexpected format.";
  if (extensions.length === 0) return "Shopify listed no extensions for this app.";
  const describe = (item) => {
    const type = typeof item?.type === "string" ? item.type : "unknown type";
    const handle = typeof item?.handle === "string" ? item.handle : "no handle";
    const blocks = Array.isArray(item?.activations)
      ? item.activations
          .map((block) =>
            typeof block?.handle === "string"
              ? `${block.handle}: ${typeof block?.status === "string" ? block.status : "no status"}`
              : null,
          )
          .filter(Boolean)
      : [];
    return blocks.length > 0
      ? `${type} "${handle}" (${blocks.join(", ")})`
      : `${type} "${handle}"`;
  };
  return `Shopify listed: ${extensions.slice(0, 10).map(describe).join("; ")}.`;
}

/**
 * Whether the storefront copy of the settings is up to date.
 *
 * @param {{ configVersion: number, syncedVersion: number | null,
 *   syncError: string | null }} settings
 * @returns {{ state: "synced" | "failed" | "pending", tone: string,
 *   label: string, message: string }}
 */
export function describeSyncStatus(settings) {
  if (settings.syncedVersion === settings.configVersion) {
    return {
      state: "synced",
      tone: "success",
      label: "Up to date",
      message: `Your storefront has your latest settings (version ${settings.configVersion}).`,
    };
  }
  if (settings.syncError) {
    return {
      state: "failed",
      tone: "critical",
      label: "Sync failed",
      message: settings.syncError,
    };
  }
  return {
    state: "pending",
    tone: "warning",
    label: "Waiting to sync",
    message: "Your latest settings have not been sent to your storefront yet.",
  };
}

/**
 * What the storefront runtime does with the current settings. Optimizations
 * count as on only when they are switched on AND the storefront has that
 * version; any doubt is reported as off, matching the runtime's own rule.
 *
 * @param {{ optimizationEnabled: boolean, configVersion: number,
 *   syncedVersion: number | null, lazyEmbedsEnabled?: boolean,
 *   prefetchEnabled?: boolean }} settings
 * @returns {{ state: "off" | "waiting" | "on", tone: string, label: string,
 *   message: string }}
 */
export function describeRuntimeStatus(settings) {
  if (!settings.optimizationEnabled) {
    return {
      state: "off",
      tone: "neutral",
      label: "Off",
      message:
        "Optimizations are switched off. The storefront script does nothing on your store.",
    };
  }
  if (settings.syncedVersion !== settings.configVersion) {
    return {
      state: "waiting",
      tone: "warning",
      label: "Waiting",
      message:
        "Optimizations are switched on, but your storefront has not received this setting yet, so it stays off.",
    };
  }
  // Prefetching is not listed as active: Konvert defers to Shopify's native
  // prefetching (prefetch/status.js), so the setting alone changes nothing.
  const active = [settings.lazyEmbedsEnabled === true && "lazy-loading video embeds"].filter(Boolean);
  const prefetchNote =
    settings.prefetchEnabled === true
      ? " Prefetching is switched on, but Konvert leaves it to Shopify's native prefetching and adds no rules."
      : "";
  return {
    state: "on",
    tone: active.length > 0 ? "success" : "info",
    label: active.length > 0 ? "On" : "Observing",
    message:
      (active.length > 0
        ? `Your storefront is ${active.join(" and ")}, and observing which files your pages load. Scripts are never delayed or removed.`
        : "Your storefront observes which files your pages load, but changes nothing: no optimization that changes pages is turned on.") +
      prefetchNote,
  };
}
