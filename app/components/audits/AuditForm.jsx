import { useEffect, useRef, useState } from "react";
import { LIVE_THEME_VALUE, PAGE_TYPES } from "../../audits/targets";
import { formatDate } from "../../audits/format";

const FIELD_COLUMNS = "repeat(auto-fit, minmax(220px, 1fr))";

function ThemeOptions({ themes }) {
  if (!themes) {
    return <s-option value={LIVE_THEME_VALUE}>Live theme</s-option>;
  }
  const live = themes.find((theme) => theme.role === "MAIN");
  return (
    <>
      <s-option value={LIVE_THEME_VALUE}>{live ? `${live.name} (Live)` : "Live theme"}</s-option>
      {themes
        .filter((theme) => theme.role !== "MAIN")
        .map((theme) => (
          <s-option key={theme.id} value={theme.id}>
            {`${theme.name} (Draft, edited ${formatDate(theme.updatedAt)})`}
          </s-option>
        ))}
    </>
  );
}

function themeHelp(themesStatus, themes) {
  if (themesStatus === "missing-scope") {
    return "Draft themes need permission to read your themes. Reopen the app and approve the updated permissions; until then the live theme is tested.";
  }
  if (themesStatus === "unavailable") {
    return "Your theme list could not be loaded, so only the live theme can be tested. Reload the page to try again.";
  }
  if (themes && !themes.some((theme) => theme.role !== "MAIN")) {
    return "Your store has no unpublished themes. Duplicate your theme in Online Store > Themes to test changes before publishing.";
  }
  return "Draft themes are tested through Shopify's preview link.";
}

function pickerHelp(pageType, pagesStatus) {
  if (pagesStatus === "missing-scope") {
    return pageType === "product"
      ? "To choose a product, approve the updated permissions (read products) when you next open the app. Until then the first product linked from your home page is tested."
      : "To choose a collection, approve the updated permissions (read products) when you next open the app. Until then /collections/all is tested.";
  }
  if (pagesStatus === "unavailable") {
    return "Your products and collections could not be loaded; the default page is tested. Reload to try again.";
  }
  return pageType === "product"
    ? "Recently updated products on your Online Store."
    : "Recently updated collections.";
}

/**
 * The "Run a new audit" panel: theme, page and device, then one PageSpeed
 * run on the background worker. `fetcher` comes from the route, so the
 * route can follow the queued audit while this component only handles the
 * inputs.
 *
 * Values are read from the Polaris elements when submitting (React 18 does
 * not pass custom elements' change events to onChange), and posted as
 * `theme`, `pageType`, `url` and `device` to the action in
 * routes/app.audits.jsx, which only queues the audit. The button is disabled
 * while that request is in flight and while an audit is queued or running;
 * the server also allows only one active audit per store. Progress is shown
 * by the route (ProgressBanner).
 *
 * @param {{
 *   fetcher: ReturnType<typeof import("react-router").useFetcher>,
 *   themes: { id: string, name: string, role: string, updatedAt: string }[] | null,
 *   themesStatus: "ok" | "missing-scope" | "unavailable",
 *   storeUrl: string,
 *   activeAudit: object | null,
 *   products?: { handle: string, title: string }[] | null,
 *   collections?: { handle: string, title: string }[] | null,
 *   pagesStatus?: "ok" | "missing-scope" | "unavailable",
 * }} props `activeAudit` is the store's queued or running audit, if any.
 *   `products` and `collections` fill the page picker (T-15); the chosen
 *   handle is posted as `handle` and checked again by the server.
 */
export function AuditForm({ fetcher, themes, themesStatus, storeUrl, activeAudit, products = null, collections = null, pagesStatus = "missing-scope" }) {
  const isSubmitting = fetcher.state !== "idle";
  const error = isSubmitting ? undefined : fetcher.data?.error;
  const themeRef = useRef(null);
  const pageRef = useRef(null);
  const deviceRef = useRef(null);
  const urlRef = useRef(null);
  const handleRef = useRef(null);
  const [pageType, setPageType] = useState("home");

  // Shows the custom URL field and the page hint for the chosen page.
  useEffect(() => {
    const element = pageRef.current;
    if (!element) return undefined;
    const update = () => setPageType(element.value || "home");
    element.addEventListener("change", update);
    element.addEventListener("input", update);
    return () => {
      element.removeEventListener("change", update);
      element.removeEventListener("input", update);
    };
  }, []);

  const blocked = Boolean(activeAudit);

  const run = () => {
    if (isSubmitting || blocked) return;
    const values = {
      theme: themeRef.current?.value || LIVE_THEME_VALUE,
      pageType: pageRef.current?.value || "home",
      device: deviceRef.current?.value || "mobile",
      url: urlRef.current?.value ?? "",
      handle: handleRef.current?.value ?? "",
    };
    fetcher.submit(values, { method: "post" });
  };

  const page = PAGE_TYPES.find((item) => item.value === pageType);
  const choices = pageType === "product" ? products : pageType === "collection" ? collections : null;
  const showPicker = pageType === "product" || pageType === "collection";

  return (
    <s-section heading="Run a new audit">
      <s-stack gap="base">
        {error && (
          <s-banner tone="critical" heading="The audit was not started">
            {error}
            {/* Set for password-protected stores without a usable preview link. */}
            {fetcher.data?.settingsHref && (
              <s-button slot="secondary-actions" href={fetcher.data.settingsHref}>
                Open Settings
              </s-button>
            )}
          </s-banner>
        )}
        <s-grid gridTemplateColumns={FIELD_COLUMNS} gap="base">
          <s-select ref={themeRef} label="Theme" value={LIVE_THEME_VALUE} details={themeHelp(themesStatus, themes)}>
            <ThemeOptions themes={themes} />
          </s-select>
          <s-select ref={pageRef} label="Page" value="home" details={page?.detail ?? `Tested on ${storeUrl}`}>
            {PAGE_TYPES.map((item) => (
              <s-option key={item.value} value={item.value}>
                {item.label}
              </s-option>
            ))}
          </s-select>
          <s-select ref={deviceRef} label="Device" value="mobile" details="Mobile uses a slower simulated phone and network.">
            <s-option value="mobile">Mobile</s-option>
            <s-option value="desktop">Desktop</s-option>
          </s-select>
        </s-grid>
        {showPicker && (
          <s-select
            key={pageType}
            ref={handleRef}
            label={pageType === "product" ? "Product" : "Collection"}
            value=""
            details={pickerHelp(pageType, pagesStatus)}
          >
            <s-option value="">
              {pageType === "product" ? "First product linked from the home page" : "All products (/collections/all)"}
            </s-option>
            {(choices ?? []).map((item) => (
              <s-option key={item.handle} value={item.handle}>
                {item.title}
              </s-option>
            ))}
          </s-select>
        )}
        {pageType === "custom" && (
          <s-url-field
            ref={urlRef}
            label="Page address"
            details={`A page on your own store, such as ${storeUrl}/pages/about. Other websites cannot be audited.`}
            required
          ></s-url-field>
        )}
        <s-stack direction="inline" gap="base" alignItems="center">
          <s-button
            variant="primary"
            onClick={run}
            {...(isSubmitting ? { loading: true, disabled: true } : {})}
            {...(blocked ? { disabled: true } : {})}
          >
            Run audit
          </s-button>
          {blocked && <s-spinner accessibilityLabel="Audit in progress"></s-spinner>}
        </s-stack>
        {/* aria-live makes screen readers announce the progress message. */}
        <div aria-live="polite">
          <s-paragraph color="subdued">
            {isSubmitting
              ? "Queueing the audit..."
              : blocked
                ? "An audit is in progress for your store; see its progress above. You can start another when it finishes."
                : "Each audit tests one page with three PageSpeed Insights runs and reports the median, because single runs vary. It usually takes two to four minutes."}
          </s-paragraph>
        </div>
      </s-stack>
    </s-section>
  );
}
