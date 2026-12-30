/**
 * @file Lazy loading of video embeds (T-27).
 *
 * The runtime loads with `defer`, so it runs after the HTML is parsed: video
 * iframes have already started loading, and setting loading="lazy" then would
 * change nothing. Instead, an eligible iframe below the first screen is
 * replaced by an identical copy without `src` (an empty frame), and the
 * original address is put back when the visitor scrolls near it. Replacing
 * the element, rather than changing its `src`, discards the started load
 * without adding a browser history entry.
 *
 * Safety:
 * - Only YouTube and Vimeo players (classified by host) are touched; every
 *   other iframe, including unknown ones, is left alone.
 * - Players controlled by page scripts (YouTube enablejsapi=1, Vimeo api=1),
 *   autoplaying players, iframes with a loading attribute set by the theme,
 *   iframes inside forms, hidden (zero-size) iframes, merchant exclusions and
 *   anything in or near the first screen are skipped.
 * - The copy keeps every attribute (size, class, style, title, allow), so
 *   layout and accessibility are unchanged and there is no layout shift.
 * - The original address is only ever restored, never changed, so consent
 *   tools that control the iframe are not bypassed: nothing loads earlier
 *   than it would have.
 * - restoreAll() puts every held embed back immediately (rollback).
 */
import { matchExclusion } from "./exclusions.js";
import { normalizeResourceUrl } from "./urls.js";
import { videoEmbedVendor } from "./video-hosts.js";

/** Distance from the viewport at which a held embed is restored. */
export const RESTORE_MARGIN_PX = 400;
const HELD_ATTRIBUTE = "data-konvert-src";
const STATE_ATTRIBUTE = "data-konvert-lazy";

/**
 * Checks one iframe's facts against the T-27 rules.
 *
 * @param {{ src: string | null, loading: string | null, inForm: boolean,
 *   handled: boolean, hasSrcdoc?: boolean, rect: { top: number, bottom: number, width: number,
 *   height: number } | null, viewportHeight: number, pageUrl: string,
 *   exclusions: string[] }} facts
 * @returns {{ eligible: boolean, reason: string }}
 */
export function checkEmbedEligibility(facts) {
  if (facts.handled) return { eligible: false, reason: "already-handled" };
  const normalised = normalizeResourceUrl(facts.src, facts.pageUrl);
  if (!normalised) return { eligible: false, reason: "no-src" };
  // Matched by host and player path, never by a name elsewhere in the URL.
  if (!videoEmbedVendor(normalised)) return { eligible: false, reason: "not-a-verified-video-embed" };
  if (matchExclusion(normalised.url, facts.exclusions)) return { eligible: false, reason: "excluded" };
  const query = String(facts.src).toLowerCase();
  if (/[?&](enablejsapi|api)=1\b/.test(query)) return { eligible: false, reason: "controlled-by-page-scripts" };
  if (/[?&](autoplay|background)=1\b/.test(query)) return { eligible: false, reason: "autoplay" };
  if (facts.loading !== null) return { eligible: false, reason: "loading-attribute-set" };
  if (facts.inForm) return { eligible: false, reason: "inside-form" };
  // srcdoc overrides src (some themes use it for their own video facade).
  if (facts.hasSrcdoc) return { eligible: false, reason: "srcdoc" };
  const rect = facts.rect;
  if (!rect || rect.width <= 0 || rect.height <= 0) return { eligible: false, reason: "hidden" };
  if (rect.top < facts.viewportHeight + RESTORE_MARGIN_PX && rect.bottom > -RESTORE_MARGIN_PX) {
    return { eligible: false, reason: "near-first-screen" };
  }
  return { eligible: true, reason: "below-first-screen" };
}

/**
 * Holds back eligible video embeds until they come near the viewport.
 *
 * @param {Window} win
 * @param {{ exclusions: string[], log: Function }} context
 *   `log(event)` records actions for the runtime report.
 * @returns {{ held: number, skipped: Record<string, number>, restoreAll: () => number }}
 */
export function startLazyEmbeds(win, context) {
  const doc = win.document;
  const skipped = {};
  const held = [];
  const noop = { held: 0, skipped: { "intersection-observer-unavailable": 1 }, restoreAll: () => 0 };
  if (typeof win.IntersectionObserver !== "function") return noop;

  const restore = (placeholder) => {
    const index = held.indexOf(placeholder);
    if (index === -1) return false;
    held.splice(index, 1);
    const src = placeholder.getAttribute(HELD_ATTRIBUTE);
    placeholder.removeAttribute(HELD_ATTRIBUTE);
    placeholder.setAttribute(STATE_ATTRIBUTE, "restored");
    // First navigation of an empty frame: replaces it, no history entry.
    placeholder.setAttribute("src", src);
    context.log({ action: "lazy-load", event: "restored", url: normalizeResourceUrl(src, win.location.href).url });
    return true;
  };

  const observer = new win.IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          observer.unobserve(entry.target);
          restore(entry.target);
        }
      });
    },
    { rootMargin: `${RESTORE_MARGIN_PX}px 0px` },
  );

  const frames = Array.prototype.slice.call(doc.getElementsByTagName("iframe"));
  const viewportHeight = win.innerHeight || 0;
  // Read positions only for video players (reading a position can make the
  // browser calculate the layout), all of them before changing the page, so
  // the layout is calculated at most once.
  const checks = frames.map((frame) => {
    const candidate = normalizeResourceUrl(frame.getAttribute("src"), win.location.href);
    let rect = null;
    try {
      rect = candidate && videoEmbedVendor(candidate) ? frame.getBoundingClientRect() : null;
    } catch (error) {
      rect = null;
    }
    return {
      frame,
      result: checkEmbedEligibility({
        src: frame.getAttribute("src"),
        loading: frame.getAttribute("loading"),
        inForm: Boolean(frame.closest && frame.closest("form")),
        handled: frame.hasAttribute(STATE_ATTRIBUTE),
        hasSrcdoc: frame.hasAttribute("srcdoc"),
        rect,
        viewportHeight,
        pageUrl: win.location.href,
        exclusions: context.exclusions,
      }),
    };
  });

  checks.forEach(({ frame, result }) => {
    if (!result.eligible) {
      skipped[result.reason] = (skipped[result.reason] || 0) + 1;
      return;
    }
    const src = frame.getAttribute("src");
    const placeholder = frame.cloneNode(false);
    placeholder.removeAttribute("src");
    placeholder.setAttribute(HELD_ATTRIBUTE, src);
    placeholder.setAttribute(STATE_ATTRIBUTE, "held");
    frame.parentNode.replaceChild(placeholder, frame);
    held.push(placeholder);
    observer.observe(placeholder);
    context.log({ action: "lazy-load", event: "held", url: normalizeResourceUrl(src, win.location.href).url });
  });

  return {
    held: held.length,
    skipped,
    restoreAll() {
      let restored = 0;
      held.slice().forEach((placeholder) => {
        observer.unobserve(placeholder);
        if (restore(placeholder)) restored += 1;
      });
      observer.disconnect();
      return restored;
    },
  };
}
