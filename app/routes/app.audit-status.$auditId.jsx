/**
 * @file Audit status for progress polling (T-12): GET
 * /app/audit-status/:auditId returns `{ audit }` with status fields only
 * (no report JSON). A resource route: it has no page.
 *
 * Polled by audits/use-audit-status.js. The shop comes from the verified
 * session, so another store's audit ID answers 404 like an unknown one.
 */
import { data } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import { findAuditStatus } from "../services/audit-store.server";

export const loader = async ({ request, params }) => {
  const { session } = await authenticate.admin(request);
  const audit = await findAuditStatus(db, session.shop, params.auditId);
  return data({ audit }, { status: audit ? 200 : 404, headers: { "Cache-Control": "no-store" } });
};
