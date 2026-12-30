/**
 * @file The app embed status hook, shared by the Dashboard and Settings.
 * Moved unchanged from routes/app.settings.jsx so both pages use exactly the
 * same logic (see describeEmbedStatus in settings/status.js).
 */
import { useEffect, useState } from "react";
import { describeEmbedStatus, summarizeExtensions } from "./status";

// Reads the embed's activation from App Bridge after the page has loaded.
// Anything unexpected is shown as "Cannot verify", never as enabled. Also
// keeps a safe summary of Shopify's answer (types, handles, statuses only)
// for the page to show when the embed is not confirmed as enabled.
export const EMBED_STATUS_TIMEOUT_MS = 10000;

/**
 * @returns {null | { status: ReturnType<typeof describeEmbedStatus>,
 *   summary: string }} Null while Shopify is being asked.
 */
export function useEmbedStatus() {
  const [result, setResult] = useState(null);

  useEffect(() => {
    let cancelled = false;
    let timer;
    const finish = (extensions) => {
      if (cancelled) return;
      cancelled = true;
      clearTimeout(timer);
      setResult({
        status: describeEmbedStatus(extensions),
        summary: summarizeExtensions(extensions),
      });
    };
    const appApi = typeof window === "undefined" ? undefined : window.shopify?.app;

    if (typeof appApi?.extensions !== "function") {
      finish(null);
    } else {
      // A request that never settles would leave the spinner up forever.
      timer = setTimeout(() => finish(null), EMBED_STATUS_TIMEOUT_MS);
      Promise.resolve()
        .then(() => appApi.extensions())
        .then(finish, () => finish(null));
    }
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  return result;
}
