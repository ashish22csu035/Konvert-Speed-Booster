/**
 * @file The Fix Center (/app/fix-center): rules v1 (T-31) and execution.
 *
 * Lists issues found in the shop's latest completed audit and latest
 * resource scan (app/fixes/rules.js), each with its evidence, cause, fix
 * steps, impact, risk and how to verify the fix, plus what can be done
 * about it (app/fixes/fix-types.js):
 * - Automatic (type A, Konvert setting): proposal → approve → apply (save +
 *   publish) → roll back if needed. The only changes Konvert makes.
 * - Guided theme code (type B): Konvert reads an UNPUBLISHED theme's files
 *   and shows the one line to change (current and suggested). The merchant
 *   edits the theme and marks the change as made. Konvert never writes
 *   theme files and does not request write_themes.
 * - Manual (type C): the merchant follows the steps and marks it made.
 * Nothing counts as fixed until a later audit (or scan) of the same page
 * checks for the issue and no longer finds it (VERIFIED); a failed
 * verification can be retried.
 *
 * All data is scoped to the session's shop; the issue an action is for is
 * rebuilt from the shop's own saved data on every request.
 */
import { useRef } from "react";
import { data, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  findLatestCompletedAudit,
  findPreviousComparableAudit,
} from "../services/audit-store.server";
import { listScanFindings } from "../services/resource-inventory.server";
import { buildFixList, findResolved } from "../fixes/rules";
import { AWAITING_MERCHANT, AWAITING_VERIFICATION, FINISHED_STATUSES, FIX_TYPES, fixTypeFor, STATUS_BADGES, TYPE_LABELS } from "../fixes/fix-types";
import {
  applyFixAction,
  approveFixAction,
  createFixAction,
  listFixActions,
  markFixAttempted,
  rejectFixAction,
  rollbackFixAction,
  verifyScanFixActions,
} from "../fixes/fix-actions.server";
import { proposeLcpEagerFix } from "../fixes/theme-fix.server";
import { getShopSettings, saveShopSettings } from "../services/shop-settings.server";
import { syncStorefrontConfig } from "../services/storefront-config.server";
import { loadStoreContext } from "../services/audit-target.server";
import { DEVICE_LABELS, formatDateTime } from "../audits/format";
import { pageTypeLabel } from "../audits/targets";
import { SECTIONS } from "../navigation/sections";

async function currentIssues(shopDomain) {
  const [audit, findings] = await Promise.all([
    // Issues from an unconfirmed preview link audit could be the password page's.
    findLatestCompletedAudit(db, shopDomain, { reliableOnly: true }),
    listScanFindings(db, shopDomain),
  ]);
  return { audit, findings, issues: buildFixList({ audit, scan: findings.scan, scanResources: findings.resources }) };
}

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const { audit, findings, issues } = await currentIssues(session.shop);
  await verifyScanFixActions(db, session.shop, findings.scan, findings.resources);
  const [previous, actions, store] = await Promise.all([
    audit ? findPreviousComparableAudit(db, session.shop, audit) : null,
    listFixActions(db, session.shop),
    loadStoreContext(admin, session),
  ]);

  return {
    actions,
    drafts: (store.themes ?? []).filter((theme) => theme.role === "UNPUBLISHED").map(({ id, name }) => ({ id, name })),
    themesStatus: store.themesStatus,
    // Only what the page shows about the audits; not the report JSON.
    audit: audit && {
      id: audit.id,
      createdAt: audit.createdAt,
      device: audit.device,
      requestedUrl: audit.requestedUrl,
      pageType: audit.pageType,
    },
    previous: previous && { id: previous.id, createdAt: previous.createdAt },
    scan: findings.scan,
    issues,
    resolved: findResolved(audit, previous),
  };
};

// Settings changes for type A fixes: saved, then published; reverted if
// publishing fails, so the saved and published settings stay the same.
function settingSaver(admin, shopDomain) {
  return async ({ setting, value }) => {
    const current = await getShopSettings(db, shopDomain);
    const previous = current[setting] === true;
    const base = { optimizationEnabled: current.optimizationEnabled, excludedScripts: current.excludedScripts };
    const { settings } = await saveShopSettings(db, shopDomain, { ...base, [setting]: value });
    const synced = await syncStorefrontConfig({ admin, db, settings });
    if (synced.ok) return { ok: true };
    const { settings: reverted } = await saveShopSettings(db, shopDomain, { ...base, [setting]: previous });
    await syncStorefrontConfig({ admin, db, settings: reverted });
    return { error: synced.error ?? "The setting could not be published to your storefront." };
  };
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = String(form.get("intent") ?? "");
  const id = String(form.get("id") ?? "");
  const shop = session.shop;
  const saveSetting = settingSaver(admin, shop);

  switch (intent) {
    case "create": {
      const { audit, issues } = await currentIssues(shop);
      const issue = issues.find((item) => item.id === form.get("issueKey"));
      if (!issue) return data({ error: "That issue is no longer detected. Reload the page." }, { status: 400 });
      const settings = await getShopSettings(db, shop);
      let themeId = null;
      if (fixTypeFor(issue.id).type === FIX_TYPES.THEME_CODE) {
        const store = await loadStoreContext(admin, session);
        const chosen = (store.themes ?? []).find((theme) => theme.id === form.get("themeId") && theme.role === "UNPUBLISHED");
        if (!chosen) return data({ error: "Choose one of your unpublished themes." }, { status: 400 });
        themeId = chosen.id;
      }
      return createFixAction(db, shop, { issue, audit, settings, themeId }, {
        propose: ({ themeId: theme, snippet }) => proposeLcpEagerFix({ admin, themeId: theme, snippet }),
      });
    }
    case "approve":
      return (await approveFixAction(db, shop, id)) ? { ok: true } : { error: "Only a proposal awaiting approval can be approved." };
    case "reject":
      return (await rejectFixAction(db, shop, id)) ? { ok: true } : { error: "This action can no longer be rejected." };
    case "attempted":
      return (await markFixAttempted(db, shop, id)) ? { ok: true } : { error: "This action cannot be marked as attempted now." };
    // Konvert settings only (applyFixAction refuses any other type).
    case "apply":
      return applyFixAction(db, shop, id, { saveSetting });
    case "rollback":
      return rollbackFixAction(db, shop, id, { saveSetting });
    default:
      return data({ error: "Unknown request." }, { status: 400 });
  }
};

const CODE_STYLE = { margin: 0, whiteSpace: "pre-wrap", wordBreak: "break-all" };

// The located line, for the merchant to change by hand.
function ThemeRecommendation({ proposal, themeName }) {
  const context = proposal.context;
  return (
    <s-box border="base" borderRadius="base" padding="base">
      <s-stack gap="small-200">
        <s-text type="strong">
          Change line {proposal.line} of {proposal.filename}
          {themeName ? ` in the theme "${themeName}"` : ""}
        </s-text>
        <s-ordered-list>
          <s-list-item>In Shopify admin, go to Online Store &gt; Themes, open the … menu of that unpublished theme and choose Edit code.</s-list-item>
          <s-list-item>Open {proposal.filename} and go to line {proposal.line} (the surrounding code is shown below).</s-list-item>
          <s-list-item>Replace the current line with the suggested line, save, and preview the theme to check the page still looks right.</s-list-item>
          <s-list-item>Come back here and click &quot;I made this change&quot;, then run an audit of the same page on that theme.</s-list-item>
        </s-ordered-list>
        <s-text color="subdued">Current line (in your theme now)</s-text>
        <pre style={{ ...CODE_STYLE, background: "#fff1f0", padding: "4px" }}>- {proposal.before}</pre>
        <s-text color="subdued">Suggested line</s-text>
        <pre style={{ ...CODE_STYLE, background: "#effaf2", padding: "4px" }}>+ {proposal.after}</pre>
        {context?.lines?.length > 0 && (
          <>
            <s-text color="subdued">Surrounding code (unchanged)</s-text>
            <pre style={CODE_STYLE}>
              {context.lines.map((text, index) => `${String(context.startLine + index).padStart(4)}  ${text}`).join("\n")}
            </pre>
          </>
        )}
        <s-text color="subdued">
          Konvert only read this file; it does not change theme code. To undo
          the change, use the file&apos;s version history in the code editor.
        </s-text>
      </s-stack>
    </s-box>
  );
}

function FixPanel({ issue, action, drafts, themesStatus }) {
  const fetcher = useFetcher();
  const themeRef = useRef(null);
  const busy = fetcher.state !== "idle";
  const error = busy ? null : fetcher.data?.error;
  const { type } = fixTypeFor(issue.id);
  const submit = (intent, extra = {}) => fetcher.submit({ intent, ...extra }, { method: "post" });
  const button = (intent, label, extra, variant = "secondary") => (
    <s-button variant={variant} onClick={() => submit(intent, extra)} {...(busy ? { disabled: true } : {})}>
      {label}
    </s-button>
  );
  const canStart = !action || FINISHED_STATUSES.filter((status) => status !== "FAILED" || action.fixType === "RUNTIME").includes(action.status);
  const badge = action ? STATUS_BADGES[action.status] : null;

  return (
    <s-box border="base" borderRadius="base" padding="base" background="subdued">
      <s-stack gap="small-300">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text type="strong">Fix it</s-text>
          <s-badge>{TYPE_LABELS[type]}</s-badge>
          {badge && <s-badge tone={badge.tone}>{badge.label}</s-badge>}
        </s-stack>
        {error && <s-banner tone="critical">{error}</s-banner>}
        {action?.error && !error && <s-text tone="critical">{action.error}</s-text>}

        {action?.fixType === "RUNTIME" && action.proposal && (
          <s-text>
            {action.proposal.label}: {action.proposal.from ? "On" : "Off"} → {action.proposal.to ? "On" : "Off"}. {action.proposal.note}
          </s-text>
        )}
        {action?.fixType === "THEME_CODE" && action.proposal?.filename && (
          <ThemeRecommendation proposal={action.proposal} themeName={drafts.find((theme) => theme.id === action.themeId)?.name} />
        )}
        {action?.status === "VERIFICATION_PENDING" && (
          <s-text color="subdued">
            Waiting for verification: run a new audit (or scan) of the same page and device
            {action.fixType === "THEME_CODE" ? " on the same unpublished theme" : ""}. Konvert then checks whether the issue is gone.
          </s-text>
        )}
        {action?.status === "FAILED" && action.fixType !== "RUNTIME" && (
          <s-text color="subdued">If you changed something since, click &quot;I tried again&quot; and run a new audit.</s-text>
        )}
        {action?.status === "APPLIED" && (
          <s-text color="subdued">Applied by Konvert {formatDateTime(action.appliedAt)}. Not verified yet: run a new audit (or scan) of the same page and device.</s-text>
        )}
        {action?.status === "VERIFIED" && (
          <s-text>Verified {formatDateTime(action.verifiedAt)}: a later check no longer detects this issue.</s-text>
        )}

        <s-stack direction="inline" gap="base">
          {canStart && type === "THEME_CODE" && (
            drafts.length > 0 ? (
              <>
                <s-select ref={themeRef} label="Unpublished theme" value={drafts[0].id}>
                  {drafts.map((theme) => (
                    <s-option key={theme.id} value={theme.id}>{theme.name}</s-option>
                  ))}
                </s-select>
                <s-button variant="primary" onClick={() => submit("create", { issueKey: issue.id, themeId: themeRef.current?.value || drafts[0].id })} {...(busy ? { disabled: true } : {})}>
                  Find the line to change
                </s-button>
              </>
            ) : (
              <s-text color="subdued">
                {themesStatus === "ok"
                  ? "Duplicate your live theme (Online Store > Themes) to get an unpublished copy; theme changes are only recommended there."
                  : "Your themes could not be read, so the line to change cannot be located. Follow the steps above instead."}
              </s-text>
            )
          )}
          {canStart && type === "RUNTIME" && button("create", "Propose this setting change", { issueKey: issue.id }, "primary")}
          {canStart && type === "MANUAL" && button("create", "Start this fix", { issueKey: issue.id }, "primary")}
          {action?.status === "AWAITING_APPROVAL" && button("approve", "Approve", { id: action.id }, "primary")}
          {action?.status === "APPROVED" && action.fixType === "RUNTIME" && button("apply", "Apply setting", { id: action.id }, "primary")}
          {AWAITING_MERCHANT.includes(action?.status) && action.fixType !== "RUNTIME" &&
            button("attempted", "I made this change", { id: action.id }, "primary")}
          {action?.status === "FAILED" && action.fixType !== "RUNTIME" && button("attempted", "I tried again", { id: action.id })}
          {AWAITING_MERCHANT.includes(action?.status) && button("reject", action.fixType === "RUNTIME" ? "Reject" : "Dismiss", { id: action.id })}
          {action?.fixType === "RUNTIME" && action.appliedAt && ["APPLIED", "VERIFIED", "FAILED"].includes(action.status) &&
            button("rollback", "Roll back setting", { id: action.id })}
        </s-stack>
      </s-stack>
    </s-box>
  );
}

const SEVERITY = {
  high: { tone: "critical", label: "High" },
  medium: { tone: "warning", label: "Medium" },
  low: { tone: "neutral", label: "Low" },
};

function sourceText(issue, audit, scan) {
  if (issue.source === "audit" && audit) {
    const page = audit.pageType ? pageTypeLabel(audit.pageType) : audit.requestedUrl;
    return `From the audit of ${page} (${DEVICE_LABELS[audit.device]}), ${formatDateTime(audit.createdAt)}`;
  }
  if (issue.source === "scan" && scan) return `From the resource scan of ${formatDateTime(scan.createdAt)}`;
  return "";
}

function IssueCard({ issue, audit, scan, action, drafts, themesStatus }) {
  const severity = SEVERITY[issue.severity];
  return (
    <s-section heading={issue.title}>
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-badge tone={severity.tone}>{severity.label} priority</s-badge>
          <s-badge>{issue.area}</s-badge>
          <s-text color="subdued">{sourceText(issue, audit, scan)}</s-text>
        </s-stack>

        <s-stack gap="small-200">
          <s-text type="strong">Evidence</s-text>
          {issue.evidence.length === 0 ? (
            <s-text color="subdued">No further detail was reported.</s-text>
          ) : (
            <s-unordered-list>
              {issue.evidence.map((item, index) => (
                <s-list-item key={`${index}-${item.label}`}>
                  <s-text>{item.label}</s-text>
                  {item.value && <s-text color="subdued"> — {item.value}</s-text>}
                </s-list-item>
              ))}
            </s-unordered-list>
          )}
        </s-stack>

        <s-stack gap="small-200">
          <s-text type="strong">Why it happens</s-text>
          <s-paragraph>{issue.cause}</s-paragraph>
        </s-stack>

        <s-stack gap="small-200">
          <s-text type="strong">How to fix it</s-text>
          <s-ordered-list>
            {issue.fix.map((step) => (
              <s-list-item key={step}>{step}</s-list-item>
            ))}
          </s-ordered-list>
          {issue.link && <s-link href={issue.link.href}>{issue.link.label}</s-link>}
        </s-stack>

        <s-grid gridTemplateColumns="repeat(auto-fit, minmax(240px, 1fr))" gap="base">
          <s-stack gap="small-200">
            <s-text type="strong">Expected impact</s-text>
            <s-text>{issue.impact}</s-text>
          </s-stack>
          <s-stack gap="small-200">
            <s-text type="strong">Risk</s-text>
            <s-text>{issue.risk.text}</s-text>
          </s-stack>
        </s-grid>

        <s-stack gap="small-200">
          <s-text type="strong">How to check the fix worked</s-text>
          <s-ordered-list>
            {issue.verification.map((step) => (
              <s-list-item key={step}>{step}</s-list-item>
            ))}
          </s-ordered-list>
        </s-stack>

        <FixPanel issue={issue} action={action} drafts={drafts} themesStatus={themesStatus} />
      </s-stack>
    </s-section>
  );
}

export default function FixCenterPage() {
  const { audit, previous, scan, issues, resolved, actions, drafts, themesStatus } = useLoaderData();
  // The newest action per issue.
  const latestAction = new Map();
  for (const item of actions) if (!latestAction.has(item.issueKey)) latestAction.set(item.issueKey, item);
  const open = [...latestAction.values()];
  const awaitingYou = open.filter((item) => AWAITING_MERCHANT.includes(item.status) || (item.status === "FAILED" && item.fixType !== "RUNTIME"));
  const awaitingCheck = open.filter((item) => AWAITING_VERIFICATION.includes(item.status));
  const groups = [
    { type: FIX_TYPES.RUNTIME, heading: "Automatic fixes (Konvert settings)" },
    { type: FIX_TYPES.THEME_CODE, heading: "Guided theme code changes (you make them)" },
    { type: FIX_TYPES.MANUAL, heading: "Manual fixes" },
  ].map((group) => ({ ...group, issues: issues.filter((issue) => fixTypeFor(issue.id).type === group.type) }));

  return (
    <s-page heading={SECTIONS.fixCenter.title}>
      <s-section>
        <s-paragraph>
          Issues found in your latest audit and resource scan, with the
          evidence behind each one and what can be done about it. Fixes are of
          three kinds: <s-text type="strong">automatic</s-text> Konvert
          storefront settings, applied only after your approval and reversible;{" "}
          <s-text type="strong">guided theme code changes</s-text>, where Konvert
          shows the exact line in an unpublished theme and you make the change;
          and <s-text type="strong">manual</s-text> steps. Konvert never edits
          theme code. Nothing counts as fixed until a later audit of the same
          page checks for the issue and no longer finds it.
        </s-paragraph>
      </s-section>

      {!audit && !scan && (
        <s-section heading="Nothing to review yet">
          <s-paragraph>
            Run an audit or a resource scan first. Issues appear here only when
            they were actually detected.
          </s-paragraph>
          <s-stack direction="inline" gap="base">
            <s-link href="/app/audits">Run an audit</s-link>
            <s-link href="/app/resources">Scan resources</s-link>
          </s-stack>
        </s-section>
      )}

      {resolved.length > 0 && previous && (
        <s-banner tone="success" heading="No longer detected">
          Not found in the latest audit, but present in the audit of{" "}
          {formatDateTime(previous.createdAt)} for the same page and device:{" "}
          {resolved.map((item) => item.title).join("; ")}. Run a second audit
          to confirm, as single runs vary.
        </s-banner>
      )}

      {(audit || scan) && issues.length === 0 && (
        <s-section heading="No issues detected">
          <s-paragraph>
            The latest audit and scan did not trigger any Fix Center rule. This
            covers only what the rules check; see the full audit report for
            every Lighthouse result.
          </s-paragraph>
        </s-section>
      )}

      {(awaitingYou.length > 0 || awaitingCheck.length > 0) && (
        <s-section heading="Status">
          <s-stack gap="small-200">
            <s-text>
              Waiting for you: {awaitingYou.length ? awaitingYou.map((item) => item.title).join("; ") : "nothing"}.
            </s-text>
            <s-text>
              Waiting for verification (run a new audit or scan): {awaitingCheck.length ? awaitingCheck.map((item) => item.title).join("; ") : "nothing"}.
            </s-text>
          </s-stack>
        </s-section>
      )}

      {groups.filter((group) => group.issues.length > 0).map((group) => (
        <s-stack key={group.type} gap="base">
          <s-heading>{group.heading}</s-heading>
          {group.issues.map((issue) => (
            <IssueCard
              key={issue.id}
              issue={issue}
              audit={audit}
              scan={scan}
              action={latestAction.get(issue.id) ?? null}
              drafts={drafts}
              themesStatus={themesStatus}
            />
          ))}
        </s-stack>
      ))}

      {actions.length > 0 && (
        <s-section heading="Fix history">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Fix</s-table-header>
              <s-table-header>Type</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Started</s-table-header>
              <s-table-header>History</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {actions.map((item) => (
                <s-table-row key={item.id}>
                  <s-table-cell>{item.title}</s-table-cell>
                  <s-table-cell>{TYPE_LABELS[item.fixType]}</s-table-cell>
                  <s-table-cell>
                    <s-badge tone={STATUS_BADGES[item.status]?.tone}>{STATUS_BADGES[item.status]?.label ?? item.status}</s-badge>
                  </s-table-cell>
                  <s-table-cell>{formatDateTime(item.createdAt)}</s-table-cell>
                  <s-table-cell>
                    {(Array.isArray(item.history) ? item.history : [])
                      .map((entry) => `${STATUS_BADGES[entry.status]?.label ?? entry.status} (${formatDateTime(entry.at)})`)
                      .join(" → ") || "—"}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      )}

      {audit && (
        <s-section heading="Source">
          <s-stack gap="small-200">
            <s-link href={`/app/audits/${audit.id}`}>Open the audit report</s-link>
            {!scan && <s-text color="subdued">No resource scan yet: scan results add more checks.</s-text>}
          </s-stack>
        </s-section>
      )}
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
