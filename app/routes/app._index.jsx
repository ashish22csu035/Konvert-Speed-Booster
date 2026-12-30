/**
 * @file The Dashboard (/app), the page opened by the app's name in the Admin
 * sidebar: an overview of the store's measured performance, whether Konvert
 * is set up and running, the biggest issues found and what to do next.
 *
 * Every value comes from existing data; nothing is estimated or invented
 * (T-18):
 * - Loader: the shop's settings (shop-settings.server.js), its audits, the
 *   latest completed report and the previous comparable one
 *   (audit-store.server.js), the live theme from the Admin API
 *   (audit-target.server.js), the latest resource scan
 *   (resource-inventory.server.js), Fix Center actions, schedules, alerts
 *   and real-user samples. All scoped to the session's shop. Optional parts
 *   load independently: one that fails shows "could not be loaded" instead
 *   of breaking the page.
 * - Page: the app embed status is read in the browser from App Bridge, with
 *   the same hook as Settings (settings/use-embed-status.js). The banner,
 *   setup progress and alerts are decided in dashboard/overview.js.
 *
 * There is no action: audits run on the Audits page, settings are saved in
 * Settings.
 */
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getShopSettings } from "../services/shop-settings.server";
import {
  findLatestCompletedAudit,
  findPreviousComparableAudit,
  listAudits,
} from "../services/audit-store.server";
import { loadStoreContext } from "../services/audit-target.server";
import { latestScanSummary, listScanFindings } from "../services/resource-inventory.server";
import { listAlerts, listSchedules } from "../services/schedules.server";
import { getRumSummary } from "../services/rum.server";
import { listFixActions } from "../fixes/fix-actions.server";
import { buildFixList } from "../fixes/rules";
import { STATUS_BADGES as FIX_BADGES } from "../fixes/fix-types";
import { compareAudits } from "../audits/before-after";
import { describeAggregation } from "../audits/median";
import { describeProgress, isActiveStatus } from "../audits/progress";
import { describeSchedule } from "../schedules/schedule-time";
import { MIN_RUM_SAMPLES } from "../rum/payload";
import { CATEGORY_BADGES, FIELD_METRICS, formatFieldValue } from "../audits/field";
import { themeEditorUrl } from "../settings/status";
import { useEmbedStatus } from "../settings/use-embed-status";
import {
  buildAlerts,
  describeOptimizationBanner,
  scoreRange,
  setupTasks,
} from "../dashboard/overview";
import {
  CORE_WEB_VITALS,
  describeFieldCategory,
  DEVICE_LABELS,
  formatDate,
  formatDateTime,
  NOT_AVAILABLE,
  STATUS_BADGES,
} from "../audits/format";
import { buildIssues } from "../audits/issues";
import { pageTypeLabel, themeLabel } from "../audits/targets";
import { ScoreGauge } from "../components/audits/ScoreGauge";
import { SECTIONS } from "../navigation/sections";

const SCORE_CARDS = [
  { key: "performanceScore", label: "Performance" },
  { key: "accessibilityScore", label: "Accessibility" },
  { key: "bestPracticesScore", label: "Best Practices" },
  { key: "seoScore", label: "SEO" },
];
const CARD_COLUMNS = "repeat(auto-fit, minmax(150px, 1fr))";
const MAX_TOP_FIXES = 5;
const HISTORY_ROWS = 5;

// An optional part of the page: its value, or { failed: true } (logged by
// type only) so one failing query does not break the Dashboard.
async function optional(name, promise) {
  try {
    return { value: await promise };
  } catch (error) {
    console.error(`Dashboard: ${name} could not be loaded (${error?.name ?? "Error"}).`);
    return { failed: true, value: null };
  }
}

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const shopDomain = session.shop;

  const settings = await getShopSettings(db, shopDomain);
  const [audits, latest, store, scan] = await Promise.all([
    listAudits(db, shopDomain),
    findLatestCompletedAudit(db, shopDomain),
    loadStoreContext(admin, session),
    latestScanSummary(db, shopDomain),
  ]);
  const [previous, findings, fixActions, schedules, alerts, rum] = await Promise.all([
    optional("previous audit", latest ? findPreviousComparableAudit(db, shopDomain, latest) : Promise.resolve(null)),
    optional("scan findings", listScanFindings(db, shopDomain)),
    optional("fix actions", listFixActions(db, shopDomain)),
    optional("schedules", listSchedules(db, shopDomain)),
    optional("alerts", listAlerts(db, shopDomain, { take: 3 })),
    optional("real-user data", settings.rumEnabled ? getRumSummary(db, shopDomain, { device: "mobile" }) : Promise.resolve(null)),
  ]);
  const comparison = latest && previous.value ? compareAudits(previous.value, latest) : null;
  const fixList = findings.value ? buildFixList({ audit: latest, scan: findings.value.scan, scanResources: findings.value.resources }) : null;

  return {
    shop: { domain: settings.shop.domain },
    liveTheme: store.themes?.find((theme) => theme.role === "MAIN")?.name ?? null,
    // Only these settings fields are sent to the browser.
    settings: {
      optimizationEnabled: settings.optimizationEnabled,
      lazyEmbedsEnabled: settings.lazyEmbedsEnabled,
      prefetchEnabled: settings.prefetchEnabled,
      configVersion: settings.configVersion,
      syncedVersion: settings.syncedVersion,
      syncError: settings.syncError,
    },
    audits,
    latest,
    scan,
    comparison: comparison && {
      beforeId: comparison.beforeId,
      beforeDate: comparison.beforeDate,
      scores: comparison.scores.filter((row) => row.key === "performanceScore"),
      metrics: comparison.metrics.filter((row) => ["lcpMs", "cls", "tbtMs"].includes(row.key)),
      notes: comparison.notes ?? [],
    },
    previousFailed: Boolean(previous.failed),
    fixes: {
      failed: Boolean(findings.failed || fixActions.failed),
      issueCount: fixList?.length ?? null,
      actions: (fixActions.value ?? []).slice(0, 5).map(({ id, title, status, fixType }) => ({ id, title, status, fixType })),
    },
    monitoring: {
      rumEnabled: settings.rumEnabled,
      failed: Boolean(rum.failed),
      sampleCount: rum.value?.sampleCount ?? null,
      metrics: rum.value?.metrics ?? null,
      window: rum.value?.window ?? null,
    },
    schedules: { failed: Boolean(schedules.failed), items: schedules.value ?? [] },
    regressionAlerts: { failed: Boolean(alerts.failed), items: alerts.value ?? [] },
    // eslint-disable-next-line no-undef
    editorUrl: themeEditorUrl(session.shop, process.env.SHOPIFY_API_KEY || ""),
  };
};

function auditPageText(audit) {
  return audit.pageType ? pageTypeLabel(audit.pageType) : audit.requestedUrl;
}

function ActionLink({ action }) {
  if (!action) return null;
  return action.external ? (
    <s-link href={action.href} target="_blank">
      {action.label}
    </s-link>
  ) : (
    <s-link href={action.href}>{action.label}</s-link>
  );
}

function StatusBanner({ banner }) {
  return (
    <s-banner tone={banner.tone} heading={banner.heading}>
      <s-stack gap="small-200">
        <s-text>{banner.message}</s-text>
        <ActionLink action={banner.action} />
      </s-stack>
    </s-banner>
  );
}

function SetupProgress({ setup }) {
  const percent = Math.round((setup.doneCount / setup.total) * 100);
  return (
    <s-section heading="Set up Konvert Speed Booster">
      <s-stack gap="base">
        <s-stack gap="small-200">
          <s-text color="subdued">
            {setup.doneCount} of {setup.total} steps complete
          </s-text>
          <div
            role="progressbar"
            aria-label="Setup progress"
            aria-valuemin={0}
            aria-valuemax={setup.total}
            aria-valuenow={setup.doneCount}
            style={{ height: 8, borderRadius: 4, background: "#e3e3e3", overflow: "hidden" }}
          >
            <div style={{ width: `${percent}%`, height: "100%", background: "#303030" }} />
          </div>
        </s-stack>
        {setup.tasks.map((task) => (
          <s-box key={task.id} border="base" borderRadius="base" padding="base">
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <s-stack gap="none">
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <s-text type="strong">{task.title}</s-text>
                  <s-badge tone={task.done ? "success" : task.note ? "neutral" : "warning"}>
                    {task.done ? "Done" : task.note ? "Not confirmed" : "To do"}
                  </s-badge>
                </s-stack>
                <s-text color="subdued">{task.note ?? task.description}</s-text>
              </s-stack>
              {!task.done && <ActionLink action={task.action} />}
            </s-stack>
          </s-box>
        ))}
      </s-stack>
    </s-section>
  );
}

// Audits older than this are flagged: theme and app changes since then are
// not reflected.
const STALE_AUDIT_DAYS = 14;
const ageInDays = (date) => Math.floor((Date.now() - new Date(date).getTime()) / 86_400_000);

function LabScores({ latest, range }) {
  if (!latest) {
    return (
      <s-section heading="Lighthouse scores">
        <s-stack gap="base">
          <s-paragraph>
            No completed audit yet. Run an audit to see your Performance,
            Accessibility, Best Practices and SEO scores.
          </s-paragraph>
          <s-stack direction="inline">
            <s-button href="/app/audits">Run your first audit</s-button>
          </s-stack>
        </s-stack>
      </s-section>
    );
  }
  return (
    <s-section heading="Lighthouse scores">
      <s-stack gap="base">
        <s-stack gap="none">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <s-text type="strong">{auditPageText(latest)}</s-text>
            <s-badge tone="info">Lab result</s-badge>
          </s-stack>
          <s-text color="subdued">
            {DEVICE_LABELS[latest.device]} · {themeLabel(latest)} · {formatDateTime(latest.createdAt)} ·{" "}
            {describeAggregation(latest).isMedian
              ? `median of ${describeAggregation(latest).runCount} Lighthouse runs`
              : "one Lighthouse run"}
          </s-text>
          {ageInDays(latest.createdAt) >= STALE_AUDIT_DAYS && (
            <s-text tone="caution">
              This audit is {ageInDays(latest.createdAt)} days old, so changes since then are not reflected. Run a new audit for current numbers.
            </s-text>
          )}
          {range && (
            <s-text color="subdued">
              Performance across your last {range.count} audits of this page and device: {range.min}–
              {range.max} (median {range.median}).
            </s-text>
          )}
        </s-stack>
        <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
          {SCORE_CARDS.map(({ key, label }) => (
            <ScoreGauge key={key} label={label} score={latest[key]} />
          ))}
        </s-grid>
        <s-link href={`/app/audits/${latest.id}`}>View the full report</s-link>
      </s-stack>
    </s-section>
  );
}

function CruxSummary({ latest, crux }) {
  if (crux.status === "ERROR") {
    return <s-paragraph>Field data could not be loaded with your latest audit: {crux.message}</s-paragraph>;
  }
  if (crux.status !== "AVAILABLE" || !crux.data) {
    return (
      <s-paragraph>
        No field data available. Google has no Chrome UX Report data for this
        page or your store; it is published only with enough Chrome visits.
      </s-paragraph>
    );
  }
  const { scope, collectionPeriod, metrics } = crux.data;
  return (
    <s-stack gap="base">
      <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
        {FIELD_METRICS.filter((metric) => ["lcp", "inp", "cls"].includes(metric.key)).map((metric) => {
          const entry = metrics?.[metric.key];
          const badge = entry ? CATEGORY_BADGES[entry.category] : null;
          return (
            <s-box key={metric.key} border="base" borderRadius="base" padding="base">
              <s-stack gap="small-200">
                <s-text color="subdued">
                  {metric.short} · {metric.label}
                </s-text>
                <s-heading>{formatFieldValue(metric, entry?.p75)}</s-heading>
                {badge && (
                  <s-stack direction="inline">
                    <s-badge tone={badge.tone}>{badge.label}</s-badge>
                  </s-stack>
                )}
              </s-stack>
            </s-box>
          );
        })}
      </s-grid>
      <s-text color="subdued">
        {scope === "origin" ? "Your whole store (not enough data for the page)" : auditPageText(latest)}: 75th
        percentile of Chrome visits
        {collectionPeriod?.firstDate ? ` from ${collectionPeriod.firstDate} to ${collectionPeriod.lastDate}` : ""}.
        Source: Chrome UX Report, fetched with your latest audit.
      </s-text>
    </s-stack>
  );
}

function FieldVitals({ latest }) {
  const field = latest?.report?.field;
  const crux = latest?.report?.crux;
  let body;
  if (crux) {
    body = <CruxSummary latest={latest} crux={crux} />;
  } else if (!latest || field === undefined) {
    body = (
      <s-paragraph>
        No field data available yet. Core Web Vitals from real shoppers appear
        here when Google has enough Chrome visits to your store; they are
        fetched with each audit.
      </s-paragraph>
    );
  } else if (field === null) {
    body = (
      <s-paragraph>
        No field data available yet. Google had no real-shopper data for this
        page or your store at your last audit ({formatDate(latest.createdAt)}).
        It is published only for pages and sites with enough Chrome visits.
      </s-paragraph>
    );
  } else {
    body = (
      <s-stack gap="base">
        <s-grid gridTemplateColumns={CARD_COLUMNS} gap="base">
          {CORE_WEB_VITALS.map((vital) => {
            const entry = field[vital.key];
            const badge = entry ? describeFieldCategory(entry.category) : null;
            return (
              <s-box key={vital.key} border="base" borderRadius="base" padding="base">
                <s-stack gap="small-200">
                  <s-text color="subdued">
                    {vital.short} · {vital.label}
                  </s-text>
                  <s-heading>{entry ? vital.format(entry.value) : NOT_AVAILABLE}</s-heading>
                  {badge && (
                    <s-stack direction="inline">
                      <s-badge tone={badge.tone}>{badge.label}</s-badge>
                    </s-stack>
                  )}
                </s-stack>
              </s-box>
            );
          })}
        </s-grid>
        <s-text color="subdued">
          {field.scope === "origin" ? "Your whole store" : auditPageText(latest)}: 75th percentile of
          Chrome visits over the 28 days before {formatDate(latest.createdAt)}. Source: Chrome UX Report,
          returned with your latest audit.
        </s-text>
      </s-stack>
    );
  }
  return <s-section heading="Real shoppers — Core Web Vitals">{body}</s-section>;
}

function TopFixes({ latest, scan }) {
  const issues = latest ? buildIssues(latest.report).slice(0, MAX_TOP_FIXES) : [];
  return (
    <s-section heading="Top fixes">
      <s-stack gap="base">
        {!latest ? (
          <s-paragraph>Run an audit to find what slows your store down.</s-paragraph>
        ) : issues.length === 0 ? (
          <s-paragraph>
            Your latest audit found no failing Lighthouse checks for {auditPageText(latest)}.
          </s-paragraph>
        ) : (
          <>
            <s-text color="subdued">
              From your latest audit ({auditPageText(latest)}, {DEVICE_LABELS[latest.device].toLowerCase()},{" "}
              {formatDate(latest.createdAt)}), worst first. Savings are Lighthouse estimates. Evidence,
              step-by-step fixes and fix tracking are in the <s-link href="/app/fix-center">Fix Center</s-link>.
            </s-text>
            {issues.map((issue) => (
              <s-box key={issue.id} border="base" borderRadius="base" padding="base">
                <s-stack gap="small-200">
                  <s-stack direction="inline" gap="small-200" alignItems="center">
                    <s-text type="strong">{issue.title}</s-text>
                    <s-badge tone={issue.rating.tone}>{issue.rating.label}</s-badge>
                    {issue.metrics.length > 0 && <s-badge tone="neutral">{issue.metrics.join(", ")}</s-badge>}
                  </s-stack>
                  <s-text color="subdued">
                    {issue.area}
                    {issue.savings ? ` · Estimated: ${issue.savings}` : ""}
                  </s-text>
                  <s-text>{issue.action}</s-text>
                  <s-stack direction="inline" gap="base">
                    {issue.link && <s-link href={issue.link.href}>{issue.link.label}</s-link>}
                    <s-link href={`/app/audits/${latest.id}`}>View in report</s-link>
                  </s-stack>
                </s-stack>
              </s-box>
            ))}
          </>
        )}
        {scan && scan.recommendations > 0 && (
          <s-text color="subdued">
            Your latest resource scan ({formatDate(scan.createdAt)}) also has {scan.recommendations}{" "}
            recommendation{scan.recommendations === 1 ? "" : "s"}.{" "}
            <s-link href="/app/resources">Open Resources</s-link>
          </s-text>
        )}
      </s-stack>
    </s-section>
  );
}

function LatestAuditStatus({ audit }) {
  if (!audit || audit.status === "COMPLETED") return null;
  if (isActiveStatus(audit.status)) {
    return (
      <s-banner tone="info" heading="An audit is in progress">
        <s-stack gap="small-200">
          <s-text>{describeProgress(audit, null)}</s-text>
          <s-link href="/app/audits">Follow it on the Audits page</s-link>
        </s-stack>
      </s-banner>
    );
  }
  return (
    <s-banner tone="warning" heading="Your latest audit failed">
      <s-stack gap="small-200">
        <s-text>
          {auditPageText(audit)} ({DEVICE_LABELS[audit.device]}), {formatDateTime(audit.createdAt)}: {audit.errorMessage ?? "No reason was recorded."}
        </s-text>
        <s-link href="/app/audits">Run it again</s-link>
      </s-stack>
    </s-banner>
  );
}

function RecentHistory({ audits, comparison, previousFailed }) {
  if (audits.length === 0) return null;
  const change = (row, digits = 0) =>
    row.change === null ? NOT_AVAILABLE : `${row.change > 0 ? "+" : ""}${row.change.toFixed(digits)}`;
  return (
    <s-section heading="Recent audits">
      <s-stack gap="base">
        {comparison ? (
          <s-box border="base" borderRadius="base" padding="base">
            <s-stack gap="small-200">
              <s-text type="strong">Before and after (same page and device)</s-text>
              <s-text color="subdued">Latest audit compared with the one of {formatDateTime(comparison.beforeDate)}.</s-text>
              <s-stack direction="inline" gap="base">
                {comparison.scores.map((row) => (
                  <s-text key={row.key}>
                    Performance: {row.before ?? NOT_AVAILABLE} → {row.after ?? NOT_AVAILABLE} ({change(row)})
                  </s-text>
                ))}
                {comparison.metrics.map((row) => (
                  <s-text key={row.key}>
                    {row.label}: {change(row, row.key === "cls" ? 3 : 0)}
                    {row.key === "cls" ? "" : " ms"}
                  </s-text>
                ))}
              </s-stack>
              {comparison.notes.map((note) => (
                <s-text key={note} color="subdued">{note}</s-text>
              ))}
            </s-stack>
          </s-box>
        ) : (
          <s-text color="subdued">
            {previousFailed
              ? "The previous audit could not be loaded for comparison."
              : "No earlier audit of the same page and device to compare with yet."}
          </s-text>
        )}
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Page</s-table-header>
            <s-table-header>Device</s-table-header>
            <s-table-header>Status</s-table-header>
            <s-table-header format="numeric">Performance</s-table-header>
            <s-table-header>Date</s-table-header>
          </s-table-header-row>
          <s-table-body>
            {audits.slice(0, HISTORY_ROWS).map((audit) => (
              <s-table-row key={audit.id}>
                <s-table-cell>
                  <s-link href={`/app/audits/${audit.id}`}>{auditPageText(audit)}</s-link>
                </s-table-cell>
                <s-table-cell>{DEVICE_LABELS[audit.device]}</s-table-cell>
                <s-table-cell>
                  <s-badge tone={STATUS_BADGES[audit.status]?.tone}>{STATUS_BADGES[audit.status]?.label ?? audit.status}</s-badge>
                </s-table-cell>
                <s-table-cell>{audit.performanceScore ?? "—"}</s-table-cell>
                <s-table-cell>{formatDateTime(audit.createdAt)}</s-table-cell>
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
        <s-link href="/app/audits">All audits</s-link>
      </s-stack>
    </s-section>
  );
}

function FixCenterSummary({ fixes }) {
  return (
    <s-section heading="Fix Center">
      {fixes.failed ? (
        <s-paragraph>The Fix Center summary could not be loaded. Reload the page to try again.</s-paragraph>
      ) : (
        <s-stack gap="base">
          <s-text>
            {fixes.issueCount === null || fixes.issueCount === 0
              ? "No issues detected in your latest audit and scan."
              : `${fixes.issueCount} issue${fixes.issueCount === 1 ? "" : "s"} detected in your latest audit and scan.`}
          </s-text>
          {fixes.actions.length > 0 && (
            <s-unordered-list>
              {fixes.actions.map((action) => (
                <s-list-item key={action.id}>
                  {action.title}: <s-badge tone={FIX_BADGES[action.status]?.tone}>{FIX_BADGES[action.status]?.label ?? action.status}</s-badge>
                </s-list-item>
              ))}
            </s-unordered-list>
          )}
          <s-link href="/app/fix-center">Open the Fix Center</s-link>
        </s-stack>
      )}
    </s-section>
  );
}

function MonitoringSummary({ monitoring, schedules }) {
  const enabled = schedules.items.filter((item) => item.enabled);
  const next = enabled.map((item) => new Date(item.nextRunAt)).sort((a, b) => a - b)[0];
  let rumText;
  if (!monitoring.rumEnabled) rumText = "Real-user monitoring is off (Settings).";
  else if (monitoring.failed) rumText = "Real-user data could not be loaded.";
  else if (!monitoring.sampleCount) rumText = "Real-user monitoring is on; no measurements in the last 7 days yet.";
  else {
    const lcp = monitoring.metrics.find((row) => row.metric === "LCP");
    const metric = FIELD_METRICS.find((item) => item.rum === "LCP");
    let lcpText = "";
    if (lcp?.sufficient) lcpText = `; LCP p75 ${formatFieldValue(metric, lcp.p75)}`;
    else if (lcp?.count) lcpText = `; not enough LCP samples yet to rate (${lcp.count} of ${MIN_RUM_SAMPLES})`;
    rumText = `${monitoring.sampleCount} real-user measurements (mobile) in the last ${monitoring.window.days} days${lcpText}.`;
  }
  return (
    <s-section heading="Monitoring">
      <s-stack gap="small-200">
        <s-text>{rumText}</s-text>
        <s-text>
          {schedules.failed
            ? "Scheduled audits could not be loaded."
            : enabled.length === 0
              ? "No scheduled audits."
              : `${enabled.length} scheduled audit${enabled.length === 1 ? "" : "s"} (${describeSchedule(enabled[0])}${enabled.length > 1 ? ", …" : ""}). Next run ${formatDateTime(next)}.`}
        </s-text>
        <s-link href="/app/monitoring">Open Monitoring</s-link>
      </s-stack>
    </s-section>
  );
}

function LatestAlert({ alerts, regressionAlerts }) {
  return (
    <s-section heading="Latest alert">
      {regressionAlerts.items.length > 0 && (
        <s-stack gap="base">
          {regressionAlerts.items.map((alert) => (
            <s-stack key={alert.id} gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-badge tone="warning">Regression</s-badge>
                <s-text type="strong">{pageTypeLabel(alert.audit.pageType)} ({DEVICE_LABELS[alert.audit.device]})</s-text>
              </s-stack>
              <s-text>{alert.message}</s-text>
              <s-link href="/app/monitoring">View in Monitoring</s-link>
            </s-stack>
          ))}
        </s-stack>
      )}
      {regressionAlerts.failed && <s-text color="subdued">Regression alerts could not be loaded.</s-text>}
      {alerts.length > 0 ? (
        <s-stack gap="base">
          {alerts.map((alert) => (
            <s-stack key={alert.id} gap="small-200">
              <s-stack direction="inline" gap="small-200" alignItems="center">
                <s-badge tone={alert.tone}>{alert.tone === "critical" ? "Action needed" : "Check"}</s-badge>
                <s-text type="strong">{alert.title}</s-text>
              </s-stack>
              <s-text>{alert.message}</s-text>
              {alert.href && <s-link href={alert.href}>View details</s-link>}
            </s-stack>
          ))}
        </s-stack>
      ) : (
        regressionAlerts.items.length === 0 && (
          <s-paragraph color="subdued">
            No alerts. Alerts come from your audits, settings and scheduled
            audits (set them up in Monitoring).
          </s-paragraph>
        )
      )}
    </s-section>
  );
}

export default function DashboardPage() {
  const { shop, liveTheme, settings, audits, latest, scan, editorUrl, comparison, previousFailed, fixes, monitoring, schedules, regressionAlerts } =
    useLoaderData();
  const embedResult = useEmbedStatus();
  const embed = embedResult?.status ?? null;

  const banner = describeOptimizationBanner({ embed, settings, editorUrl });
  const setup = setupTasks({
    hasCompletedAudit: Boolean(latest),
    embed,
    settings,
    editorUrl,
  });
  // An alert the banner already shows is not repeated.
  const alerts = buildAlerts({ settings, embed, audits }).filter((alert) => alert.id !== banner.id);
  const range = scoreRange(audits, latest);

  return (
    <s-page heading={SECTIONS.dashboard.title}>
      <s-button slot="primary-action" variant="primary" href="/app/audits">
        Run audit
      </s-button>

      <s-box paddingBlockEnd="base">
        <s-text color="subdued">
          {shop.domain}
          {liveTheme ? ` · Live theme: ${liveTheme}` : ""}
          {latest
            ? ` · Last audit: ${formatDateTime(latest.createdAt)} (${DEVICE_LABELS[latest.device]})`
            : " · No audit yet"}
        </s-text>
      </s-box>

      <StatusBanner banner={banner} />
      <LatestAuditStatus audit={audits[0] ?? null} />

      {setup.doneCount < setup.total && <SetupProgress setup={setup} />}

      <LabScores latest={latest} range={range} />
      <FieldVitals latest={latest} />
      <RecentHistory audits={audits} comparison={comparison} previousFailed={previousFailed} />
      <TopFixes latest={latest} scan={scan} />
      <FixCenterSummary fixes={fixes} />
      <MonitoringSummary monitoring={monitoring} schedules={schedules} />
      <LatestAlert alerts={alerts} regressionAlerts={regressionAlerts} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
