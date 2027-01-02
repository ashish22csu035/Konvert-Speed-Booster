/**
 * @file The Audits page (/app/audits): the "run a new audit" form, the live
 * versus draft theme comparison, the latest audit's report and the shop's
 * audit history.
 *
 * - Loader: the shop's recent audits, the audits used for the comparison and
 *   the latest completed report (audit-store.server.js); the store's primary
 *   address, storefront password state and themes (audit-target.server.js);
 *   and whether a PageSpeed key is configured (config.server.js).
 * - Action: works out the URL for the chosen theme and page
 *   (resolveAuditTarget) and queues the audit with startAudit
 *   (run-audit.server.js). It returns at once; the background worker
 *   (`npm run worker`) runs PageSpeed. A password-protected store is audited
 *   through the preview link saved in Settings; without a usable one the
 *   request is refused with a link to Settings (`settingsHref`).
 * - Page: AuditForm submits through a fetcher. The queued or running audit is
 *   followed with useAuditStatus (polling /app/audit-status/:id); when it
 *   finishes, the loader data is reloaded, so the new audit appears in the
 *   report, the comparison and the history, and a banner gives the outcome.
 */
import { useEffect, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  findLatestCompletedAudit,
  listAudits,
  listComparableAudits,
} from "../services/audit-store.server";
import { ACCESS_REFUSAL_CODES, startAudit } from "../services/run-audit.server";
import { getStorefrontAccess } from "../services/storefront-access.server";
import {
  loadStoreContext,
  lookupStorefrontPath,
  resolveAuditTarget,
} from "../services/audit-target.server";
import { getPageSpeedApiKey } from "../services/config.server";
import { describeProgress, isActiveStatus } from "../audits/progress";
import { useAuditStatus } from "../audits/use-audit-status";
import { buildComparison } from "../audits/compare";
import { DEVICE_LABELS, formatDateTime } from "../audits/format";
import { pageTypeLabel, themeLabel } from "../audits/targets";
import { isReliableAudit } from "../audits/storefront-check";
import { AuditForm } from "../components/audits/AuditForm";
import { AuditHistory } from "../components/audits/AuditHistory";
import { AuditReport } from "../components/audits/AuditReport";
import { ThemeComparison } from "../components/audits/ThemeComparison";
import { StorefrontCheckNotice } from "../components/audits/StorefrontCheckNotice";
import { SECTIONS } from "../navigation/sections";

// Shopify admin page where the storefront password is turned off.
const PASSWORD_SETTINGS_URL = "shopify://admin/online_store/preferences";
const APP_SETTINGS_URL = "/app/settings";

// The shop always comes from the verified session, never from the browser.
export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);

  const audits = await listAudits(db, session.shop);
  const [comparable, latest, store, access] = await Promise.all([
    listComparableAudits(db, session.shop),
    findLatestCompletedAudit(db, session.shop),
    loadStoreContext(admin, session),
    getStorefrontAccess(db, session.shop),
  ]);

  return {
    audits,
    comparison: buildComparison(comparable, store.themes),
    latest,
    store,
    // The preview link's status only, never the link.
    previewLink: access.previewLink,
    // Only whether a key exists is sent to the browser, never the key.
    hasApiKey: Boolean(getPageSpeedApiKey()),
  };
};

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();

  const store = await loadStoreContext(admin, session);
  const target = await resolveAuditTarget({
    input: {
      pageType: form.get("pageType"),
      theme: form.get("theme"),
      url: form.get("url"),
      handle: form.get("handle"),
    },
    context: store,
    shopDomain: session.shop,
    // A chosen product or collection is looked up again in this shop's own
    // catalogue; the browser's value is never used as a URL.
    lookupPath: (kind, handle) => lookupStorefrontPath(admin, kind, handle),
  });
  if (target.error) return { error: target.error };

  // Returns as soon as the audit is queued: { auditId, status: "QUEUED" },
  // { auditId, status: "FAILED", errorMessage } when the queue is down, or
  // { error } when the request was refused.
  const result = await startAudit({
    db,
    shopDomain: session.shop,
    url: target.url,
    device: form.get("device"),
    // The Admin API's answer on the storefront password (null when unknown).
    target: { ...target, passwordEnabled: store.passwordEnabled },
  });
  return Object.values(ACCESS_REFUSAL_CODES).includes(result.code)
    ? { ...result, settingsHref: APP_SETTINGS_URL }
    : result;
};

// Shown while the storefront is password-protected.
function PasswordBanner({ previewLink }) {
  if (previewLink?.saved && previewLink.status !== "EXPIRED") {
    return (
      <s-banner tone="info" heading="Your storefront is password-protected">
        Audits are sent through the preview link saved in Settings, and each
        result is checked to confirm PageSpeed saw your storefront, not the
        password page.
        {previewLink.status === "OK" ? "" : " The link has not been confirmed yet; it is checked before each audit."}
        <s-button slot="secondary-actions" href={APP_SETTINGS_URL}>
          Manage preview link
        </s-button>
      </s-banner>
    );
  }
  return (
    <s-banner tone="warning" heading="Your storefront is password-protected">
      {previewLink?.status === "EXPIRED"
        ? "Your saved preview link has expired, so audits would only reach the password page. Save a new preview link in Settings to audit your storefront."
        : "To audit your actual storefront instead of the password page, add a theme preview link in Settings. Google PageSpeed cannot enter your storefront password."}
      <s-button slot="secondary-actions" href={APP_SETTINGS_URL}>
        Open Settings
      </s-button>
      <s-button slot="secondary-actions" href={PASSWORD_SETTINGS_URL} target="_top">
        Open password settings
      </s-button>
    </s-banner>
  );
}

// The outcome of the audit this page followed, once it has finished.
function ResultBanner({ result }) {
  if (!result?.id) return null;
  const link = <s-link href={`/app/audits/${result.id}`}>Open the full report</s-link>;
  if (result.status === "COMPLETED") {
    return (
      <s-banner tone="success" heading="Audit completed">
        {typeof result.performanceScore === "number"
          ? `Performance score: ${result.performanceScore}. The report below has been updated. `
          : "The report below has been updated. "}
        {link}
      </s-banner>
    );
  }
  if (result.status === "FAILED") {
    return (
      <s-banner tone="critical" heading="The audit failed">
        {result.errorMessage ?? "PageSpeed could not complete the audit."} {link}
      </s-banner>
    );
  }
  return null;
}

// Progress of the queued or running audit. The elapsed time is added only in
// the browser, so the server-rendered text matches the first browser render.
function ProgressBanner({ audit }) {
  const [now, setNow] = useState(null);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const text = describeProgress(audit, now);
  if (!text) return null;
  const where = audit.pageType ? pageTypeLabel(audit.pageType) : audit.requestedUrl;
  return (
    <s-banner tone="info" heading={audit.status === "RUNNING" ? "Audit running" : "Audit queued"}>
      {where && audit.device ? `${where} on ${DEVICE_LABELS[audit.device].toLowerCase()}. ` : ""}
      {text}
    </s-banner>
  );
}

function LatestReport({ audit }) {
  if (!audit) {
    return (
      <s-section heading="Latest audit report">
        <s-paragraph>
          No completed audit yet. Run an audit above to see Lighthouse scores,
          Core Web Vitals and the issues found on your page.
        </s-paragraph>
      </s-section>
    );
  }

  return (
    <>
      <s-section heading="Latest audit report">
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text type="strong">{audit.pageType ? pageTypeLabel(audit.pageType) : audit.requestedUrl}</s-text>
            <s-badge tone="info">Lighthouse lab</s-badge>
          </s-stack>
          <s-text color="subdued">
            {themeLabel(audit)} · {DEVICE_LABELS[audit.device]} · {formatDateTime(audit.createdAt)}
          </s-text>
          <s-text color="subdued">Tested: {audit.finalUrl ?? audit.requestedUrl}</s-text>
          <s-link href={`/app/audits/${audit.id}`}>Open this report on its own page</s-link>
        </s-stack>
      </s-section>
      <StorefrontCheckNotice audit={audit} />
      <AuditReport audit={audit} />
    </>
  );
}

export default function AuditsPage() {
  const { audits, comparison, latest, store, previewLink, hasApiKey } = useLoaderData();
  const fetcher = useFetcher();
  const started = fetcher.state === "idle" ? fetcher.data : undefined;
  // The audit to follow: the one this page just queued, or one already
  // queued or running for the store (another tab, or before a reload).
  const loaderActive = audits.find((audit) => isActiveStatus(audit.status)) ?? null;
  const trackedId = (started?.status === "QUEUED" ? started.auditId : null) ?? loaderActive?.id ?? null;
  const knownRow = audits.find((audit) => audit.id === trackedId) ?? null;
  const { audit: polled } = useAuditStatus(
    trackedId,
    knownRow?.status ?? (started?.auditId === trackedId ? started.status : null),
  );
  // Polled status fields merged over what the loader knows (page, device).
  const tracked = trackedId ? { ...(knownRow ?? { id: trackedId, status: "QUEUED" }), ...(polled ?? {}) } : null;
  const activeAudit = tracked && isActiveStatus(tracked.status) ? tracked : null;
  const finishedAudit =
    started?.status === "FAILED"
      ? { id: started.auditId, status: "FAILED", errorMessage: started.errorMessage }
      : polled && !isActiveStatus(polled.status)
        ? polled
        : null;
  const hasDrafts = store.themes ? store.themes.some((theme) => theme.role !== "MAIN") : null;

  return (
    <s-page heading={SECTIONS.audits.title}>
      <s-box paddingBlockEnd="base">
        <s-text color="subdued">
          Test your storefront with Google PageSpeed Insights: your live theme,
          or a draft theme before you publish it.
        </s-text>
      </s-box>

      {!hasApiKey && (
        <s-banner tone="warning" heading="PageSpeed API key missing">
          Audits will fail until PAGESPEED_API_KEY is added to the app&apos;s
          environment and the server is restarted.
        </s-banner>
      )}

      {store.passwordEnabled === true && <PasswordBanner previewLink={previewLink} />}

      {activeAudit && <ProgressBanner audit={activeAudit} />}

      <ResultBanner result={finishedAudit} />

      <AuditForm
        fetcher={fetcher}
        themes={store.themes}
        themesStatus={store.themesStatus}
        storeUrl={store.storeUrl}
        activeAudit={activeAudit}
        products={store.products}
        collections={store.collections}
        pagesStatus={store.pagesStatus}
      />
      <ThemeComparison
        comparison={comparison}
        themesStatus={store.themesStatus}
        hasDrafts={hasDrafts}
        unconfirmedCount={audits.filter((audit) => audit.status === "COMPLETED" && !isReliableAudit(audit)).length}
      />
      <LatestReport audit={latest} />
      <AuditHistory audits={audits} themes={store.themes} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
