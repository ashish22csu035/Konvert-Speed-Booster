import { UNRELIABLE_EXPLANATION } from "../../audits/storefront-check.js";

/**
 * What an audit of a password-protected store showed: whether PageSpeed's
 * result was confirmed to be the storefront (audits/storefront-check.js).
 * Shown only for audits made through the saved preview link, so public
 * audits look as before.
 */
const EVIDENCE_LABELS = {
  "product-link": "product links",
  "collection-link": "collection links",
  "cart-form": "an add-to-cart form",
  "product-image": "product images",
  "storefront-request": "product or collection data",
};

export function StorefrontCheckNotice({ audit }) {
  if (audit?.accessMode !== "PREVIEW_LINK" || audit.status !== "COMPLETED") return null;
  const check = audit.report?.storefrontCheck;
  const status = audit.storefrontCheck ?? check?.status ?? null;

  if (status === "STOREFRONT_CONFIRMED") {
    const found = (check?.evidence?.storefront ?? []).map((kind) => EVIDENCE_LABELS[kind]).filter(Boolean);
    return (
      <s-banner tone="success" heading="Storefront confirmed">
        Your store is password-protected, so this audit used your saved
        preview link. PageSpeed&apos;s result shows your storefront
        {found.length > 0 ? ` (${found.join(", ")})` : ""}, not the password page.
        {check?.redirected
          ? " PageSpeed reported a redirect: Shopify removes the preview details from the address after opening the store, so this is expected."
          : ""}
      </s-banner>
    );
  }
  return (
    <s-banner tone="warning" heading="Storefront not confirmed">
      Your store is password-protected, so this audit used your saved preview
      link. {check?.reason ?? "We could not confirm what PageSpeed tested."}{" "}
      Treat these results with caution: they may not describe your storefront.{" "}
      {UNRELIABLE_EXPLANATION} If this keeps happening, save a new preview link in{" "}
      <s-link href="/app/settings">Settings</s-link>.
    </s-banner>
  );
}
