/* eslint-env node */
/**
 * @file Start-up check of the containers' environment (Dockerfile):
 * `node scripts/check-env.mjs web|worker|migrate`. Stops with the names of
 * missing variables, instead of a server that starts and then fails on the
 * first request. Prints names only, never values.
 */
import { pathToFileURL } from "node:url";

const REDIS = ["REDIS_HOST", "REDIS_PASSWORD"];
const REQUIRED = {
  migrate: ["DATABASE_URL"],
  worker: ["DATABASE_URL", ...REDIS, "PAGESPEED_API_KEY"],
  web: ["DATABASE_URL", ...REDIS, "SHOPIFY_API_KEY", "SHOPIFY_API_SECRET", "SHOPIFY_APP_URL", "SCOPES"],
};
// Work without them, but with a feature missing.
const RECOMMENDED = { migrate: [], worker: ["STOREFRONT_CREDENTIALS_KEY"], web: ["STOREFRONT_CREDENTIALS_KEY", "PAGESPEED_API_KEY"] };

/**
 * @param {string} role A key of REQUIRED.
 * @param {Record<string, string | undefined>} env
 * @returns {{ errors: string[], warnings: string[] }}
 */
export function checkEnvironment(role, env) {
  if (!Object.hasOwn(REQUIRED, role)) return { errors: [`Unknown role "${role}".`], warnings: [] };
  const missing = (names) => names.filter((name) => !env[name]?.trim());
  const errors = missing(REQUIRED[role]).map((name) => `${name} is not set.`);
  const warnings = missing(RECOMMENDED[role]).map((name) => `${name} is not set; the feature that needs it is unavailable.`);

  if (env.DATABASE_URL?.trim()) {
    let host = null;
    try {
      host = new URL(env.DATABASE_URL).hostname;
    } catch {
      errors.push("DATABASE_URL is not a valid URL. URL-encode special characters in the password.");
    }
    if (["localhost", "127.0.0.1", "[::1]"].includes(host)) {
      errors.push(
        "DATABASE_URL points at localhost, which inside a container is the container itself. " +
          "Use the host mysql (the bundled service), host.docker.internal (MySQL on this server) or your database server's name.",
      );
    }
  }
  if (role === "web" && env.SHOPIFY_APP_URL?.trim() && !/^https:\/\/[^/]+\/?$/.test(env.SHOPIFY_APP_URL.trim())) {
    errors.push("SHOPIFY_APP_URL must be an https address without a path, such as https://app.example.com.");
  }
  return { errors, warnings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const role = process.argv[2] ?? "";
  const { errors, warnings } = checkEnvironment(role, process.env);
  for (const line of warnings) console.warn(`[${role}] warning: ${line}`);
  for (const line of errors) console.error(`[${role}] configuration error: ${line}`);
  if (errors.length > 0) process.exit(1);
}
