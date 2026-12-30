/**
 * @file The web process's RUM rate limiter: counts in the same Redis as the
 * job queue (no new service), falling back to counting in this process when
 * Redis is unreachable. One client per process, created on first use.
 */
import { Redis } from "ioredis";
import { getRedisOptions } from "../jobs/config.server.js";
import { createRateLimiter } from "../services/rum.server.js";

/** @returns {{ hit: (key: string) => Promise<boolean> }} */
export function getRumRateLimiter() {
  if (!global.konvertRumLimiter) {
    let redis = null;
    try {
      redis = new Redis({
        ...getRedisOptions(),
        lazyConnect: false,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
      });
      // Errors are handled per request (local fallback); never logged with
      // connection details.
      redis.on("error", () => {});
    } catch {
      redis = null;
    }
    global.konvertRumLimiter = createRateLimiter({ redis });
  }
  return global.konvertRumLimiter;
}
