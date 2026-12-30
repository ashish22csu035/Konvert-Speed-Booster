# T-19: Script interception feasibility

Status: spike complete. Decision: **Konvert does not intercept, block, delay
or defer storefront scripts.** The script-deferral rule (T-26) produces
recommendations only.

Date: December 2026. Harness: `tools/browser-lab/interception-spike.mjs`
(local test pages, real headless browsers over the DevTools protocol).

## Question

Can a Shopify theme app embed reliably hold back third-party scripts (the
"type=text/plain + MutationObserver, release later" technique used by
script-delay apps) without breaking storefronts?

## Browsers tested

| Browser | Version | Tested |
| --- | --- | --- |
| Chrome | 159.0.8154.59 (headless) | Yes |
| Edge | 159.0.4402.55 (headless) | Yes, identical results to Chrome |
| Firefox | n/a | **Not tested** (not installed on the test machine) |
| Safari | n/a | **Not tested** (no macOS machine) |

Nothing below should be read as verified for Firefox or Safari.

## Results (Chrome and Edge)

| Experiment | What happened |
| --- | --- |
| Interceptor before parser-inserted external script | Execution blocked, **but the file was still downloaded** |
| Inline script that depends on a blocked script | `ReferenceError` (dependent code broke) |
| Interceptor installed late (as a `defer` script, which is how an app embed runs) | **Could not block**: the target script had already run |
| Dynamically inserted script (before and after `load`) | Executed anyway |
| Released scripts re-inserted with `async` (default for inserted scripts) | Order broke, `ReferenceError` |
| Released scripts re-inserted with `async = false` | Order kept |
| Released script that uses `document.write` | Output lost (`written = false`) |
| Inline `onclick` handler calling a held script | `Uncaught ReferenceError: A is not defined` |
| Released script waiting for `DOMContentLoaded` / `load` | Events never fired for it |
| `type=module` external script | Blocked |
| Dynamic `import()` | Ran (cannot be intercepted) |
| `async` and `defer` scripts | Blocked, but still downloaded |
| Inline script matched by an explicit marker | Blocked |

## Dawn (theme source, commit ff017e5)

- Every theme script is already `defer` in `<head>`; there is no
  render-blocking theme JavaScript to win back.
- Product videos sit inside `<template>` in `deferred-media` and load on
  click; direct embeds use `enablejsapi=1` and are controlled with
  `postMessage` by `pauseAllMedia`. (Konvert's lazy-embed feature therefore
  skips `enablejsapi=1` players.)
- The server scanner and the observer, run on Dawn, Craft, Sense, Refresh,
  Impulse and Prestige demo stores, found the remaining blocking scripts are
  mostly Shopify's own or app scripts that other code depends on.

## Why it is unsafe

1. **Timing.** An app embed's script is loaded with `defer`, so it runs after
   the parser has already executed every earlier script. It can only catch
   scripts inserted later. A blocking `<script>` in the theme head cannot be
   intercepted at all from an app embed.
2. **No real saving on download.** Blocked parser scripts are downloaded
   anyway; only execution is postponed.
3. **Dependencies break.** Inline code, `onclick` handlers and other scripts
   that use a held script's globals throw `ReferenceError`. Carts, variant
   pickers, consent banners and checkout buttons are typical victims.
4. **Lost lifecycle.** Released scripts miss `DOMContentLoaded` and `load`
   and cannot use `document.write`.
5. **Uncatchable paths.** `import()`, workers and scripts added by other
   scripts before the observer is ready run regardless, so behaviour is
   inconsistent between page views.
6. **Consent.** Holding and releasing scripts can run trackers in a different
   order from the consent manager's assumptions.
7. **Global patching.** Making it more reliable would require patching
   `document.createElement`, `appendChild`, `insertBefore` and friends for
   every app on the page. The Phase 3 brief forbids this unless proven safe,
   and the results above show it is not.

## Recommended approach (implemented)

- Konvert never changes scripts. The `defer-blocking-third-party-script` rule
  outputs a **recommendation** in the Resources inventory: the merchant can
  ask the app vendor to load the script with `defer`/`async`, or remove an
  unused app.
- Safe optimizations that do not touch script execution are implemented
  instead: lazy-loading of below-the-fold YouTube/Vimeo embeds (T-27) and
  conservative prefetching (T-23).
- Revisit only with a theme-level integration (code that runs before the
  theme's scripts, e.g. a snippet the merchant adds) plus Firefox and Safari
  testing, per-vendor allowlists and a rollback switch.

## Reproduce

```sh
node tools/browser-lab/interception-spike.mjs        # human-readable
node tools/browser-lab/interception-spike.mjs --json # raw results
```

It needs Chrome or Edge installed and starts them headless with a temporary
profile; nothing is sent to any store.
