/**
 * @file Real-user monitoring bundle (T-29): extensions/speed-booster/assets/
 * konvert-rum.js, built with Google's web-vitals library by
 * scripts/build-storefront.mjs. Loaded only for sampled page views by
 * rum-loader.js (observer bundle), after the page has loaded; web-vitals
 * reads the browser's buffered performance entries, so loading late still
 * measures LCP, FCP, TTFB, CLS and INP for the whole page view.
 *
 * What is sent, once the page is hidden (and again only for metrics that
 * arrive later): the page type (from the theme template), the device class
 * (from the viewport width) and the metric values. Nothing else: no URL, no
 * query string, no visitor identifier, no form data, nothing from cart or
 * checkout. Each metric is sent at most once per page view (the first value
 * reported when the page is hidden), so a page view cannot be counted twice;
 * a later CLS or INP update in the same view is not sent. The request goes to the store's own App Proxy path
 * (/apps/konvert/rum), which Shopify signs before passing it to the app.
 * Failures are ignored; the page is never affected.
 */
import { onCLS, onFCP, onINP, onLCP, onTTFB } from "web-vitals";

export const RUM_ENDPOINT = "/apps/konvert/rum";
export const RUM_PAYLOAD_VERSION = 1;
const RUNTIME_SCRIPT_ID = "konvert-speed-booster-runtime";

// Theme template names (Liquid template.name) mapped to the page types
// stored by the app; anything else is "other".
const TEMPLATE_TYPES = {
  index: "home",
  product: "product",
  collection: "collection",
  "list-collections": "collection",
  cart: "cart",
  page: "page",
  blog: "blog",
  article: "article",
  search: "search",
};

/**
 * @param {unknown} template
 * @returns {string}
 */
export function pageTypeFromTemplate(template) {
  const name = String(template || "").toLowerCase();
  return Object.prototype.hasOwnProperty.call(TEMPLATE_TYPES, name) ? TEMPLATE_TYPES[name] : "other";
}

/**
 * "mobile" below 750 px wide (the common Shopify theme breakpoint), else
 * "desktop".
 */
export function deviceClass(win) {
  try {
    return win.matchMedia && win.matchMedia("(max-width: 749px)").matches ? "mobile" : "desktop";
  } catch (error) {
    return "desktop";
  }
}

function send(win, body) {
  const text = JSON.stringify(body);
  try {
    if (win.navigator && typeof win.navigator.sendBeacon === "function") {
      // text/plain keeps it a simple request; the server parses JSON itself.
      if (win.navigator.sendBeacon(RUM_ENDPOINT, new win.Blob([text], { type: "text/plain" }))) return;
    }
    if (typeof win.fetch === "function") {
      // same-origin like sendBeacon: on a password-protected store Shopify
      // needs the storefront's own cookie to let the request through to the
      // App Proxy. Shopify removes cookies before forwarding to the app.
      win.fetch(RUM_ENDPOINT, { method: "POST", body: text, keepalive: true, credentials: "same-origin", headers: { "Content-Type": "text/plain" } }).catch(() => {});
    }
  } catch (error) {
    // Measurement is best effort.
  }
}

/**
 * Starts measuring this page view.
 *
 * @param {Window} win
 * @param {{ metrics?: Record<string, (report: (metric: { name: string, value: number }) => void) => void> }} [options]
 *   Tests replace the web-vitals functions.
 */
export function startRum(win, options = {}) {
  if (!win || win.KonvertRum) return;
  const metricFns = options.metrics || { LCP: onLCP, INP: onINP, CLS: onCLS, FCP: onFCP, TTFB: onTTFB };
  const script = win.document.getElementById(RUNTIME_SCRIPT_ID);
  const page = pageTypeFromTemplate(script && script.getAttribute("data-page-type"));
  const device = deviceClass(win);
  const pending = {};
  const sent = {};

  const flush = () => {
    const names = Object.keys(pending);
    if (names.length === 0) return;
    const metrics = {};
    names.forEach((name) => {
      metrics[name] = pending[name];
      sent[name] = true;
      delete pending[name];
    });
    send(win, { v: RUM_PAYLOAD_VERSION, page, device, metrics });
  };

  Object.keys(metricFns).forEach((name) => {
    try {
      metricFns[name]((metric) => {
        if (sent[metric.name] || typeof metric.value !== "number" || !isFinite(metric.value)) return;
        pending[metric.name] = Math.round(metric.value * 1000) / 1000;
      });
    } catch (error) {
      // An unsupported metric in this browser is simply not measured.
    }
  });

  win.addEventListener("visibilitychange", () => {
    if (win.document.visibilityState === "hidden") flush();
  });
  win.addEventListener("pagehide", flush);
  win.KonvertRum = Object.freeze({ page, device });
}
