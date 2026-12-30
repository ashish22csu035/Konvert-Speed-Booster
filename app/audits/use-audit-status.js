/**
 * @file Polls one audit's status while it is queued or running (T-12).
 *
 * Uses a React Router fetcher to load /app/audit-status/:auditId every
 * POLL_INTERVAL_MS. When the audit finishes, the current page's loaders are
 * revalidated once, so the report, history and comparison update without a
 * reload. Polling stops when the audit is finished, unknown, or the
 * component unmounts.
 */
import { useEffect, useRef } from "react";
import { useFetcher, useRevalidator } from "react-router";
import { isActiveStatus, POLL_INTERVAL_MS } from "./progress";

/**
 * @param {string | null} auditId The audit to follow; null for none.
 * @param {string | null | undefined} initialStatus Its status as last known
 *   (from the loader or the action), used until the first poll returns.
 * @returns {{ audit: object | null, active: boolean }} `audit` is the latest
 *   polled status of this audit, or null before the first answer.
 */
export function useAuditStatus(auditId, initialStatus) {
  const fetcher = useFetcher();
  const revalidator = useRevalidator();
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const answer = fetcher.data;
  const audit = answer?.audit && answer.audit.id === auditId ? answer.audit : null;
  const notFound = answer !== undefined && answer.audit === null;
  const status = audit?.status ?? initialStatus ?? null;
  const active = Boolean(auditId) && !notFound && isActiveStatus(status);

  useEffect(() => {
    if (!active) return undefined;
    const poll = () => {
      // Skip a tick rather than stacking requests on a slow connection.
      if (fetcherRef.current.state === "idle") {
        fetcherRef.current.load(`/app/audit-status/${encodeURIComponent(auditId)}`);
      }
    };
    poll();
    const timer = setInterval(poll, POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [active, auditId]);

  // Reload the page's data once per finished audit.
  const revalidatedFor = useRef(null);
  const finished = audit !== null && !isActiveStatus(audit.status);
  useEffect(() => {
    if (finished && revalidatedFor.current !== auditId) {
      revalidatedFor.current = auditId;
      revalidator.revalidate();
    }
  }, [finished, auditId, revalidator]);

  return { audit, active };
}
