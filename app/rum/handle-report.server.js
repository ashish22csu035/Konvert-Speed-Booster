/**
 * @file The App Proxy RUM endpoint's logic (routes/proxy.rum.jsx), with its
 * dependencies passed in so tests can run it without Shopify or Redis.
 */
import { MAX_BODY_BYTES, validateRumPayload } from "./payload.js";
import { recordRumSamples } from "../services/rum.server.js";

const empty = (status) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

/**
 * @param {object} options
 * @param {Request} options.request
 * @param {(request: Request) => Promise<unknown>} options.verify
 *   authenticate.public.appProxy; throws a Response when the signature is
 *   missing or wrong.
 * @param {import("@prisma/client").PrismaClient} options.db
 * @param {{ hit: (key: string) => Promise<boolean> }} options.limiter
 * @returns {Promise<Response>}
 */
export async function handleRumReport({ request, verify, db, limiter }) {
  try {
    await verify(request);
  } catch (error) {
    if (error instanceof Response) return empty(error.status === 401 ? 401 : 400);
    throw error;
  }
  // Signed by Shopify together with the rest of the query string.
  const shopDomain = new URL(request.url).searchParams.get("shop")?.toLowerCase() ?? "";
  if (!SHOP_DOMAIN.test(shopDomain)) return empty(400);
  if (request.method !== "POST") return empty(405);

  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > MAX_BODY_BYTES) return empty(413);
  if (!(await limiter.hit(shopDomain))) return empty(429);

  let text;
  try {
    text = await request.text();
  } catch {
    return empty(400);
  }
  if (text.length > MAX_BODY_BYTES) return empty(413);
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return empty(400);
  }
  const result = validateRumPayload(body);
  if (result.error) return empty(400);

  await recordRumSamples(db, shopDomain, result.value);
  return empty(204);
}
