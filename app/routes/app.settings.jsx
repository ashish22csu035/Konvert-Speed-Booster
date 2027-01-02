/**
 * @file Settings (/app/settings): the store's connection and status, the
 * storefront optimization switches, the excluded resources and the
 * storefront password used by the Resources scanner.
 *
 * - Loader: authenticates the request, reads the shop's settings
 *   (shop-settings.server.js, created with safe defaults on first visit) and,
 *   if the storefront copy has never been sent, sends it
 *   (storefront-config.server.js). Also reads the saved-password status
 *   (storefront-access.server.js, never the password) and the live theme and
 *   storefront password state (audit-target.server.js).
 * - Action, with `intent`:
 *   - "save": validates the form, saves it and sends the new version to the
 *     storefront. A failed send keeps the saved settings and is shown with a
 *     Retry button.
 *   - "sync": sends the current settings again (the Retry button).
 *   - "savePassword", "testPassword", "removePassword": the storefront
 *     password (encrypted at rest; never returned to the browser).
 *   - "savePreviewLink", "testPreviewLink", "removePreviewLink": the theme
 *     preview link PageSpeed audits of a password-protected store use
 *     (encrypted at rest like the password; never returned to the browser).
 * - Page: the app embed status is read in the browser from App Bridge
 *   (`shopify.app.extensions()`, settings/use-embed-status.js); status
 *   wording comes from settings/status.js. Shopify lists only the app's
 *   released extensions and checks only the published theme, so an unlisted
 *   extension shows as "Cannot verify", with a short summary of Shopify's
 *   answer.
 *
 * The shop always comes from the verified session. Nothing the browser sends
 * can choose which shop's settings are read or written.
 */
import { useEffect, useRef, useState } from "react";
import { data, useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import db from "../db.server";
import {
  getShopSettings,
  saveShopSettings,
  validateSettingsInput,
} from "../services/shop-settings.server";
import { syncStorefrontConfig } from "../services/storefront-config.server";
import {
  getStorefrontAccess,
  removePreviewLink,
  removeStorefrontPassword,
  savePreviewLink,
  saveStorefrontPassword,
  testPreviewLink,
  testStorefrontAccess,
} from "../services/storefront-access.server";
import { loadStoreContext } from "../services/audit-target.server";
import {
  describeRuntimeStatus,
  describeSyncStatus,
  themeEditorUrl,
} from "../settings/status";
import { useEmbedStatus } from "../settings/use-embed-status";
import {
  exclusionError,
  MAX_EXCLUDED_SCRIPTS,
  PROTECTED_RESOURCES,
} from "../settings/exclusions";
import { formatDateTime } from "../audits/format";
import { SECTIONS } from "../navigation/sections";

// Only these fields are sent to the browser.
function toPageData(settings) {
  return {
    optimizationEnabled: settings.optimizationEnabled,
    lazyEmbedsEnabled: settings.lazyEmbedsEnabled,
    prefetchEnabled: settings.prefetchEnabled,
    excludedScripts: settings.excludedScripts,
    configVersion: settings.configVersion,
    syncedVersion: settings.syncedVersion,
    syncedAt: settings.syncedAt,
    syncError: settings.syncError,
  };
}

// Shopify admin page where the storefront password is managed.
const PASSWORD_SETTINGS_URL = "shopify://admin/online_store/preferences";

export const loader = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  let settings = await getShopSettings(db, session.shop);

  // First visit, or first visit after a reinstall: publish the settings once.
  // After a failure the merchant retries with the button, so a Shopify outage
  // does not slow down every page load.
  if (settings.syncedVersion === null && !settings.syncError) {
    await syncStorefrontConfig({ admin, db, settings });
    settings = await getShopSettings(db, session.shop);
  }

  const [access, store] = await Promise.all([
    getStorefrontAccess(db, session.shop),
    loadStoreContext(admin, session),
  ]);

  return {
    shop: {
      domain: settings.shop.domain,
      status: settings.shop.status,
      installedAt: settings.shop.installedAt,
    },
    liveTheme: store.themes?.find((theme) => theme.role === "MAIN")?.name ?? null,
    passwordEnabled: store.passwordEnabled,
    settings: toPageData(settings),
    access,
    // eslint-disable-next-line no-undef
    editorUrl: themeEditorUrl(session.shop, process.env.SHOPIFY_API_KEY || ""),
  };
};

async function handlePassword(intent, form, shopDomain) {
  if (intent === "savePassword") {
    const result = await saveStorefrontPassword(db, shopDomain, form.get("password"));
    return result.error
      ? { ok: false, passwordError: result.error }
      : { ok: true, message: "Password saved. Test the connection to check that Shopify accepts it." };
  }
  if (intent === "testPassword") {
    const result = await testStorefrontAccess(db, shopDomain);
    if (result.error) return { ok: false, passwordError: result.error };
    return result.status === "OK"
      ? { ok: true, message: result.message }
      : { ok: false, passwordError: result.message };
  }
  const { removed } = await removeStorefrontPassword(db, shopDomain);
  return { ok: true, message: removed ? "The saved password was removed." : "No password was saved." };
}

async function handlePreviewLink(intent, form, { admin, session }) {
  if (intent === "savePreviewLink") {
    // The link must be on this store: its myshopify.com or primary domain.
    const store = await loadStoreContext(admin, session);
    const hosts = [...new Set([session.shop, new URL(store.storeUrl).hostname])];
    const result = await savePreviewLink(db, session.shop, form.get("previewLink"), { hosts });
    return result.error
      ? { ok: false, previewLinkError: result.error }
      : { ok: true, message: "Preview link saved. Test it to check that it opens your storefront." };
  }
  if (intent === "testPreviewLink") {
    const result = await testPreviewLink(db, session.shop);
    if (result.error) return { ok: false, previewLinkError: result.error };
    return result.status === "OK"
      ? { ok: true, message: result.message }
      : { ok: false, previewLinkError: result.message };
  }
  const { removed } = await removePreviewLink(db, session.shop);
  return { ok: true, message: removed ? "The saved preview link was removed." : "No preview link was saved." };
}

export const action = async ({ request }) => {
  const { admin, session } = await authenticate.admin(request);
  const form = await request.formData();
  const intent = form.get("intent");

  if (["savePassword", "testPassword", "removePassword"].includes(intent)) {
    return handlePassword(intent, form, session.shop);
  }
  if (["savePreviewLink", "testPreviewLink", "removePreviewLink"].includes(intent)) {
    return handlePreviewLink(intent, form, { admin, session });
  }

  if (intent === "sync") {
    const settings = await getShopSettings(db, session.shop);
    const result = await syncStorefrontConfig({ admin, db, settings });
    return result.ok
      ? { ok: true, message: "Your settings were sent to your storefront." }
      : { ok: false, error: result.error };
  }

  if (intent !== "save") {
    return data({ ok: false, error: "Unknown request." }, { status: 400 });
  }

  const validation = validateSettingsInput({
    optimizationEnabled: form.get("optimizationEnabled"),
    excludedScripts: form.get("excludedScripts"),
    lazyEmbedsEnabled: form.get("lazyEmbedsEnabled"),
    prefetchEnabled: form.get("prefetchEnabled"),
  });
  if (validation.errors) {
    return data({ ok: false, errors: validation.errors }, { status: 400 });
  }

  const { settings, changed } = await saveShopSettings(
    db,
    session.shop,
    validation.value,
  );
  if (!changed && settings.syncedVersion === settings.configVersion) {
    return { ok: true, message: "No changes to save." };
  }

  const result = await syncStorefrontConfig({ admin, db, settings });
  return result.ok
    ? { ok: true, message: "Settings saved and sent to your storefront." }
    : { ok: false, error: result.error };
};

function StatusRow({ label, status, children }) {
  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="base" alignItems="center">
        <s-text type="strong">{label}</s-text>
        <s-badge tone={status.tone}>{status.label}</s-badge>
      </s-stack>
      <s-text color="subdued">{status.message}</s-text>
      {children}
    </s-stack>
  );
}

function OnOff({ on }) {
  return <s-badge tone={on ? "success" : "neutral"}>{on ? "On" : "Off"}</s-badge>;
}

function FeatureControl({ inputRef, label, details, on, saved }) {
  return (
    <s-stack gap="small-200">
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-checkbox ref={inputRef} label={label} details={details} {...(on ? { checked: true } : {})}></s-checkbox>
      </s-stack>
      <s-stack direction="inline" gap="small-200" alignItems="center">
        <s-text color="subdued">Saved setting:</s-text>
        <OnOff on={saved} />
      </s-stack>
    </s-stack>
  );
}

const ACCESS_BADGES = {
  OK: { tone: "success", label: "Connected" },
  REJECTED: { tone: "critical", label: "Password rejected" },
  FAILED: { tone: "warning", label: "Could not check" },
  UNTESTED: { tone: "neutral", label: "Not tested" },
};

function StorefrontAccess({ access, passwordEnabled, fetcher, result }) {
  const passwordRef = useRef(null);
  const busy = fetcher.state !== "idle";
  const pendingIntent = busy ? fetcher.formData?.get("intent") : null;

  // The field is emptied after a successful save: the password is never shown again.
  useEffect(() => {
    if (!busy && result?.ok && passwordRef.current) passwordRef.current.value = "";
  }, [busy, result]);

  const submit = (intent, extra = {}) => fetcher.submit({ intent, ...extra }, { method: "post" });

  let body;
  if (!access.available) {
    body = (
      <s-banner tone="info" heading="Not available on this server">
        Saving a storefront password needs an encryption key, and none is
        configured. The app administrator can add STOREFRONT_CREDENTIALS_KEY
        to the app&apos;s environment (see the README) and restart the app.
      </s-banner>
    );
  } else {
    const badge = access.saved ? ACCESS_BADGES[access.status] ?? ACCESS_BADGES.UNTESTED : null;
    body = (
      <s-stack gap="base">
        <s-stack direction="inline" gap="small-200" alignItems="center">
          <s-text type="strong">Saved password</s-text>
          {badge ? <s-badge tone={badge.tone}>{badge.label}</s-badge> : <s-badge tone="neutral">None</s-badge>}
        </s-stack>
        {access.saved && (
          <s-text color="subdued">
            {access.statusMessage ?? "Saved but not tested yet."}
            {access.checkedAt ? ` Checked ${formatDateTime(access.checkedAt)}.` : ""}
          </s-text>
        )}
        <s-password-field
          ref={passwordRef}
          label={access.saved ? "Replace the saved password" : "Storefront password"}
          details="The password visitors enter on your password page, from Online Store > Preferences. It is stored encrypted and never shown again."
          autocomplete="off"
          {...(result?.passwordError ? { error: result.passwordError } : {})}
        ></s-password-field>
        <s-stack direction="inline" gap="base">
          <s-button
            onClick={() => submit("savePassword", { password: passwordRef.current?.value ?? "" })}
            {...(pendingIntent === "savePassword" ? { loading: true } : {})}
            {...(busy ? { disabled: true } : {})}
          >
            {access.saved ? "Update password" : "Save password"}
          </s-button>
          {access.saved && (
            <>
              <s-button
                onClick={() => submit("testPassword")}
                {...(pendingIntent === "testPassword" ? { loading: true } : {})}
                {...(busy ? { disabled: true } : {})}
              >
                Test connection
              </s-button>
              <s-button
                tone="critical"
                variant="tertiary"
                onClick={() => submit("removePassword")}
                {...(pendingIntent === "removePassword" ? { loading: true } : {})}
                {...(busy ? { disabled: true } : {})}
              >
                Remove password
              </s-button>
            </>
          )}
        </s-stack>
      </s-stack>
    );
  }

  return (
    <s-section heading="Storefront password">
      <s-stack gap="base">
        <s-text color="subdued">
          {passwordEnabled === true
            ? "Your storefront is password-protected. "
            : passwordEnabled === false
              ? "Your storefront is not password-protected, so no password is needed. "
              : ""}
          A saved password lets the Resources scanner log in to your storefront
          the way a visitor does. Google PageSpeed audits cannot use it; they
          use the preview link below instead.{" "}
          <s-link href={PASSWORD_SETTINGS_URL} target="_top">
            Open password settings
          </s-link>
        </s-text>
        {body}
      </s-stack>
    </s-section>
  );
}

const PREVIEW_BADGES = {
  OK: { tone: "success", label: "Opens your storefront" },
  EXPIRED: { tone: "critical", label: "Expired" },
  FAILED: { tone: "warning", label: "Could not check" },
  UNTESTED: { tone: "neutral", label: "Not tested" },
};

// The theme preview link PageSpeed audits use while the store is protected.
function PreviewLinkAccess({ access, passwordEnabled, fetcher, result }) {
  const linkRef = useRef(null);
  const busy = fetcher.state !== "idle";
  const pendingIntent = busy ? fetcher.formData?.get("intent") : null;
  const preview = access.previewLink;

  // Emptied after a successful save: the link is never shown again.
  useEffect(() => {
    if (!busy && result?.ok && linkRef.current) linkRef.current.value = "";
  }, [busy, result]);

  const submit = (intent, extra = {}) => fetcher.submit({ intent, ...extra }, { method: "post" });
  const badge = preview.saved ? PREVIEW_BADGES[preview.status] ?? PREVIEW_BADGES.UNTESTED : null;

  return (
    <s-section heading="Preview link for PageSpeed audits">
      <s-stack gap="base">
        <s-text color="subdued">
          {passwordEnabled === false
            ? "Your storefront is not password-protected, so audits do not need a preview link. "
            : ""}
          Google PageSpeed cannot enter your storefront password. To audit a
          password-protected store, open your theme&apos;s Preview from Online
          Store &gt; Themes in your Shopify admin, copy the full address of the
          preview tab as soon as it opens (it contains <s-text type="strong">_bt=</s-text>)
          and save it here. Shopify does not say how long these links last, so
          the link is checked before every audit; when it expires, save a new
          one. Anyone with the link can view your storefront, so it is stored
          encrypted and never shown again.
        </s-text>
        {!access.available ? (
          <s-banner tone="info" heading="Not available on this server">
            Saving a preview link needs an encryption key, and none is
            configured. The app administrator can add
            STOREFRONT_CREDENTIALS_KEY to the app&apos;s environment and
            restart the app.
          </s-banner>
        ) : (
          <>
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <s-text type="strong">Saved preview link</s-text>
              {badge ? <s-badge tone={badge.tone}>{badge.label}</s-badge> : <s-badge tone="neutral">None</s-badge>}
            </s-stack>
            {preview.saved && (
              <s-text color="subdued">
                {preview.message ?? "Saved but not tested yet."}
                {preview.checkedAt ? ` Checked ${formatDateTime(preview.checkedAt)}.` : ""}
                {preview.savedAt ? ` Saved ${formatDateTime(preview.savedAt)}.` : ""}
              </s-text>
            )}
            <s-password-field
              ref={linkRef}
              label={preview.saved ? "Replace the saved preview link" : "Theme preview link"}
              details="The address of your theme's Preview tab, on your own store's domain. Shared links (shopifypreview.com) cannot be used."
              autocomplete="off"
              {...(result?.previewLinkError ? { error: result.previewLinkError } : {})}
            ></s-password-field>
            <s-stack direction="inline" gap="base">
              <s-button
                onClick={() => submit("savePreviewLink", { previewLink: linkRef.current?.value ?? "" })}
                {...(pendingIntent === "savePreviewLink" ? { loading: true } : {})}
                {...(busy ? { disabled: true } : {})}
              >
                {preview.saved ? "Update preview link" : "Save preview link"}
              </s-button>
              {preview.saved && (
                <>
                  <s-button
                    onClick={() => submit("testPreviewLink")}
                    {...(pendingIntent === "testPreviewLink" ? { loading: true } : {})}
                    {...(busy ? { disabled: true } : {})}
                  >
                    Test preview link
                  </s-button>
                  <s-button
                    tone="critical"
                    variant="tertiary"
                    onClick={() => submit("removePreviewLink")}
                    {...(pendingIntent === "removePreviewLink" ? { loading: true } : {})}
                    {...(busy ? { disabled: true } : {})}
                  >
                    Remove preview link
                  </s-button>
                </>
              )}
            </s-stack>
          </>
        )}
      </s-stack>
    </s-section>
  );
}

export default function SettingsPage() {
  const { shop, liveTheme, passwordEnabled, settings, access, editorUrl } = useLoaderData();
  const fetcher = useFetcher();
  const embedResult = useEmbedStatus();
  const embedStatus = embedResult?.status;
  // Read from the Polaris elements when saving, so the form does not depend
  // on how custom elements report change events.
  const enabledRef = useRef(null);
  const lazyEmbedsRef = useRef(null);
  const prefetchRef = useRef(null);
  const newExclusionRef = useRef(null);
  const [exclusions, setExclusions] = useState(settings.excludedScripts);
  const [exclusionInputError, setExclusionInputError] = useState(null);

  // After a save, the page reloads its data: show what was stored.
  const savedExclusions = settings.excludedScripts.join("\n");
  useEffect(() => {
    setExclusions(savedExclusions ? savedExclusions.split("\n") : []);
  }, [savedExclusions]);

  const busy = fetcher.state !== "idle";
  const pendingIntent = busy ? fetcher.formData?.get("intent") : null;
  const result = busy ? undefined : fetcher.data;
  const syncStatus = describeSyncStatus(settings);
  const runtimeStatus = describeRuntimeStatus(settings);
  const exclusionsChanged = exclusions.join("\n") !== savedExclusions;

  const save = () =>
    fetcher.submit(
      {
        intent: "save",
        optimizationEnabled: String(enabledRef.current?.checked === true),
        lazyEmbedsEnabled: String(lazyEmbedsRef.current?.checked === true),
        prefetchEnabled: String(prefetchRef.current?.checked === true),
        excludedScripts: exclusions.join("\n"),
      },
      { method: "post" },
    );
  const retrySync = () => fetcher.submit({ intent: "sync" }, { method: "post" });

  const addExclusion = () => {
    const entry = (newExclusionRef.current?.value ?? "").trim();
    const error =
      exclusionError(entry) ??
      (exclusions.includes(entry) ? "This entry is already in the list." : null) ??
      (exclusions.length >= MAX_EXCLUDED_SCRIPTS ? `You can add at most ${MAX_EXCLUDED_SCRIPTS} entries.` : null);
    setExclusionInputError(error);
    if (error) return;
    setExclusions([...exclusions, entry]);
    if (newExclusionRef.current) newExclusionRef.current.value = "";
  };

  const saveButton = (label) => (
    <s-button
      variant="primary"
      onClick={save}
      {...(pendingIntent === "save" ? { loading: true } : {})}
      {...(busy ? { disabled: true } : {})}
    >
      {label}
    </s-button>
  );

  return (
    <s-page heading={SECTIONS.settings.title}>
      {result?.message && (
        <s-banner tone="success" heading={result.message}></s-banner>
      )}
      {result?.error && (
        <s-banner tone="critical" heading="Something needs attention">
          {result.error}
        </s-banner>
      )}

      <s-section heading="Store connection">
        <s-stack gap="base">
          <s-stack gap="small-200">
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">{shop.domain}</s-text>
              <s-badge tone={shop.status === "INSTALLED" ? "success" : "warning"}>
                {shop.status === "INSTALLED" ? "Connected" : "Disconnected"}
              </s-badge>
            </s-stack>
            <s-text color="subdued">
              Installed {formatDateTime(shop.installedAt)}
              {liveTheme ? ` · Live theme: ${liveTheme}` : ""}
            </s-text>
          </s-stack>
          <s-divider></s-divider>
          {embedStatus ? (
            <StatusRow label="App embed" status={embedStatus}>
              {embedStatus.state !== "enabled" && (
                <s-text color="subdued">{embedResult.summary}</s-text>
              )}
            </StatusRow>
          ) : (
            <s-stack direction="inline" gap="base" alignItems="center">
              <s-text type="strong">App embed</s-text>
              <s-spinner accessibilityLabel="Checking the app embed"></s-spinner>
            </s-stack>
          )}
          <s-paragraph>
            Shopify checks your published theme only. To test on a copy of your
            theme, open that copy in the theme editor and look under App embeds.{" "}
            <s-link href={editorUrl} target="_blank">
              Open App embeds in the theme editor
            </s-link>
          </s-paragraph>
          <s-divider></s-divider>
          <StatusRow label="Storefront settings" status={syncStatus}>
            {settings.syncedAt && (
              <s-text color="subdued">Last sent {formatDateTime(settings.syncedAt)}.</s-text>
            )}
            {syncStatus.state !== "synced" && (
              <s-stack direction="inline">
                <s-button
                  onClick={retrySync}
                  {...(pendingIntent === "sync" ? { loading: true } : {})}
                  {...(busy ? { disabled: true } : {})}
                >
                  Retry sending
                </s-button>
              </s-stack>
            )}
          </StatusRow>
          <StatusRow label="Optimizations" status={runtimeStatus} />
        </s-stack>
      </s-section>

      <s-section heading="Optimization controls">
        <s-stack gap="base">
          <FeatureControl
            inputRef={enabledRef}
            label="Enable storefront optimizations"
            details="Control whether Konvert Speed Booster applies its enabled storefront optimization features. While this is off, the storefront script does nothing at all. While it is on, it observes which files your pages load (nothing is sent anywhere) and runs the features below that you turn on."
            on={settings.optimizationEnabled}
            saved={settings.optimizationEnabled}
          />
          <s-divider></s-divider>
          <FeatureControl
            inputRef={lazyEmbedsRef}
            label="Lazy-load video embeds"
            details="Delay loading eligible below-the-fold YouTube and Vimeo embeds until visitors approach them. Players in the first screen, autoplaying players and players your theme controls are never changed."
            on={settings.lazyEmbedsEnabled}
            saved={settings.lazyEmbedsEnabled}
          />
          <FeatureControl
            inputRef={prefetchRef}
            label="Predictive page prefetching"
            details="Shopify's Online Store already prefetches likely next pages, and Konvert defers to it: Shopify's rules are never changed or removed, and Konvert adds no rules of its own while Shopify's may be in place. The app cannot currently confirm that they are absent on a live store, so in practice this setting adds nothing today. Cart, checkout and account pages would never be prefetched by Konvert. See Speed Booster for what was checked."
            on={settings.prefetchEnabled}
            saved={settings.prefetchEnabled}
          />
          <s-text color="subdued">
            Each feature applies only where its eligibility rules are met and the
            visitor&apos;s browser supports it, and only while optimizations are
            enabled. They do not guarantee a faster store: compare audits before
            and after.
          </s-text>
          {["optimizationEnabled", "lazyEmbedsEnabled", "prefetchEnabled"].map(
            (field) =>
              result?.errors?.[field] && (
                <s-text key={field} tone="critical">
                  {result.errors[field]}
                </s-text>
              ),
          )}
          <s-stack direction="inline" gap="base">
            {saveButton("Save")}
          </s-stack>
        </s-stack>
      </s-section>

      <s-section heading="Excluded resources">
        <s-stack gap="base">
          <s-text color="subdued">
            Resources listed here are excluded from automatic optimization.
            Konvert will leave these resources unchanged. Exclusions take
            priority over every optimization rule. Konvert does not delay or
            defer scripts; script findings are recommendations only.
          </s-text>
          {exclusions.length === 0 ? (
            <s-paragraph color="subdued">No exclusions yet.</s-paragraph>
          ) : (
            <s-stack gap="small-200">
              {exclusions.map((entry) => (
                <s-box key={entry} border="base" borderRadius="base" padding="small-200">
                  <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                    <s-text>{entry}</s-text>
                    <s-button
                      variant="tertiary"
                      tone="critical"
                      accessibilityLabel={`Remove ${entry}`}
                      onClick={() => setExclusions(exclusions.filter((item) => item !== entry))}
                      {...(busy ? { disabled: true } : {})}
                    >
                      Remove
                    </s-button>
                  </s-stack>
                </s-box>
              ))}
            </s-stack>
          )}
          <s-stack direction="inline" gap="base" alignItems="end">
            <s-text-field
              ref={newExclusionRef}
              label="Add an exclusion"
              details={`Part of a file's address or a domain, such as cdn.example.com/widget.js. Up to ${MAX_EXCLUDED_SCRIPTS} entries.`}
              {...(exclusionInputError ? { error: exclusionInputError } : {})}
              {...(result?.errors?.excludedScripts && !exclusionInputError
                ? { error: result.errors.excludedScripts }
                : {})}
            ></s-text-field>
            <s-button onClick={addExclusion} {...(busy ? { disabled: true } : {})}>
              Add
            </s-button>
          </s-stack>
          <s-stack direction="inline" gap="base" alignItems="center">
            {saveButton("Save exclusions")}
            {exclusionsChanged && <s-badge tone="warning">Unsaved changes</s-badge>}
          </s-stack>
          <s-divider></s-divider>
          <s-stack gap="small-200">
            <s-text type="strong">Always protected</s-text>
            <s-text color="subdued">
              Konvert never changes these, whatever is listed above. They cannot
              be removed.
            </s-text>
            <s-stack direction="inline" gap="small-200">
              {PROTECTED_RESOURCES.map((label) => (
                <s-badge key={label} tone="neutral">
                  {label}
                </s-badge>
              ))}
            </s-stack>
          </s-stack>
        </s-stack>
      </s-section>

      <StorefrontAccess access={access} passwordEnabled={passwordEnabled} fetcher={fetcher} result={result} />
      <PreviewLinkAccess access={access} passwordEnabled={passwordEnabled} fetcher={fetcher} result={result} />
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
