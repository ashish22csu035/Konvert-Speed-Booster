/**
 * Shared layout for sections that are not built yet, so they all look the same.
 * It deliberately shows no scores or sample data: merchants must never mistake
 * a placeholder for a real result.
 *
 * Delete this component once every section has its own page.
 *
 * @param {{ section: { title: string, description: string } }} props
 *   `section` is an entry of SECTIONS (navigation/sections.js).
 */
export function PlaceholderPage({ section }) {
  return (
    <s-page heading={section.title}>
      <s-section heading="What this page will do">
        <s-paragraph>{section.description}</s-paragraph>
      </s-section>
      <s-section heading="Not available yet">
        <s-paragraph>
          This feature will be implemented in a later phase. Nothing on your
          store is being measured or changed.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}
