# Phase 3 lab results

All numbers here are **lab** measurements: headless Chrome 159.0.8154.59 and
Edge 159.0.4402.55 on one Windows machine, December 2026. They are not field
data (real visitors, devices and networks) and are not a promise of savings on
any particular store. Firefox and Safari were not tested.

## 1. Runtime on real demo stores (`tools/browser-lab/runtime-lab.mjs`)

The app embed was simulated by injecting the config and the built runtime
into Shopify's public theme demo stores (Dawn, Craft, Sense, Refresh, Impulse,
Prestige), each loaded with and without the runtime.

- Status on every store and browser: `enabled` / `observed`.
- New console errors compared with the baseline: **0**.
- Core runtime execution: 0.6 to 4.1 ms. Observer scan: 2.2 to 14.9 ms
  (after load, in idle time).
- Long tasks: similar to baseline; the run-to-run noise is larger than any
  difference, so no claim is made.
- Interactions (Dawn, Impulse), identical with and without the runtime:
  variant change, navigation, search, account login page; add to cart worked
  on Impulse; on Dawn the demo had no enabled add-to-cart button, so that
  check is inconclusive.
- Prefetch was skipped on every store with `page-has-speculation-rules`:
  Shopify already loads its own moderate prefetch rules
  (`shopify_storefront_moderate`) on these pages.

## 2. Optimizations on local test pages (`tools/browser-lab/actions-lab.mjs`)

### Lazy video embeds (T-27)

Page: a YouTube player 3,000 px below the top, 1280×800 viewport.

| | Feature off | Feature on |
| --- | --- | --- |
| Video-host requests before scrolling | 13 (~1.2 MB) | 1 cancelled frame request (0 KB) |
| Player present after scrolling near it | yes | yes (restored) |
| `history.length` change | none | none |
| Cumulative layout shift | 0 | 0 |

Same result in Chrome and Edge. Bytes after restoring are not compared,
because the browser cache was already warm from the first run.

### Prefetch (T-23)

Page with no other speculation rules; the product page takes 600 ms to
respond. Hover the link, then click.

| | Feature off | Feature on |
| --- | --- | --- |
| Product page prefetched on hover | no | yes |
| Cart link prefetched on hover | no | **no** |
| Next page `responseStart` | 612 to 629 ms | 5 to 11 ms |
| `deliveryType` | (normal) | `navigational-prefetch` |

On real Shopify stores this benefit is normally already provided by Shopify
itself, and Konvert adds nothing there.

### Prefetch next to native rules (December 2026 update)

Shopify delivers its rules in a `Speculation-Rules` response header
(`/cdn/shopifycloud/storefront/assets/storefront/storefronts.moderate.specrules-*.json`,
tag `shopify_storefront_moderate`), often with an empty
`<script type="speculationrules">{}</script>`. Tested on a public demo store:
the header is sent only to requests that look like a Chrome-class browser
(client hints, `sec-fetch-*` and more together); a request with the
scanner's own user agent, or a Firefox one, gets none. So a server scan
that sees no header proves nothing, and the app never grants Konvert's
rules from it.

Lab fixtures copy that delivery (header pointing to a rule set with
Shopify's patterns, with or without the empty tag). Chrome 159 and Edge 159,
`node tools/browser-lab/actions-lab.mjs --only=prefetch`, all checks passed:

| Scenario | Runtime decision | Konvert tags | Product prefetched (Sec-Purpose) | Product requests | `deliveryType` |
| --- | --- | --- | --- | --- | --- |
| No native rules, Konvert off (baseline) | — | 0 | no | 1 | (normal), 612/616 ms |
| Native header + empty `{}`, even with permission | `page-has-speculation-rules` | 0 | yes, by native rules | 1 | `navigational-prefetch` |
| Native header only, no permission | `native-prefetch-assumed` | 0 | yes, by native rules | 1 | `navigational-prefetch` |
| No native rules + explicit permission | `installed` | 1 | yes, by Konvert | 1 | `navigational-prefetch` |
| Limitation: native header only + permission | `installed` (duplicate rule set) | 1 | yes | 1 | `navigational-prefetch` |

In every scenario the cart and account links were never prefetched, the
native tag was kept, and the click reused the prefetched response (one
request for the product page). Rollback in the permitted scenario removed
Konvert's tag and kept a rule set the page added itself. The last row is
why the server never publishes a permission: the runtime cannot see header
rules, so a permission next to them installs a duplicate set (the browser
still requested the page only once here).

## Reproduce

```sh
npm run build:storefront
node tools/browser-lab/runtime-lab.mjs   # reads public demo stores
node tools/browser-lab/actions-lab.mjs   # local pages + a public YouTube embed
node tools/browser-lab/actions-lab.mjs --only=prefetch   # prefetch fixtures only, no internet
```
