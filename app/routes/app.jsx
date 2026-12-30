import { Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";
import { authenticate } from "../shopify.server";
import { SECTIONS } from "../navigation/sections";

/**
 * @file Layout for every /app/* page, the part of the app shown inside
 * Shopify Admin.
 *
 * - Loader: checks the Shopify session (shopify.server.js) and passes the
 *   app's public client ID to App Bridge.
 * - AppProvider: loads App Bridge and the Polaris web components (`<s-*>`
 *   elements) used by every page below it.
 * - `<s-app-nav>`: the sidebar, built from navigation/sections.js.
 * - ErrorBoundary and headers: let the Shopify library finish authentication
 *   redirects that it throws as responses.
 */

// Pages that read store data must also call authenticate.admin in their own
// loader, because React Router runs loaders in parallel and may skip this one
// during client-side navigation.
export const loader = async ({ request }) => {
  await authenticate.admin(request);

  // eslint-disable-next-line no-undef
  return { apiKey: process.env.SHOPIFY_API_KEY || "" };
};

export default function App() {
  const { apiKey } = useLoaderData();
  const { dashboard, ...menuSections } = SECTIONS;

  return (
    <AppProvider embedded apiKey={apiKey}>
      <s-app-nav>
        {/* Shopify hides the rel="home" link: the app name in the sidebar opens it. */}
        <s-link href={dashboard.path} rel="home">
          {dashboard.title}
        </s-link>
        {Object.values(menuSections).map((section) => (
          <s-link key={section.path} href={section.path}>
            {section.title}
          </s-link>
        ))}
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses, so that their headers are included in the response.
export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
