// A saved report at /app/audits/:auditId. The "_" after "audits" in the file
// name makes this a page of its own instead of nesting inside the Audits page.
import { data, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { findAudit } from "../services/audit-store.server";
import { AuditReport } from "../components/audits/AuditReport";
import {
  DEVICE_LABELS,
  formatDateTime,
  STATUS_BADGES,
} from "../audits/format";

export const loader = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  // Scoped to the session's shop: another store's audit ID is "not found".
  const audit = await findAudit(db, session.shop, params.auditId);

  return data({ audit }, { status: audit ? 200 : 404 });
};

export default function AuditReportPage() {
  const { audit } = useLoaderData();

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
      {audit.status === "RUNNING" && (
        <s-banner tone="info" heading="This audit is still running">
          Reopen it from the audit history in a minute or two.
        </s-banner>
      )}
      {audit.status === "COMPLETED" && <AuditReport audit={audit} />}
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
