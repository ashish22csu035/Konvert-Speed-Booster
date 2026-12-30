/**
 * @file The outermost HTML document shared by every page: the public landing
 * page, the login page and the embedded app.
 *
 * It loads Shopify's Inter font, which Polaris uses. Pages render inside
 * <Outlet />. The embedded app's App Bridge and Polaris setup is not here: it
 * is added by routes/app.jsx, so pages outside Shopify Admin do not load it.
 */
import { Links, Meta, Outlet, Scripts, ScrollRestoration } from "react-router";

export default function App() {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width,initial-scale=1" />
        <link rel="preconnect" href="https://cdn.shopify.com/" />
        <link
          rel="stylesheet"
          href="https://cdn.shopify.com/static/fonts/inter/v4/styles.css"
        />
        <Meta />
        <Links />
      </head>
      <body>
        <Outlet />
        <ScrollRestoration />
        <Scripts />
      </body>
    </html>
  );
}
