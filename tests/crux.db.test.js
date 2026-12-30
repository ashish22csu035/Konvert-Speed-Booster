/* eslint-env node */
// T-14: the 24-hour CrUX cache and its shop isolation, against the MySQL
// test database (API mocked). Skipped unless TEST_DATABASE_URL is set.
import test, { after, before, describe } from "node:test";
import assert from "node:assert/strict";
import { createTestDatabase, skipReason } from "./helpers/test-db.js";
import { findOrCreateShop } from "../app/services/audit-store.server.js";
import { CRUX_CACHE_MS, getFieldData } from "../app/services/crux.server.js";
import { cruxBody } from "./crux.test.js";

const ok = (body) => ({ status: 200, ok: true, json: async () => body });
const notFound = () => ({ status: 404, ok: false, json: async () => ({}) });

describe("CrUX cache", { skip: skipReason }, () => {
  let testDb;
  let db;
  before(() => {
    testDb = createTestDatabase();
    db = testDb.db;
  });
  after(() => testDb.cleanup());

  function counting(answer) {
    const calls = { count: 0 };
    return { calls, fetchImpl: async () => { calls.count += 1; return answer(); } };
  }

  test("an answer is reused for 24 hours, then fetched again", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { calls, fetchImpl } = counting(() => ok(cruxBody({ url: "https://a.example/" })));
    const options = { db, shopId: shop.id, url: "https://a.example/?q=1", device: "MOBILE", apiKey: "k", fetchImpl };
    const now = new Date("2026-12-22T10:00:00Z");

    const first = await getFieldData({ ...options, now });
    assert.equal(first.cached, false);
    const second = await getFieldData({ ...options, now: new Date(now.getTime() + 60_000) });
    assert.equal(second.cached, true);
    assert.equal(second.data.metrics.lcp.p75, 2600);
    assert.equal(calls.count, 1);

    const later = await getFieldData({ ...options, now: new Date(now.getTime() + CRUX_CACHE_MS + 1) });
    assert.equal(later.cached, false);
    assert.equal(calls.count, 2);
  });

  test("an unavailable answer is cached; device is part of the key", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    const { calls, fetchImpl } = counting(notFound);
    const base = { db, shopId: shop.id, url: "https://b.example/", apiKey: "k", fetchImpl };
    assert.equal((await getFieldData({ ...base, device: "MOBILE" })).status, "UNAVAILABLE");
    assert.equal((await getFieldData({ ...base, device: "MOBILE" })).cached, true);
    assert.equal(calls.count, 2, "page + origin once");
    await getFieldData({ ...base, device: "DESKTOP" });
    assert.equal(calls.count, 4);
  });

  test("errors are not cached", async () => {
    const shop = await findOrCreateShop(db, testDb.newShopDomain());
    let fail = true;
    const fetchImpl = async () => (fail ? { status: 503, ok: false, json: async () => ({}) } : ok(cruxBody({ url: "https://c.example/" })));
    const options = { db, shopId: shop.id, url: "https://c.example/", device: "MOBILE", apiKey: "k", fetchImpl };
    await assert.rejects(getFieldData(options));
    fail = false;
    assert.equal((await getFieldData(options)).cached, false);
  });

  test("one shop's cache is never used for another shop", async () => {
    const a = await findOrCreateShop(db, testDb.newShopDomain());
    const b = await findOrCreateShop(db, testDb.newShopDomain());
    const { calls, fetchImpl } = counting(() => ok(cruxBody({ url: "https://d.example/" })));
    await getFieldData({ db, shopId: a.id, url: "https://d.example/", device: "MOBILE", apiKey: "k", fetchImpl });
    const forB = await getFieldData({ db, shopId: b.id, url: "https://d.example/", device: "MOBILE", apiKey: "k", fetchImpl });
    assert.equal(forB.cached, false);
    assert.equal(calls.count, 2);
  });
});
