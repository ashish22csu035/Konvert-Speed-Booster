/**
 * The "Run a new audit" form. `fetcher` comes from the route, so the route can
 * react to the result while this component only handles the inputs.
 */
export function AuditForm({ fetcher }) {
  const isRunning = fetcher.state !== "idle";
  const error = isRunning ? undefined : fetcher.data?.error;

  return (
    <s-section heading="Run a new audit">
      <fetcher.Form method="post">
        <s-stack gap="base">
          {error && (
            <s-banner tone="critical" heading="The audit was not started">
              {error}
            </s-banner>
          )}
          <s-url-field
            name="url"
            label="Storefront URL"
            details="A public page, such as https://your-store.com/products/example"
            required
          ></s-url-field>
          <s-select name="device" label="Device" value="mobile">
            <s-option value="mobile">Mobile</s-option>
            <s-option value="desktop">Desktop</s-option>
          </s-select>
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-button
              type="submit"
              variant="primary"
              {...(isRunning ? { loading: true, disabled: true } : {})}
            >
              Run audit
            </s-button>
            {isRunning && (
              <s-spinner accessibilityLabel="Audit in progress"></s-spinner>
            )}
          </s-stack>
          {/* aria-live makes screen readers announce the progress message. */}
          <div aria-live="polite">
            <s-paragraph color="subdued">
              {isRunning
                ? "Testing your page with Google PageSpeed. This can take over a minute."
                : "Each audit is a single PageSpeed Insights run. Scores can vary between runs."}
            </s-paragraph>
          </div>
        </s-stack>
      </fetcher.Form>
    </s-section>
  );
}
