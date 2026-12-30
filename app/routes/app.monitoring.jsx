/**
 * @file Monitoring (/app/monitoring): regression alerts and scheduled
 * audits (T-30), and real-user Core Web Vitals (T-29).
 *
 * - Alerts: in-app only, from scheduled audits that measured clearly worse
 *   than the median of the previous comparable audits.
 * - Scheduled audits: daily or weekly, in the store's time zone, run by the
 *   background worker. The page is resolved when the schedule is saved,
 *   with the Audits page's rules (own store only), on the live theme.
 * - Real visitors (RUM): p75 of the samples Konvert's storefront script
 *   collected in the last 7 days, and the stored daily p75s. Separate from
 *   the Chrome UX Report field data shown on audit reports, which comes
 *   from Google and covers all Chrome visitors over 28 days.
 *
 * Everything is scoped to the session's shop.
 */
import { useEffect, useRef, useState } from "react";
import { data, useFetcher, useLoaderData, useSearchParams } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  createSchedule,
  deleteSchedule,
  dismissAlert,
  listAlerts,
  listSchedules,
  updateSchedule,
  validateScheduleInput,
} from "../services/schedules.server";
import { getRumSummary } from "../services/rum.server";
import { getShopSettings } from "../services/shop-settings.server";
import { loadStoreContext, lookupStorefrontPath, resolveAuditTarget } from "../services/audit-target.server";
import { describeSchedule, WEEKDAYS } from "../schedules/schedule-time";
import { CATEGORY_BADGES, FIELD_METRICS, formatFieldValue } from "../audits/field";
import { DEVICE_LABELS, formatDateTime } from "../audits/format";
import { pageTypeLabel } from "../audits/targets";
import { MIN_RUM_SAMPLES } from "../rum/payload";
import { SECTIONS } from "../navigation/sections";

const TIMEZONE_QUERY = `#graphql
  query MonitoringTimezone {
    shop {
      ianaTimezone
    }
  }`;

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const device = new URL(request.url).searchParams.get("device") === "desktop" ? "desktop" : "mobile";
  const [alerts, schedules, rum, settings, store] = await Promise.all([
    listAlerts(db, session.shop),
    listSchedules(db, session.shop),
    getRumSummary(db, session.shop, { device }),
    getShopSettings(db, session.shop),
    loadStoreContext(admin, session),
  ]);
  return {
    device,
    alerts,
    schedules,
    rum,
    rumEnabled: settings.rumEnabled,
    optimizationEnabled: settings.optimizationEnabled,
    rumSampleRate: settings.rumSampleRate,
    storeUrl: store.storeUrl,
    products: store.products,
    collections: store.collections,
  };
};

async function shopTimezone(admin) {
  try {
    const response = await admin.graphql(TIMEZONE_QUERY);
    const body = await response.json();
    return body?.data?.shop?.ianaTimezone ?? null;
  } catch {
    return null;
  }
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const id = String(form.get("id") ?? "");

  if (intent === "create-schedule") {
    const checked = validateScheduleInput(Object.fromEntries(form));
    if (checked.errors) return data({ error: Object.values(checked.errors)[0] }, { status: 400 });
    const store = await loadStoreContext(admin, session);
    const target = await resolveAuditTarget({
      input: { pageType: form.get("pageType"), theme: "live", url: form.get("url"), handle: form.get("handle") },
      context: store,
      shopDomain: session.shop,
      lookupPath: (kind, handle) => lookupStorefrontPath(admin, kind, handle),
    });
    if (target.error) return data({ error: target.error }, { status: 400 });
    const timezone = await shopTimezone(admin);
    return createSchedule(db, session.shop, { ...checked.value, url: target.url, pageType: target.pageType, timezone });
  }
  if (intent === "toggle-schedule") {
    const ok = await updateSchedule(db, session.shop, id, { enabled: form.get("enabled") === "true" });
    return ok ? { ok: true } : data({ error: "That schedule was not found." }, { status: 404 });
  }
  if (intent === "delete-schedule") {
    const ok = await deleteSchedule(db, session.shop, id);
    return ok ? { ok: true } : data({ error: "That schedule was not found." }, { status: 404 });
  }
  if (intent === "dismiss-alert") {
    const ok = await dismissAlert(db, session.shop, id);
    return ok ? { ok: true } : data({ error: "That alert was not found." }, { status: 404 });
  }
  return data({ error: "Unknown request." }, { status: 400 });
};

const OUTCOMES = {
  STARTED: { tone: "success", label: "Started" },
  SKIPPED: { tone: "warning", label: "Skipped" },
  FAILED: { tone: "critical", label: "Failed" },
};

function Alerts({ alerts }) {
  const fetcher = useFetcher();
  if (alerts.length === 0) {
    return (
      <s-section heading="Alerts">
        <s-paragraph color="subdued">
          No open alerts. Alerts appear when a scheduled audit measures clearly
          worse than the median of the previous audits of the same page and
          device (at least two are needed). A regression is reported once; it
          is closed automatically when a later scheduled audit no longer
          shows it.
        </s-paragraph>
      </s-section>
    );
  }
  return (
    <s-section heading={`Alerts (${alerts.length})`}>
      <s-stack gap="base">
        {alerts.map((alert) => (
          <s-banner key={alert.id} tone="warning" heading={`Slower: ${pageTypeLabel(alert.audit.pageType)} (${DEVICE_LABELS[alert.audit.device]})`}>
            <s-stack gap="small-200">
              <s-text>{alert.message}</s-text>
              {alert.latestAuditId && (
                <s-text color="subdued">
                  Still present in a later scheduled audit (<s-link href={`/app/audits/${alert.latestAuditId}`}>open it</s-link>).
                </s-text>
              )}
              <s-stack direction="inline" gap="base">
                <s-link href={`/app/audits/${alert.audit.id}`}>Open the audit of {formatDateTime(alert.audit.createdAt)}</s-link>
                <s-button variant="tertiary" onClick={() => fetcher.submit({ intent: "dismiss-alert", id: alert.id }, { method: "post" })}>
                  Dismiss
                </s-button>
              </s-stack>
            </s-stack>
          </s-banner>
        ))}
      </s-stack>
    </s-section>
  );
}

function ScheduleForm({ storeUrl, products, collections }) {
  const fetcher = useFetcher();
  const refs = { frequency: useRef(null), weekday: useRef(null), hour: useRef(null), device: useRef(null), pageType: useRef(null), handle: useRef(null), url: useRef(null) };
  const [pageType, setPageType] = useState("home");
  const [frequency, setFrequency] = useState("DAILY");
  const busy = fetcher.state !== "idle";
  const result = busy ? null : fetcher.data;
  const choices = pageType === "product" ? products : pageType === "collection" ? collections : null;

  // React 18 does not pass custom elements' change events to onChange.
  useEffect(() => {
    const pairs = [
      [refs.frequency.current, (element) => setFrequency(element.value || "DAILY")],
      [refs.pageType.current, (element) => setPageType(element.value || "home")],
    ];
    const cleanups = pairs
      .filter(([element]) => element)
      .map(([element, update]) => {
        const listener = () => update(element);
        element.addEventListener("change", listener);
        element.addEventListener("input", listener);
        return () => {
          element.removeEventListener("change", listener);
          element.removeEventListener("input", listener);
        };
      });
    return () => cleanups.forEach((cleanup) => cleanup());
    // The refs are stable; listeners are attached once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const save = () =>
    fetcher.submit(
      {
        intent: "create-schedule",
        frequency: refs.frequency.current?.value || "DAILY",
        weekday: refs.weekday.current?.value || "1",
        hour: refs.hour.current?.value || "3",
        device: refs.device.current?.value || "mobile",
        pageType: refs.pageType.current?.value || "home",
        handle: refs.handle.current?.value || "",
        url: refs.url.current?.value || "",
      },
      { method: "post" },
    );

  return (
    <s-stack gap="base">
      {result?.error && <s-banner tone="critical">{result.error}</s-banner>}
      {result?.schedule && <s-banner tone="success">Schedule saved.</s-banner>}
      <s-grid gridTemplateColumns="repeat(auto-fit, minmax(180px, 1fr))" gap="base">
        <s-select ref={refs.frequency} label="Frequency" value="DAILY">
          <s-option value="DAILY">Daily</s-option>
          <s-option value="WEEKLY">Weekly</s-option>
        </s-select>
        {frequency === "WEEKLY" && (
          <s-select ref={refs.weekday} label="Day" value="1">
            {WEEKDAYS.map((day, index) => (
              <s-option key={day} value={String(index)}>{day}</s-option>
            ))}
          </s-select>
        )}
        <s-select ref={refs.hour} label="Time (store time zone)" value="3">
          {Array.from({ length: 24 }, (_, hour) => (
            <s-option key={hour} value={String(hour)}>{`${String(hour).padStart(2, "0")}:00`}</s-option>
          ))}
        </s-select>
        <s-select ref={refs.device} label="Device" value="mobile">
          <s-option value="mobile">Mobile</s-option>
          <s-option value="desktop">Desktop</s-option>
        </s-select>
        <s-select ref={refs.pageType} label="Page" value="home">
          <s-option value="home">Homepage</s-option>
          <s-option value="collection">Collection page</s-option>
          <s-option value="product">Product page</s-option>
          <s-option value="cart">Cart page</s-option>
          <s-option value="custom">Custom URL</s-option>
        </s-select>
      </s-grid>
      {(pageType === "product" || pageType === "collection") && (
        <s-select key={pageType} ref={refs.handle} label={pageType === "product" ? "Product" : "Collection"} value="">
          <s-option value="">{pageType === "product" ? "First product linked from the home page" : "All products (/collections/all)"}</s-option>
          {(choices ?? []).map((item) => (
            <s-option key={item.handle} value={item.handle}>{item.title}</s-option>
          ))}
        </s-select>
      )}
      {pageType === "custom" && <s-url-field ref={refs.url} label="Page address" details={`A page on your store, such as ${storeUrl}/pages/about.`}></s-url-field>}
      <s-stack direction="inline" gap="base">
        <s-button variant="primary" onClick={save} {...(busy ? { disabled: true } : {})}>
          Add schedule
        </s-button>
      </s-stack>
    </s-stack>
  );
}

function Schedules({ schedules, storeUrl, products, collections }) {
  const fetcher = useFetcher();
  return (
    <s-section heading="Scheduled audits">
      <s-stack gap="base">
        <s-paragraph color="subdued">
          Each scheduled audit runs on the live theme with three PageSpeed runs,
          like an audit you start yourself, and counts toward the hourly limits.
          If another audit is running at that moment, the run is skipped.
          Requires the background worker.
        </s-paragraph>
        {schedules.length > 0 && (
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Page</s-table-header>
              <s-table-header>When</s-table-header>
              <s-table-header>Next run</s-table-header>
              <s-table-header>Last run</s-table-header>
              <s-table-header>Actions</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {schedules.map((schedule) => (
                <s-table-row key={schedule.id}>
                  <s-table-cell>
                    {pageTypeLabel(schedule.pageType)} · {DEVICE_LABELS[schedule.device]}
                  </s-table-cell>
                  <s-table-cell>{describeSchedule(schedule)}</s-table-cell>
                  <s-table-cell>{schedule.enabled ? formatDateTime(schedule.nextRunAt) : "Paused"}</s-table-cell>
                  <s-table-cell>
                    {schedule.lastOutcome ? (
                      <s-stack gap="none">
                        <s-badge tone={OUTCOMES[schedule.lastOutcome]?.tone}>{OUTCOMES[schedule.lastOutcome]?.label}</s-badge>
                        {schedule.lastMessage && <s-text color="subdued">{schedule.lastMessage}</s-text>}
                        {schedule.lastAuditId && <s-link href={`/app/audits/${schedule.lastAuditId}`}>Open audit</s-link>}
                      </s-stack>
                    ) : (
                      "Not run yet"
                    )}
                  </s-table-cell>
                  <s-table-cell>
                    <s-stack direction="inline" gap="small-200">
                      <s-button variant="tertiary" onClick={() => fetcher.submit({ intent: "toggle-schedule", id: schedule.id, enabled: String(!schedule.enabled) }, { method: "post" })}>
                        {schedule.enabled ? "Pause" : "Resume"}
                      </s-button>
                      <s-button variant="tertiary" tone="critical" onClick={() => fetcher.submit({ intent: "delete-schedule", id: schedule.id }, { method: "post" })}>
                        Delete
                      </s-button>
                    </s-stack>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        )}
        <ScheduleForm storeUrl={storeUrl} products={products} collections={collections} />
      </s-stack>
    </s-section>
  );
}

function RealUsers({ rum, device, rumEnabled, optimizationEnabled, rumSampleRate }) {
  const [, setSearchParams] = useSearchParams();
  const byMetric = new Map();
  for (const row of rum.trend) {
    if (!byMetric.has(row.metric)) byMetric.set(row.metric, []);
    byMetric.get(row.metric).push(row);
  }

  let state = null;
  if (!rumEnabled) state = "Real-user monitoring is off. Turn it on in Settings to measure your visitors' Core Web Vitals.";
  else if (!optimizationEnabled) state = "Real-user monitoring is on, but storefront optimizations are off, so the storefront script does not run. Turn optimizations on in Settings.";
  else if (rum.sampleCount === 0) state = `No measurements yet for ${device} visitors in the last ${rum.window.days} days. Data appears after visitors browse your store (${rumSampleRate}% of page views are measured) and needs the app embed to be on.`;

  return (
    <s-section heading="Real visitors (Konvert measurements)">
      <s-stack gap="base">
        <s-paragraph color="subdued">
          Measured in your visitors&apos; browsers by Konvert&apos;s storefront
          script for a sample of page views. This is not Google&apos;s Chrome UX
          Report (shown on audit reports), which covers all Chrome visitors over
          28 days: the two can differ in sample, browsers and period. Values are
          the 75th percentile (nearest rank) of the stored samples. A value
          is rated only when it has at least {MIN_RUM_SAMPLES} samples; each
          page view sends each metric at most once.
        </s-paragraph>
        <s-stack direction="inline" gap="small-200">
          <s-button variant={device === "mobile" ? "primary" : "secondary"} onClick={() => setSearchParams({ device: "mobile" })}>Mobile</s-button>
          <s-button variant={device === "desktop" ? "primary" : "secondary"} onClick={() => setSearchParams({ device: "desktop" })}>Desktop</s-button>
        </s-stack>
        {state ? (
          <s-paragraph>{state}</s-paragraph>
        ) : (
          <>
            <s-text color="subdued">
              {rum.sampleCount} measurements from {formatDateTime(rum.window.from)} to {formatDateTime(rum.window.to)} (last {rum.window.days} days, all page types).
            </s-text>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Metric</s-table-header>
                <s-table-header format="numeric">75th percentile</s-table-header>
                <s-table-header>Rating</s-table-header>
                <s-table-header format="numeric">Samples</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rum.metrics.map((row) => {
                  const metric = FIELD_METRICS.find((item) => item.rum === row.metric);
                  const badge = row.rating ? CATEGORY_BADGES[row.rating] : null;
                  let rating = "—";
                  if (badge) rating = <s-badge tone={badge.tone}>{badge.label}</s-badge>;
                  else if (row.count > 0 && !row.sufficient) rating = `Not enough data (${row.count} of ${MIN_RUM_SAMPLES} samples)`;
                  return (
                    <s-table-row key={row.metric}>
                      <s-table-cell>{metric.short} · {metric.label}</s-table-cell>
                      <s-table-cell>{row.count > 0 ? formatFieldValue(metric, row.p75) : "No data"}</s-table-cell>
                      <s-table-cell>{rating}</s-table-cell>
                      <s-table-cell>{row.count}</s-table-cell>
                    </s-table-row>
                  );
                })}
              </s-table-body>
            </s-table>
          </>
        )}
        {byMetric.size > 0 && (
          <s-stack gap="small-200">
            <s-heading>Daily 75th percentile (last 28 days)</s-heading>
            <s-text color="subdued">One row per day and page type; daily values are computed hourly by the worker (UTC days).</s-text>
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">Day</s-table-header>
                <s-table-header>Page type</s-table-header>
                <s-table-header>Metric</s-table-header>
                <s-table-header format="numeric">p75</s-table-header>
                <s-table-header format="numeric">Samples</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rum.trend.slice(-60).map((row) => {
                  const metric = FIELD_METRICS.find((item) => item.rum === row.metric);
                  return (
                    <s-table-row key={`${row.day}-${row.pageType}-${row.metric}`}>
                      <s-table-cell>{String(row.day).slice(0, 10)}</s-table-cell>
                      <s-table-cell>{row.pageType}</s-table-cell>
                      <s-table-cell>{metric?.short ?? row.metric}</s-table-cell>
                      <s-table-cell>{formatFieldValue(metric, row.p75)}</s-table-cell>
                      <s-table-cell>{row.count < MIN_RUM_SAMPLES ? `${row.count} (too few to rely on)` : row.count}</s-table-cell>
                    </s-table-row>
                  );
                })}
              </s-table-body>
            </s-table>
          </s-stack>
        )}
      </s-stack>
    </s-section>
  );
}

export default function MonitoringPage() {
  const { device, alerts, schedules, rum, rumEnabled, optimizationEnabled, rumSampleRate, storeUrl, products, collections } = useLoaderData();
  return (
    <s-page heading={SECTIONS.monitoring.title}>
      <Alerts alerts={alerts} />
      <Schedules schedules={schedules} storeUrl={storeUrl} products={products} collections={collections} />
      <RealUsers rum={rum} device={device} rumEnabled={rumEnabled} optimizationEnabled={optimizationEnabled} rumSampleRate={rumSampleRate} />
    </s-page>
  );
}

export const headers = (headersArgs) => boundary.headers(headersArgs);
