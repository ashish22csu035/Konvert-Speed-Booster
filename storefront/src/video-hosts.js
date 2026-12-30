/**
 * @file The video players that the lazy-embed action (T-27) may hold back,
 * matched by host and player path. Shared by lazy-embeds.js (runtime core),
 * rules.js and classify.js so all three agree on what counts as a verified
 * video embed.
 */
import { hostMatches } from "./urls.js";

/** Verified embed hosts per vendor, and the path of their player pages. */
export const VIDEO_EMBEDS = [
  { vendorId: "youtube", hosts: ["youtube.com", "youtube-nocookie.com"], path: /^\/embed\// },
  { vendorId: "vimeo", hosts: ["player.vimeo.com"], path: /^\/video\// },
];

/**
 * The vendor of a verified video player URL, or null.
 *
 * @param {{ host: string, path: string }} url A normalised URL.
 * @returns {"youtube" | "vimeo" | null}
 */
export function videoEmbedVendor(url) {
  for (const embed of VIDEO_EMBEDS) {
    if (embed.hosts.some((domain) => hostMatches(url.host, domain)) && embed.path.test(url.path)) {
      return embed.vendorId;
    }
  }
  return null;
}
