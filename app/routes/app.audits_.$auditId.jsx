/**
 * @file A saved report at /app/audits/:auditId. The "_" after "audits" in the
 * file name makes this a page of its own instead of nesting inside the Audits
 * page.
 *
 * Reads only from the database (audit-store.server.js); Google is not called
 * again. Shows the outcome by status: results through AuditReport for
 * COMPLETED, the stored reason for FAILED, and progress for QUEUED or
 * RUNNING (polled with useAuditStatus; the page reloads its data when the
 * audit finishes). Responds
 * with 404 for unknown IDs and for other shops' audits alike. A completed
 * audit is compared with the previous audit of the same page and device
 * (audits/before-after.js).
 */
import { data, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  findAudit,
  findPreviousComparableAudit,
} from "../services/audit-store.server";
import { AuditReport } from "../components/audits/AuditReport";
import { BeforeAfter } from "../components/audits/BeforeAfter";
import { StorefrontCheckNotice } from "../components/audits/StorefrontCheckNotice";
import {
  DEVICE_LABELS,
  formatDateTime,
  STATUS_BADGES,
} from "../audits/format";
import { pageTypeLabel, themeLabel } from "../audits/targets";
import { describeProgress, isActiveStatus } from "../audits/progress";
import { useAuditStatus } from "../audits/use-audit-status";

export const loader = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  // Scoped to the session's shop: another store's audit ID is "not found".
  const audit = await findAudit(db, session.shop, params.auditId);
  // The previous audit of the same page and device, for before/after (T-17).
  const previous =
    audit?.status === "COMPLETED"
      ? await findPreviousComparableAudit(db, session.shop, audit)
      : null;

  return data({ audit, previous }, { status: audit ? 200 : 404 });
};

export default function AuditReportPage() {
  const { audit, previous } = useLoaderData();
  // Follows a queued or running audit; does nothing for finished ones.
  const { audit: polled } = useAuditStatus(audit?.id ?? null, audit?.status);

  if (!audit) {
    return (
      <s-page heading="Audit not found">
        <s-section>
          <s-paragraph>
            This audit does not exist. <s-link href="/app/audits">Back to audits</s-link>
          </s-paragraph>
        </s-section>
      </s-page>
    );
  }

  const status = STATUS_BADGES[audit.status];

  return (
    <s-page heading="Audit report">
      <s-link slot="breadcrumb-actions" href="/app/audits">
        Audits
      </s-link>

      <s-section heading="Audit details">
        <s-stack gap="small-200">
          <s-stack direction="inline">
            <s-badge tone={status.tone}>{status.label}</s-badge>
          </s-stack>
          {audit.pageType && (
            <s-text>
              Page: {pageTypeLabel(audit.pageType)} · Theme: {themeLabel(audit)}
            </s-text>
          )}
          <s-text>Requested: {audit.requestedUrl}</s-text>
          {audit.finalUrl && audit.finalUrl !== audit.requestedUrl && (
            <s-text>Tested after redirects: {audit.finalUrl}</s-text>
          )}
          <s-text>
            {DEVICE_LABELS[audit.device]} · {formatDateTime(audit.createdAt)} ·
            one PageSpeed run
          </s-text>
        </s-stack>
      </s-section>

      {audit.status === "FAILED" && (
        <s-banner tone="critical" heading="This audit failed">
          {audit.errorMessage}
        </s-banner>
      )}
      {isActiveStatus(audit.status) && (
        <s-banner tone="info" heading={(polled?.status ?? audit.status) === "RUNNING" ? "This audit is running" : "This audit is queued"}>
          {describeProgress({ ...audit, ...(polled ?? {}) }, null)} This page updates
          when it finishes.
        </s-banner>
      )}
      {audit.status === "COMPLETED" && (
        <>
          <StorefrontCheckNotice audit={audit} />
          <AuditReport audit={audit} />
          <s-section heading="Before and after">
            <BeforeAfter audit={audit} previous={previous} />
          </s-section>
        </>
      )}
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
