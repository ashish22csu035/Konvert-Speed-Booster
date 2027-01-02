/* eslint-env node */
/**
 * @file The worker's sign of life for container health checks. The worker
 * has no HTTP port, so it updates a file while Redis and MySQL answer, and
 * healthcheck.js reports whether the file is recent.
 */
import { statSync, writeFileSync } from "node:fs";

export const HEARTBEAT_INTERVAL_MS = 15_000;
/** Older than this, the worker counts as unhealthy. */
export const HEARTBEAT_MAX_AGE_MS = 60_000;

/**
 * @param {{ file?: string, check: () => Promise<unknown>, intervalMs?: number }} options
 *   Nothing happens without `file`. `check` rejects, or never settles, while
 *   a dependency is down; the file then simply goes stale.
 * @returns {() => void} Stops the heartbeat.
 */
export function startHeartbeat({ file, check, intervalMs = HEARTBEAT_INTERVAL_MS }) {
  if (!file) return () => {};
  let pending = false;
  const beat = async () => {
    // A check waiting for Redis to come back is not repeated on top.
    if (pending) return;
    pending = true;
    try {
      await check();
      writeFileSync(file, new Date().toISOString());
    } catch {
      // Not written: the health check notices.
    } finally {
      pending = false;
    }
  };
  beat();
  const timer = setInterval(beat, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/** Whether the heartbeat file was updated recently. */
export function isHeartbeatFresh(file, { now = Date.now(), maxAgeMs = HEARTBEAT_MAX_AGE_MS } = {}) {
  try {
    return now - statSync(file).mtimeMs <= maxAgeMs;
  } catch {
    return false;
  }
}
