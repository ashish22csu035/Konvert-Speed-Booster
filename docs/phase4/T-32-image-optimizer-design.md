# T-32: Image Optimizer — scope decision and design

Status: **design only, plus a read-only analysis page.** Konvert does not
compress, replace, rename or delete any image. Nothing in this document is
implemented beyond the read-only analysis at `/app/image-optimizer`.

Date: December 2026.

## Decision needed from the owner

| Option | What merchants get | Scopes | Risk |
| --- | --- | --- | --- |
| **A. Read-only analysis (implemented)** | Which images on audited pages are oversized or in old formats, with Lighthouse's byte estimates and scan findings, and what to change | none new | None: nothing is written |
| B. Guided theme sizing | A: plus step-by-step guidance for theme image widths (`image_url: width:`) and `loading`/`fetchpriority` | none new | None for Konvert; merchant edits a duplicate theme |
| C. Product image replacement | Konvert recompresses product images and swaps them in place | `read_products`, `write_products`, `write_files` (to be confirmed) | High: touches catalogue data |

Recommendation: ship A now and add B to the Fix Center. Build C only once
it has been approved, and only if every guarantee below can be met in a test
store. Shopify's CDN already serves resized WebP or AVIF when the theme asks
for a width, so most of the savings come from theme sizing (B). Recompressing
originals (C) adds little on top of that and carries most of the risk.

## Requirements for option C (non-negotiable)

If any of these cannot be guaranteed for an image, Konvert must not replace
it.

1. **Media IDs stay the same.** Replace the file behind the existing
   `MediaImage` rather than deleting it and creating a new one. The Admin
   GraphQL `fileUpdate` mutation (`originalSource` on `FileUpdateInput`) is
   the candidate. Before any build, confirm on the API version the app
   targets that it keeps the media ID, position and variant links.
2. **Image order is unchanged.** Record the `product.media` order before the
   change and compare it after. If the order differs, restore immediately.
3. **Variant links are intact.** Record each variant's `media` IDs before the
   change and compare them after.
4. **Alt text is unchanged.** It is copied explicitly and verified.
5. **Originals are kept** for restore: keep the original file URL and
   checksum, plus a copy in storage that Konvert controls, for at least 30
   days. Restore uses the same in-place mechanism.
6. **The new file is genuinely better.** Apply it only when it is smaller by
   at least 10%, has the same pixel dimensions (or the merchant explicitly
   chose a resize), and passes a visual-difference threshold. Otherwise keep
   the original.
7. **Merchant consent per batch.** Show a preview of before/after sizes for
   each batch. Never run automatically, and never on all products by default.
8. **Rate-limited, resumable jobs.** These run on the background worker
   (T-11), with per-image state (pending, replaced, verified, restored or
   failed) and an audit log. A failure in the middle of a batch leaves every
   image either untouched or replaced and verified.
9. **No theme assets, no files outside product media**, unless that is
   separately approved.

## Data model sketch (option C, not created)

`ImageOptimization { id, shopId, productId, mediaId, originalUrl,
originalChecksum, originalBytes, newBytes, state, verifiedAt, restoredAt,
error }`. Unique on (shopId, mediaId) while active. Deleted on uninstall
together with stored originals.

## What the read-only page shows (option A)

- From the latest completed audit, Lighthouse's "image delivery" list
  (`report.insights.images`, see `psi-report.server.js`): URL, size, possible
  saving and Lighthouse's reason.
- From the latest resource scan, the `oversized-image`,
  `lazy-offscreen-image` and `eager-first-screen-image` findings.
- Which images are served from Shopify's CDN (fixable through theme sizing)
  and which come from other hosts (only their vendor can fix those).
- No totals beyond what Lighthouse reported. No "optimized" state, because
  Konvert has not changed anything.
