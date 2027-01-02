/* eslint-env node */
// The containers' start-up check and the worker's heartbeat. No Docker needed.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkEnvironment } from "../scripts/check-env.mjs";
import { HEARTBEAT_MAX_AGE_MS, isHeartbeatFresh, startHeartbeat } from "../app/jobs/heartbeat.server.js";

const WEB = {
  DATABASE_URL: "mysql://u:p4ss@mysql:3306/app",
  REDIS_HOST: "redis",
  REDIS_PASSWORD: "r3dis-secret",
  SHOPIFY_API_KEY: "key",
  SHOPIFY_API_SECRET: "s3cret",
  SHOPIFY_APP_URL: "https://app.example.com",
  SCOPES: "read_themes",
  PAGESPEED_API_KEY: "psi",
  STOREFRONT_CREDENTIALS_KEY: "k",
};

test("a complete environment passes; missing variables are named", () => {
  for (const role of ["web", "worker", "migrate"]) {
    assert.deepEqual(checkEnvironment(role, WEB), { errors: [], warnings: [] }, role);
  }
  assert.match(checkEnvironment("web", { ...WEB, SHOPIFY_API_SECRET: " " }).errors.join(), /SHOPIFY_API_SECRET is not set/);
  assert.match(checkEnvironment("worker", { ...WEB, PAGESPEED_API_KEY: "" }).errors.join(), /PAGESPEED_API_KEY/);
  assert.equal(checkEnvironment("nope", WEB).errors.length, 1);
});

test("addresses that cannot work in a container are refused without showing secrets", () => {
  const local = checkEnvironment("worker", { ...WEB, DATABASE_URL: "mysql://u:p4ss@localhost:3306/app" }).errors.join();
  assert.match(local, /localhost/);
  assert.ok(!local.includes("p4ss"));
  const broken = checkEnvironment("worker", { ...WEB, DATABASE_URL: "mysql//u:p4ss@x" }).errors.join();
  assert.ok(broken && !broken.includes("p4ss"));
  for (const url of ["http://app.example.com", "https://app.example.com/app"]) {
    assert.match(checkEnvironment("web", { ...WEB, SHOPIFY_APP_URL: url }).errors.join(), /SHOPIFY_APP_URL/, url);
  }
});

test("the heartbeat file is written only while the dependencies answer, and goes stale", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "konvert-"));
  const file = path.join(dir, "beat");
  try {
    let failing = true;
    const stop = startHeartbeat({ file, intervalMs: 10, check: async () => { if (failing) throw new Error("down"); } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(isHeartbeatFresh(file), false, "nothing written while down");
    failing = false;
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop();
    assert.equal(isHeartbeatFresh(file), true);
    assert.equal(isHeartbeatFresh(file, { now: Date.now() + HEARTBEAT_MAX_AGE_MS + 1000 }), false);
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
});
