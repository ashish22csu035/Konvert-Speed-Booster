/**
 * @file Konvert Speed Booster storefront runtime core: the entry point bundled
 * into extensions/speed-booster/assets/konvert-speed-booster.js by
 * scripts/build-storefront.mjs. Loaded with `defer` by the app embed, so it
 * runs after the HTML is parsed and never blocks the page.
 *
 * What it does, in order:
 * 1. Reads the config (config.js). Missing, invalid or switched off: it only
 *    publishes an inactive status object and does nothing else, not even
 *    observing.
 * 2. `?konvert=off` in the page address turns it off for that page view (to
 *    compare, or to rule Konvert out when a page misbehaves).
 * 3. Starts collecting Resource Timing entries (timing.js).
 * 4. Runs the optional actions whose settings are on:
 *    - lazyEmbeds, at once: holds back below-the-fold YouTube/Vimeo players
 *      (lazy-embeds.js);
 *    - prefetch, after load when idle: installs speculation rules
 *      (prefetch.js).
 * 5. Observe-only mode (always, while enabled): after load, when idle, loads
 *    the observer bundle (observer.js) and scans the page once. The result
 *    stays in the browser; nothing is sent anywhere.
 * 6. Real-user monitoring (T-29), only when its setting is on: the observer
 *    bundle loads konvert-rum.js for a sample of page views (rum-loader.js),
 *    which reports Core Web Vitals to the store's App Proxy (no URL, no
 *    visitor data).
 *
 * Scripts are never deferred, blocked, removed or reordered: the T-19 spike
 * showed this cannot be done reliably from an app embed.
 *
 * Any error inside the runtime is caught: held embeds are restored, prefetch
 * rules removed, and the status becomes "error". The storefront keeps
 * working without Konvert.
 *
 * window.KonvertSpeedBooster (frozen) exposes the status and helpers:
 * whenObserved(), getInventory(), getReport() (JSON for the admin's
 * "Import a browser report"), getActions() and rollback().
 */
import { readConfig } from "./config.js";
import { startLazyEmbeds } from "./lazy-embeds.js";
import { installPrefetch } from "./prefetch.js";
import { createTimingCollector } from "./timing.js";
import { normalizeResourceUrl, storeHosts } from "./urls.js";

export const RUNTIME_VERSION = "0.3.0";
export const RUNTIME_ELEMENT_ID = "konvert-speed-booster-runtime";
/** Attribute of the runtime <script> that holds the observer bundle's URL. */
export const OBSERVER_ATTRIBUTE = "data-observer-src";
const MAX_ACTION_LOG = 100;
const IDLE_TIMEOUT_MS = 3000;
const OBSERVER_TIMEOUT_MS = 15000;

function onIdle(win, callback) {
  if (typeof win.requestIdleCallback === "function") {
    win.requestIdleCallback(callback, { timeout: IDLE_TIMEOUT_MS });
  } else {
    win.setTimeout(callback, 200);
  }
}

function afterLoad(win, callback) {
  if (win.document.readyState === "complete") callback();
  else win.addEventListener("load", callback, { once: true });
}

function isTurnedOffByUrl(win) {
  try {
    return /[?&]konvert=off(&|$)/.test(String(win.location.search || ""));
  } catch (error) {
    return false;
  }
}

/**
 * The observer bundle's URL from the runtime <script>, only if it is on the
 * same host, with the same protocol, as the runtime itself (Shopify's CDN).
 */
function observerUrl(win) {
  const script = win.document.getElementById(RUNTIME_ELEMENT_ID);
  if (!script) return null;
  const runtime = normalizeResourceUrl(script.getAttribute("src"), win.location.href);
  const observer = normalizeResourceUrl(script.getAttribute(OBSERVER_ATTRIBUTE), win.location.href);
  const protocol = (url) => url.url.slice(0, url.url.indexOf(":"));
  if (!runtime || !observer || observer.host !== runtime.host || protocol(observer) !== protocol(runtime)) {
    return null;
  }
  return new URL(script.getAttribute(OBSERVER_ATTRIBUTE), win.location.href).href;
}

function loadObserver(win, callback) {
  if (win.KonvertSpeedBoosterObserver) return callback(win.KonvertSpeedBoosterObserver);
  const url = observerUrl(win);
  if (!url) return callback(null);
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    callback(win.KonvertSpeedBoosterObserver || null);
  };
  const script = win.document.createElement("script");
  script.src = url;
  script.async = true;
  script.setAttribute("data-konvert", "observer");
  script.addEventListener("load", finish);
  script.addEventListener("error", finish);
  win.setTimeout(finish, OBSERVER_TIMEOUT_MS);
  win.document.head.appendChild(script);
}

function inactive(win, base, reason, status) {
  win.KonvertSpeedBooster = Object.freeze({
    ...base,
    status: status || "inactive",
    reason,
    mode: "off",
    features: Object.freeze({}),
  });
}

/**
 * Starts the runtime on a page.
 *
 * @param {Window | undefined} win
 */
export function startRuntime(win) {
  if (!win || win.KonvertSpeedBooster) return;

  const state = readConfig(win.document);
  const config = state.config;
  const base = {
    runtimeVersion: RUNTIME_VERSION,
    configVersion: config ? config.version : null,
    excludedScripts: Object.freeze(config ? config.excludedScripts.slice() : []),
  };
  if (state.status !== "enabled") return inactive(win, base, state.reason);
  if (isTurnedOffByUrl(win)) return inactive(win, base, "disabled-for-this-page");

  const actions = [];
  const log = (event) => {
    if (actions.length >= MAX_ACTION_LOG) return;
    const at = win.performance && win.performance.now ? Math.round(win.performance.now()) : null;
    actions.push({ ...event, at });
  };
  const live = { status: "enabled", reason: "observing", scan: null, lazy: null, prefetch: null };
  const waiting = [];
  let observerApi = null;
  const inventory = () => (live.scan && observerApi ? observerApi.inventory(live.scan) : null);
  const settle = () => waiting.splice(0).forEach((resolve) => resolve(inventory()));
  let timing = null;

  const rollback = () => {
    try {
      if (live.lazy) live.lazy.restoreAll();
      if (live.prefetch) live.prefetch.remove();
      if (live.lazy || live.prefetch) log({ action: "rollback", event: "done" });
    } catch (error) {
      // Nothing more can be done; the page keeps the state it has.
    }
  };
  const fail = (where) => {
    live.status = "error";
    live.reason = `error-in-${where}`;
    rollback();
    settle();
  };

  try {
    timing = createTimingCollector(win);
  } catch (error) {
    timing = null;
  }

  if (config.features.lazyEmbeds) {
    try {
      live.lazy = startLazyEmbeds(win, { exclusions: config.excludedScripts, log });
    } catch (error) {
      fail("lazy-embeds");
    }
  }

  afterLoad(win, () =>
    onIdle(win, () => {
      if (live.status !== "enabled") return settle();
      if (config.features.prefetch) {
        try {
          live.prefetch = installPrefetch(win, config.prefetchUntil);
          log({ action: "prefetch", event: live.prefetch.installed ? "installed" : "skipped", reason: live.prefetch.reason });
        } catch (error) {
          return fail("prefetch");
        }
      }
      try {
        loadObserver(win, (observer) => {
          if (live.status !== "enabled") return settle();
          if (!observer) {
            live.reason = "observer-unavailable";
            return settle();
          }
          try {
            observerApi = observer;
            live.scan = observer.observe(win, {
              storeHosts: storeHosts(win.location.href),
              exclusions: config.excludedScripts,
              features: config.features,
              timingEntries: timing ? timing.entries() : [],
              rum: config.rum,
            });
            live.reason = "observed";
          } catch (error) {
            return fail("observer");
          }
          settle();
        });
      } catch (error) {
        fail("observer");
      }
    }),
  );

  win.KonvertSpeedBooster = Object.freeze({
    ...base,
    get status() {
      return live.status;
    },
    get reason() {
      return live.reason;
    },
    mode: "observe",
    features: Object.freeze({ ...config.features }),
    /** Resolves with the classified resources once the page has been observed (null if it could not be). */
    whenObserved() {
      return new Promise((resolve) => {
        if (live.scan || live.status !== "enabled" || live.reason === "observer-unavailable") resolve(inventory());
        else waiting.push(resolve);
      });
    },
    /** The classified resources, or null before the page has been observed. */
    getInventory: inventory,
    /**
     * The observation as JSON text, for "Import a browser report" in the
     * admin. Holds resource addresses without query strings, sizes and
     * timings: no visitor data. Null before the page has been observed.
     */
    getReport() {
      return live.scan && observerApi ? observerApi.report(live.scan, RUNTIME_VERSION) : null;
    },
    /** What the runtime changed on this page, in order. */
    getActions() {
      return actions.map((action) => ({ ...action }));
    },
    /** Undoes every change Konvert made on this page, immediately. */
    rollback() {
      rollback();
      live.status = "inactive";
      live.reason = "rolled-back";
      settle();
    },
  });
}
