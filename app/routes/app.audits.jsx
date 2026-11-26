import { useEffect } from "react";
import { useFetcher, useLoaderData, useNavigate } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { listAudits } from "../services/audit-store.server";
import { runAudit } from "../services/run-audit.server";
import { getPageSpeedApiKey } from "../services/config.server";
import { AuditForm } from "../components/audits/AuditForm";
import { AuditHistory } from "../components/audits/AuditHistory";
import { SECTIONS } from "../navigation/sections";

// The shop always comes from the verified session, never from the browser.
export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);

  return {
    audits: await listAudits(db, session.shop),
    // Only whether a key exists is sent to the browser, never the key.
    hasApiKey: Boolean(getPageSpeedApiKey()),
  };
};

export const action = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const form = await request.formData();

  return runAudit({
    db,
    shopDomain: session.shop,
    url: form.get("url"),
    device: form.get("device"),
    apiKey: getPageSpeedApiKey(),
  });
};

export default function AuditsPage() {
  const { audits, hasApiKey } = useLoaderData();
  const fetcher = useFetcher();
  const navigate = useNavigate();
  const auditId = fetcher.data?.auditId;

  // The report page shows both outcomes: results, or why the audit failed.
  useEffect(() => {
    if (auditId) navigate(`/app/audits/${auditId}`);
  }, [auditId, navigate]);

  return (
    <s-page heading={SECTIONS.audits.title}>
      {!hasApiKey && (
        <s-banner tone="warning" heading="PageSpeed API key missing">
          Audits will fail until PAGESPEED_API_KEY is added to the app&apos;s
          environment and the server is restarted.
        </s-banner>
      )}
      <AuditForm fetcher={fetcher} />
      <AuditHistory audits={audits} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
