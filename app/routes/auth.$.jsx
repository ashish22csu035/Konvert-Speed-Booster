/**
 * @file Catches every /auth/* URL (authPathPrefix in shopify.server.js) except
 * /auth/login, which has its own route. authenticate.admin handles these
 * requests itself, for example by redirecting during installation or session
 * renewal; the loader returns nothing of its own. `headers` keeps the
 * Shopify headers on those redirects.
 */
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  await authenticate.admin(request);

  return null;
};

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
