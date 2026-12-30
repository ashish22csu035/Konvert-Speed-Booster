/**
 * @file Decides whether this page view measures real-user Core Web Vitals
 * (T-29) and, if so, loads the RUM bundle (konvert-rum.js). Part of the
 * observer bundle, which the core loads only while optimizations are on,
 * after the page has loaded and the browser is idle — so RUM never costs
 * anything on the first screen and the kill switch (settings off, or
 * ?konvert=off) turns it off too.
 *
 * - Off unless the config's `rum.enabled` is true (default off).
 * - Sampled: only `rum.sampleRate` percent of page views load the bundle.
 * - Skipped when the visitor asked to save data.
 * - The bundle URL comes from the runtime <script>'s data-rum-src and must
 *   be on the same host and protocol as the runtime (Shopify's CDN).
 *
 * Never throws: any problem means "not measured".
 */
import { normalizeResourceUrl } from "./urls.js";

export const RUM_ATTRIBUTE = "data-rum-src";
const RUNTIME_SCRIPT_ID = "konvert-speed-booster-runtime";

/**
 * @param {unknown} raw The config's `rum` value.
 * @returns {{ sampleRate: number } | null} Null when RUM is off or invalid.
 */
export function validateRumConfig(raw) {
  if (!raw || typeof raw !== "object" || raw.enabled !== true) return null;
  const rate = raw.sampleRate;
  if (typeof rate !== "number" || !(rate > 0) || rate > 100) return null;
  return { sampleRate: rate };
}

function rumScriptUrl(win) {
  const script = win.document.getElementById(RUNTIME_SCRIPT_ID);
  if (!script) return null;
  const runtime = normalizeResourceUrl(script.getAttribute("src"), win.location.href);
  const rum = normalizeResourceUrl(script.getAttribute(RUM_ATTRIBUTE), win.location.href);
  const scheme = (entry) => entry.url.slice(0, entry.url.indexOf(":"));
  if (!runtime || !rum || rum.host !== runtime.host || scheme(rum) !== scheme(runtime)) return null;
  return new URL(script.getAttribute(RUM_ATTRIBUTE), win.location.href).href;
}

/**
 * @param {Window} win
 * @param {unknown} rawConfig The config's `rum` value.
 * @param {() => number} [random] For tests.
 * @returns {"off" | "already" | "data-saver" | "not-sampled" | "unavailable" | "loading" | "error"}
 */
export function startRumLoader(win, rawConfig, random = Math.random) {
  try {
    const rum = validateRumConfig(rawConfig);
    if (!rum) return "off";
    if (win.KonvertRum || win.document.querySelector('script[data-konvert="rum"]')) return "already";
    const connection = win.navigator && win.navigator.connection;
    if (connection && connection.saveData === true) return "data-saver";
    if (!(random() * 100 < rum.sampleRate)) return "not-sampled";
    const url = rumScriptUrl(win);
    if (!url) return "unavailable";
    const script = win.document.createElement("script");
    script.src = url;
    script.async = true;
    script.setAttribute("data-konvert", "rum");
    win.document.head.appendChild(script);
    return "loading";
  } catch (error) {
    return "error";
  }
}
