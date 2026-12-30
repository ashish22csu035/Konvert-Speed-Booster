/**
 * @file Image Optimizer, catalogue analysis (Phase 5). Pure and
 * browser-safe; read-only.
 *
 * Inputs are real data only:
 * - product images from the Admin API (read_products): URL, pixel size,
 *   alt text, MIME type and original file size where Shopify reports them;
 * - the latest audit's Lighthouse image list and LCP element;
 * - the latest resource scan's images (displayed size, width/height
 *   attributes, srcset).
 *
 * Every finding is labelled:
 * - CONFIRMED: read directly from the data (a missing alt text, a 6000 px
 *   source, Lighthouse listing the image as larger than needed);
 * - SUSPECTED: a likely problem the data cannot prove (a large PNG original
 *   may or may not be delivered as such, depending on how the theme requests
 *   it).
 * No savings are estimated here; only Lighthouse's own figures are shown.
 */

/** Longest side above which a source image is unusually large. */
export const LARGE_SOURCE_PX = 4000;
/** Original file size above which an upload is unusually heavy. */
export const LARGE_FILE_BYTES = 2 * 1024 * 1024;
const PNG_SUSPECT_BYTES = 1024 * 1024;
const FILENAME_ALT = /\.(jpe?g|png|gif|webp|avif|heic)$/i;
const CAMERA_ALT = /^(img|image|dsc|dscn|photo|pic|screenshot)[\s_-]*\d+/i;

export const FINDING_LABELS = {
  "missing-metadata": "Size not reported",
  "large-source": "Very large source image",
  "large-file": "Heavy original file",
  "png-photo": "Large PNG original",
  "missing-alt": "Missing alt text",
  "weak-alt": "Weak alt text",
  "lighthouse-oversized": "Delivered larger than needed",
  "lcp-image": "Main (LCP) image on the audited page",
  "missing-dimensions": "No width and height attributes",
  "not-responsive": "No srcset (one size for every screen)",
};

/** The file name part of an image URL, without size suffixes or query. */
export function imageKey(url) {
  try {
    const path = new URL(url, "https://placeholder.invalid").pathname;
    const name = decodeURIComponent(path.split("/").pop() ?? "");
    // Shopify CDN variants: name_800x.jpg, name_1200x800_crop_center.jpg
    return name.toLowerCase().replace(/_(\d+x\d*|x\d+)(_crop_\w+)?(@\dx)?(?=\.)/, "").replace(/\.\w+$/, "");
  } catch {
    return "";
  }
}

function altFinding(alt) {
  const text = String(alt ?? "").trim();
  if (!text) return { id: "missing-alt", confidence: "CONFIRMED", detail: "No alt text: screen readers and search engines get no description." };
  if (FILENAME_ALT.test(text) || CAMERA_ALT.test(text) || text.length < 4) {
    return { id: "weak-alt", confidence: "CONFIRMED", detail: `Alt text "${text.slice(0, 60)}" looks like a file name or is too short to describe the image.` };
  }
  return null;
}

/**
 * @param {object} input
 * @param {{ productId: string, productTitle: string, productUrl: string | null,
 *   mediaId: string, position: number, url: string, width: number | null,
 *   height: number | null, alt: string | null, mimeType: string | null,
 *   fileSize: number | null }[]} input.images From readProductImages.
 * @param {{ url: string, totalBytes: number, wastedBytes: number | null, reasons: string[] }[]} [input.lighthouse]
 * @param {string | null} [input.lcpSnippet] The audit's LCP element HTML.
 * @param {{ url: string, details?: object }[]} [input.scanImages]
 * @returns {{ images: object[], counts: Record<string, number>, analysed: number }}
 *   Each image keeps its media ID, position and product (nothing is
 *   reordered or changed) and gets `findings: { id, confidence, detail }[]`.
 */
export function analyseCatalog({ images, lighthouse = [], lcpSnippet = null, scanImages = [] }) {
  const lighthouseByKey = new Map(lighthouse.map((item) => [imageKey(item.url), item]));
  const scanByKey = new Map(scanImages.map((item) => [imageKey(item.url), item]));
  const lcpSrc = /\bsrc\s*=\s*"([^"]+)"/i.exec(String(lcpSnippet ?? ""))?.[1];
  const lcpKey = lcpSrc ? imageKey(lcpSrc.replace(/…$/, "")) : null;
  const counts = {};

  const analysed = images.map((image) => {
    const findings = [];
    const key = imageKey(image.url);
    const longest = Math.max(image.width ?? 0, image.height ?? 0);

    if (!image.width || !image.height) {
      findings.push({ id: "missing-metadata", confidence: "CONFIRMED", detail: "Shopify did not report this image's pixel size, so its size cannot be checked." });
    } else if (longest > LARGE_SOURCE_PX) {
      findings.push({ id: "large-source", confidence: "CONFIRMED", detail: `Source is ${image.width}×${image.height} px. Storefronts rarely show images wider than 2000–3000 px; whether visitors download it this large depends on the theme (see Lighthouse findings).` });
    }
    if (typeof image.fileSize === "number" && image.fileSize > LARGE_FILE_BYTES) {
      findings.push({ id: "large-file", confidence: "CONFIRMED", detail: `Original upload is ${(image.fileSize / 1024 / 1024).toFixed(1)} MB. Shopify resizes and converts images when the theme requests a size, so visitors may not download this file.` });
    }
    if (image.mimeType === "image/png" && typeof image.fileSize === "number" && image.fileSize > PNG_SUSPECT_BYTES) {
      findings.push({ id: "png-photo", confidence: "SUSPECTED", detail: "A large PNG original. If it is a photo, a JPEG original is usually much smaller; if it has transparency or sharp graphics, PNG may be right." });
    }
    const alt = altFinding(image.alt);
    if (alt) findings.push(alt);

    const delivered = key ? lighthouseByKey.get(key) : null;
    if (delivered) {
      findings.push({
        id: "lighthouse-oversized",
        confidence: "CONFIRMED",
        detail: `Lighthouse listed it on the audited page: ${Math.round(delivered.totalBytes / 1024)} KB${typeof delivered.wastedBytes === "number" ? `, Lighthouse estimate ${Math.round(delivered.wastedBytes / 1024)} KB could be saved` : ""}${delivered.reasons?.length ? ` (${delivered.reasons.join("; ")})` : ""}.`,
      });
    }
    if (key && lcpKey && key === lcpKey) {
      findings.push({ id: "lcp-image", confidence: "CONFIRMED", detail: "This is the largest element of the audited page: it should load eagerly and with priority, not lazily." });
    }
    const seen = key ? scanByKey.get(key) : null;
    if (seen?.details?.hasDimensions === false) {
      findings.push({ id: "missing-dimensions", confidence: "CONFIRMED", detail: "In the latest scan this image had no width and height attributes, which can cause layout shifts." });
    }
    if (seen?.details?.responsive === false) {
      findings.push({ id: "not-responsive", confidence: "CONFIRMED", detail: "In the latest scan this image had no srcset, so every screen gets the same file; on phones that is often larger than needed." });
    }
    for (const finding of findings) counts[finding.id] = (counts[finding.id] ?? 0) + 1;
    return { ...image, findings };
  });

  return { images: analysed, counts, analysed: analysed.length };
}

/**
 * Filters and sorts analysed images for the page (no data is changed).
 *
 * @param {object[]} images From analyseCatalog.
 * @param {{ finding?: string, confidence?: string, sort?: "findings" | "size" | "product" }} options
 * @returns {object[]}
 */
export function filterImages(images, { finding = "", confidence = "", sort = "findings" } = {}) {
  const filtered = images.filter(
    (image) =>
      (!finding || image.findings.some((item) => item.id === finding)) &&
      (!confidence || image.findings.some((item) => item.confidence === confidence)),
  );
  const pixels = (image) => (image.width ?? 0) * (image.height ?? 0);
  const sorters = {
    findings: (a, b) => b.findings.length - a.findings.length || pixels(b) - pixels(a),
    size: (a, b) => (b.fileSize ?? -1) - (a.fileSize ?? -1) || pixels(b) - pixels(a),
    product: (a, b) => a.productTitle.localeCompare(b.productTitle) || a.position - b.position,
  };
  return [...filtered].sort(sorters[sort] ?? sorters.findings);
}
