/**
 * @file Server-only helper for the login page (route.jsx in this folder).
 */
import { LoginErrorType } from "@shopify/shopify-app-react-router/server";

/**
 * Turns the error codes returned by `login` into messages for the shop field.
 *
 * @param {{ shop?: string } | undefined} loginErrors What `login(request)`
 *   returned. `login` throws a redirect instead of returning when the domain
 *   is valid.
 * @returns {{ shop?: string }} A message for the shop field, or {} when there
 *   is nothing to show.
 */
export function loginErrorMessage(loginErrors) {
  if (loginErrors?.shop === LoginErrorType.MissingShop) {
    return { shop: "Please enter your shop domain to log in" };
  } else if (loginErrors?.shop === LoginErrorType.InvalidShop) {
    return { shop: "Please enter a valid shop domain to log in" };
  }

  return {};
}
