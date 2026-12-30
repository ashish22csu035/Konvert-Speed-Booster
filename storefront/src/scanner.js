/**
 * @file Storefront resource scanner (T-20), run in the visitor's browser by
 * the runtime when optimizations are on.
 *
 * Reads the page once, after it has loaded and the browser is idle, and
 * merges what it finds with Resource Timing data. It only reads: no DOM
 * writes, no network requests, no storage. It never reads form fields, input
 * values, cookies or text content (except the length of inline scripts and
 * styles), and URLs are recorded without their query string.
 *
 * Browser limits that are handled, not hidden:
 * - Cross-origin files without Timing-Allow-Origin report no size: the size
 *   stays null ("unavailable"), never 0.
 * - Resource Timing has a default buffer of 250 entries; the runtime core
 *   starts a PerformanceObserver early (timing.js) so later entries are not
 *   lost, and does not resize the page's buffer (that would affect other
 *   scripts).
 * - Browsers without these APIs simply produce an inventory without timing.
 */
import {
  MAX_RESOURCES,
  createResourceSet,
  isJavaScriptType,
  kindFromTiming,
  scriptLoading,
} from "./resources.js";
import { normalizeResourceUrl } from "./urls.js";

// Images and frames count as in the first screen if any part is in view.
const NEAR_VIEWPORT_PX = 0;

function attr(element, name) {
  const value = element.getAttribute(name);
  return value === null ? null : String(value);
}

function box(element, viewportHeight) {
  try {
    const rect = element.getBoundingClientRect();
    const visible = rect.width > 0 && rect.height > 0;
    return {
      displayWidth: Math.round(rect.width),
      displayHeight: Math.round(rect.height),
      inViewport: visible ? rect.top < viewportHeight + NEAR_VIEWPORT_PX && rect.bottom > 0 : null,
    };
  } catch (error) {
    return { displayWidth: null, displayHeight: null, inViewport: null };
  }
}

const positive = (value) =>
  typeof value === "number" && isFinite(value) && value > 0 ? Math.round(value) : null;

/**
 * Scans the document and timing entries into a normalised inventory.
 *
 * @param {Window} win
 * @param {object[]} timingEntries From createTimingCollector().entries().
 * @returns {{ page: object, resources: object[], summary: object,
 *   scanMs: number | null }}
 */
export function scanDocument(win, timingEntries) {
  const now = () => (win.performance && win.performance.now ? win.performance.now() : 0);
  const started = now();
  const doc = win.document;
  const base = doc.baseURI || win.location.href;
  const set = createResourceSet(base);
  const viewportHeight = win.innerHeight || 0;
  const summary = {
    inlineScripts: 0,
    inlineScriptBytes: 0,
    inlineStyles: 0,
    inlineStyleBytes: 0,
    resourceHints: {},
    speculationRules: 0,
    timingEntries: timingEntries.length,
    droppedResources: 0,
  };

  const scripts = doc.getElementsByTagName("script");
  for (let i = 0; i < scripts.length; i += 1) {
    const script = scripts[i];
    const type = attr(script, "type");
    if (String(type || "").toLowerCase() === "speculationrules") summary.speculationRules += 1;
    if (!isJavaScriptType(type)) continue;
    const src = attr(script, "src");
    if (!src) {
      summary.inlineScripts += 1;
      summary.inlineScriptBytes += (script.textContent || "").length;
      continue;
    }
    set.add(src, "script", {
      loading: scriptLoading({
        type,
        async: script.hasAttribute("async"),
        defer: script.hasAttribute("defer"),
        // A script added by another script has async=true without the attribute.
        dynamic: script.async === true && !script.hasAttribute("async"),
      }),
    });
  }

  const links = doc.getElementsByTagName("link");
  for (let i = 0; i < links.length; i += 1) {
    const link = links[i];
    const rel = String(attr(link, "rel") || "").toLowerCase();
    const href = attr(link, "href");
    if (/\bstylesheet\b/.test(rel)) {
      const media = String(attr(link, "media") || "all").toLowerCase();
      set.add(href, "stylesheet", {
        loading: media === "all" || media === "screen" ? "render-blocking" : "non-blocking",
      });
    } else {
      for (const hint of ["preload", "modulepreload", "prefetch", "preconnect", "dns-prefetch"]) {
        if (rel.split(/\s+/).indexOf(hint) !== -1) {
          summary.resourceHints[hint] = (summary.resourceHints[hint] || 0) + 1;
          if (hint === "preload" && attr(link, "as") === "font") set.add(href, "font", { loading: "preloaded" });
        }
      }
    }
  }

  const styles = doc.getElementsByTagName("style");
  for (let i = 0; i < styles.length; i += 1) {
    summary.inlineStyles += 1;
    summary.inlineStyleBytes += (styles[i].textContent || "").length;
  }

  const images = doc.getElementsByTagName("img");
  for (let i = 0; i < images.length && i < MAX_RESOURCES; i += 1) {
    const image = images[i];
    const facts = box(image, viewportHeight);
    facts.loading = attr(image, "loading") === "lazy" ? "lazy" : "eager";
    facts.fetchPriority = attr(image, "fetchpriority");
    facts.naturalWidth = positive(image.naturalWidth);
    facts.naturalHeight = positive(image.naturalHeight);
    // Image Optimizer (Phase 5): width/height attributes reserve space
    // (no layout shift); srcset or <picture> lets the browser pick a size.
    facts.hasDimensions = attr(image, "width") !== null && attr(image, "height") !== null;
    facts.responsive = attr(image, "srcset") !== null || Boolean(image.parentNode && image.parentNode.nodeName === "PICTURE");
    set.add(image.currentSrc || attr(image, "src"), "image", facts);
  }

  const frames = doc.getElementsByTagName("iframe");
  for (let i = 0; i < frames.length; i += 1) {
    const frame = frames[i];
    const facts = box(frame, viewportHeight);
    // An embed Konvert is holding back keeps its real address here.
    const held = attr(frame, "data-konvert-src");
    facts.loading = held ? "lazy (Konvert)" : attr(frame, "loading") === "lazy" ? "lazy" : "eager";
    facts.hasTitle = Boolean(attr(frame, "title"));
    set.add(held || attr(frame, "src"), "iframe", facts);
  }

  const videos = doc.getElementsByTagName("video");
  for (let i = 0; i < videos.length; i += 1) {
    const video = videos[i];
    const facts = box(video, viewportHeight);
    facts.loading = video.hasAttribute("autoplay") ? "autoplay" : `preload=${attr(video, "preload") || "auto"}`;
    const source = video.getElementsByTagName("source")[0];
    set.add(attr(video, "src") || (source && attr(source, "src")), "video", facts);
  }

  for (const entry of timingEntries) {
    const normalised = normalizeResourceUrl(entry.name, base);
    if (!normalised) continue;
    set.add(entry.name, kindFromTiming(entry.initiatorType, normalised.extension), {
      // encodedBodySize is the compressed body; 0 means "not exposed" for
      // cross-origin files, so it becomes null.
      sizeBytes: positive(entry.encodedBodySize) || positive(entry.transferSize),
      durationMs: positive(entry.duration),
      initiator: entry.initiatorType || null,
      loading: entry.initiatorType === "xmlhttprequest" || entry.initiatorType === "fetch" || entry.initiatorType === "beacon" ? "request" : null,
    });
  }

  summary.droppedResources = set.dropped;
  let pageType = null;
  try {
    const meta = win.ShopifyAnalytics && win.ShopifyAnalytics.meta;
    if (meta && meta.page && typeof meta.page.pageType === "string") pageType = meta.page.pageType.slice(0, 40);
  } catch (error) {
    pageType = null;
  }

  const scanMs = Math.round((now() - started) * 10) / 10;
  summary.scanMs = scanMs;
  return {
    page: {
      host: String(win.location.hostname || "").slice(0, 255),
      path: String(win.location.pathname || "/").slice(0, 300),
      pageType,
      viewportWidth: win.innerWidth || null,
      viewportHeight: viewportHeight || null,
    },
    resources: set.list(),
    summary,
    scanMs,
  };
}
