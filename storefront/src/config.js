/**
 * @file Storefront config: reads and validates the inline JSON that the app
 * embed prints (blocks/speed-booster-embed.liquid) from the app-data
 * metafield written by app/services/storefront-config.server.js.
 *
 * Shared by the storefront runtime and the server (which builds the config),
 * so both sides agree on the format. Pure functions; the only DOM access is
 * `getElementById` + `textContent` in readConfig.
 *
 * Fail-safe rule: anything missing, unreadable or unexpected gives an
 * inactive runtime. Unknown feature flags are ignored; missing ones are off.
 */

export const CONFIG_ELEMENT_ID = "konvert-speed-booster-config";

/** The config format the server writes now. */
export const CONFIG_SCHEMA = 3;
/**
 * Formats the runtime still accepts. Schema 1 (Phase 2) has no feature flags,
 * so it runs in observe-only mode with every optimization off. Schema 3
 * (T-29) adds `rum: { enabled, sampleRate }`.
 */
export const SUPPORTED_CONFIG_SCHEMAS = [1, 2, 3];

/** Optional optimizations, each off unless the config turns it on. */
export const FEATURE_NAMES = ["lazyEmbeds", "prefetch"];

function isStringArray(value) {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

/**
 * Normalises a parsed config object.
 *
 * @param {unknown} raw Parsed JSON.
 * @returns {{ schema: number, enabled: boolean, version: number,
 *   excludedScripts: string[], features: Record<string, boolean>,
 *   rum: unknown, prefetchUntil: unknown } | null} null for anything unexpected. `rum` is passed on
 *   as received (schema 3 only) and validated where it is used
 *   (rum-loader.js, observer bundle), which keeps the core small.
 */
export function validateConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (SUPPORTED_CONFIG_SCHEMAS.indexOf(raw.schema) === -1) return null;
  if (typeof raw.enabled !== "boolean") return null;
  if (typeof raw.version !== "number" || raw.version < 1 || raw.version % 1 !== 0) {
    return null;
  }
  if (!isStringArray(raw.excludedScripts)) return null;

  const features = {};
  const rawFeatures = raw.schema >= 2 ? raw.features : undefined;
  if (rawFeatures !== undefined && (typeof rawFeatures !== "object" || rawFeatures === null || Array.isArray(rawFeatures))) {
    return null;
  }
  for (const name of FEATURE_NAMES) {
    // Only an explicit `true` turns a feature on.
    features[name] = Boolean(rawFeatures) && rawFeatures[name] === true;
  }

  return {
    schema: raw.schema,
    enabled: raw.enabled,
    version: raw.version,
    excludedScripts: raw.excludedScripts.slice(0, 50),
    features,
    rum: raw.schema >= 3 ? raw.rum : undefined,
    // Until when Konvert's prefetch rules are allowed (prefetch.js); checked
    // where it is used.
    prefetchUntil: raw.prefetchUntil,
  };
}

const inactiveState = (reason, config = null) => ({ status: "inactive", reason, config });

/**
 * Reads the config element and decides the runtime state.
 *
 * @param {Document | undefined} doc
 * @returns {{ status: "enabled" | "inactive", reason: string,
 *   config: ReturnType<typeof validateConfig> }}
 */
export function readConfig(doc) {
  let element;
  try {
    element = doc && doc.getElementById(CONFIG_ELEMENT_ID);
  } catch (error) {
    return inactiveState("config-unreadable");
  }
  if (!element) return inactiveState("config-missing");

  let raw;
  try {
    raw = JSON.parse(element.textContent || "null");
  } catch (error) {
    return inactiveState("config-invalid");
  }
  if (raw === null) return inactiveState("config-missing");

  const config = validateConfig(raw);
  if (!config) return inactiveState("config-invalid");
  if (!config.enabled) return inactiveState("disabled", config);
  return { status: "enabled", reason: "observing", config };
}
