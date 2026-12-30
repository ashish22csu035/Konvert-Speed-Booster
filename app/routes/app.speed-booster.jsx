/**
 * @file Speed Booster (/app/speed-booster): what the storefront optimization
 * engine does on this store, read from the shop's settings
 * (shop-settings.server.js). Changes are made in Settings; the inventory is
 * on the Resources page.
 *
 * The page states plainly which optimizations exist, which are on, and which
 * are deliberately not offered (script deferral: see
 * docs/phase3/T-19-script-interception-feasibility.md). No speed gains are
 * claimed: none have been measured on this store.
 */
import { useLoaderData } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getShopSettings } from "../services/shop-settings.server";
import { getNativePrefetchEvidence } from "../services/resource-inventory.server";
import { describeRuntimeStatus, describeSyncStatus } from "../settings/status";
import { BROWSER_ACTIVITY_NOTE, PREFETCH_OUTCOMES, describePrefetch } from "../prefetch/status";
import { formatDateTime } from "../audits/format";
import { SECTIONS } from "../navigation/sections";

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const [settings, evidence] = await Promise.all([
    getShopSettings(db, session.shop),
    getNativePrefetchEvidence(db, session.shop),
  ]);
  return {
    evidence,
    settings: {
      optimizationEnabled: settings.optimizationEnabled,
      lazyEmbedsEnabled: settings.lazyEmbedsEnabled,
      prefetchEnabled: settings.prefetchEnabled,
      excludedCount: Array.isArray(settings.excludedScripts) ? settings.excludedScripts.length : 0,
      configVersion: settings.configVersion,
      syncedVersion: settings.syncedVersion,
      syncError: settings.syncError,
    },
  };
};

function Feature({ title, on, masterOn, badge, children }) {
  const state = badge ?? (!masterOn ? ["Off (master switch off)", "neutral"] : on ? ["On", "success"] : ["Off", "neutral"]);
  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="base" alignItems="center">
        <s-text type="strong">{title}</s-text>
        <s-badge tone={state[1]}>{state[0]}</s-badge>
      </s-stack>
      <s-text color="subdued">{children}</s-text>
    </s-stack>
  );
}

export default function SpeedBoosterPage() {
  const { settings, evidence } = useLoaderData();
  const runtime = describeRuntimeStatus(settings);
  const prefetch = describePrefetch(settings, evidence);
  const sync = describeSyncStatus(settings);
  const master = settings.optimizationEnabled;

  return (
    <s-page heading={SECTIONS.speedBooster.title}>
      <s-section heading="Status">
        <s-stack gap="base">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">Optimizations</s-text>
              <s-badge tone={runtime.tone}>{runtime.label}</s-badge>
            </s-stack>
            <s-text color="subdued">{runtime.message}</s-text>
          </s-stack>
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-text type="strong">Storefront settings</s-text>
            <s-badge tone={sync.tone}>{sync.label}</s-badge>
          </s-stack>
          <s-link href={SECTIONS.settings.path}>Change these in Settings</s-link>
        </s-stack>
      </s-section>

      <s-section heading="What Konvert does on your storefront">
        <s-stack gap="base">
          <Feature title="Observe page resources" on masterOn={master}>
            Lists the files each page loads and classifies them, in the
            visitor&apos;s browser only. Nothing is sent anywhere and nothing is
            changed.
          </Feature>
          <Feature title="Lazy-load video embeds" on={settings.lazyEmbedsEnabled} masterOn={master}>
            YouTube and Vimeo players below the first screen load when a visitor
            scrolls near them. Their space on the page stays the same.
          </Feature>
          <Feature title="Prefetch likely next pages" badge={[prefetch.label, prefetch.tone]}>
            {prefetch.message} Shopify&apos;s own rules are never changed or
            removed. Konvert&apos;s rules (never for cart, checkout or account
            pages) are only used where native rules are confirmed absent, which
            the app cannot currently confirm on a live store.
          </Feature>
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">Delay or defer scripts</s-text>
              <s-badge tone="neutral">Not offered</s-badge>
            </s-stack>
            <s-text color="subdued">
              Scripts cannot be held back reliably from an app embed without
              risking broken carts, consent banners or apps, so Konvert never
              changes scripts. The Resources page points out scripts worth
              raising with their app or vendor instead.
            </s-text>
          </s-stack>
          <s-text color="subdued">
            Files you exclude in Settings ({settings.excludedCount}) are never
            changed. Adding ?konvert=off to a storefront address turns Konvert
            off for that page view.
          </s-text>
        </s-stack>
      </s-section>

      <s-section heading="Prefetching: what was checked">
        <s-stack gap="base">
          <s-paragraph>
            {evidence.checkedAt
              ? `Last server scan: ${formatDateTime(evidence.checkedAt)} (${evidence.scanStatus === "COMPLETED" ? "completed" : "failed"}).`
              : "No server scan yet. Run one on the Resources page."}
          </s-paragraph>
          {evidence.pages.length > 0 && (
            <s-table>
              <s-table-header-row>
                <s-table-header>Page</s-table-header>
                <s-table-header>Type</s-table-header>
                <s-table-header>Native rules</s-table-header>
                <s-table-header>Speculation-Rules header</s-table-header>
                <s-table-header>Rules tags</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {evidence.pages.map((page) => (
                  <s-table-row key={`${page.pageType}${page.path}`}>
                    <s-table-cell>{page.path}</s-table-cell>
                    <s-table-cell>{page.pageType}</s-table-cell>
                    <s-table-cell>
                      {{
                        present: "Found",
                        failed: `Not read (${page.errorCode})`,
                        "not-recorded": "Not recorded (older scan)",
                      }[page.status] ?? "Not seen (not proof of absence)"}
                    </s-table-cell>
                    <s-table-cell>{page.header ?? "—"}</s-table-cell>
                    <s-table-cell>{page.status === "failed" || page.status === "not-recorded" ? "—" : page.tags}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          )}
          <s-text color="subdued">{BROWSER_ACTIVITY_NOTE}</s-text>
          <s-unordered-list>
            {PREFETCH_OUTCOMES.map((outcome) => (
              <s-list-item key={outcome.reason}>
                <s-text type="strong">{outcome.label}</s-text> ({outcome.reason}): {outcome.description}
              </s-list-item>
            ))}
          </s-unordered-list>
        </s-stack>
      </s-section>

      <s-section heading="Inventory">
        <s-paragraph>
          See every file your storefront loads, who provides it and what could
          be improved on the <s-link href={SECTIONS.resources.path}>Resources</s-link>{" "}
          page.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}
