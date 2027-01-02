/**
 * @file Health check of the web server (/healthz) for Docker and a future
 * reverse proxy: 200 while the server runs and the database answers, 503
 * otherwise. Public, so it says nothing else.
 */
import db from "../db.server";

export const loader = async () => {
  const headers = { "Cache-Control": "no-store" };
  try {
    await db.$queryRaw`SELECT 1`;
    return Response.json({ ok: true }, { headers });
  } catch {
    return Response.json({ ok: false }, { status: 503, headers });
  }
};
