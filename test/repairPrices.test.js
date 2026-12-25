"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const pricesDb = require("../pricesDb");
const repairPrices = require("../repairPrices");

function tempFolder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-repair-"));
}

const salePrice = (overrides = {}) => ({
  regular: "100",
  regular_currency: "AUD",
  sale: "50",
  sale_currency: "AUD",
  sale_start: "2026-12-01T00:00:00Z",
  sale_end: "2027-01-05T12:59:59Z",
  ...overrides,
});

test("repairPrices removes cache and offer rows only for the requested keys", (t) => {
  const folder = tempFolder();
  const db = pricesDb.openPrices(folder);
  try {
    const entries = [
      { key: "stale-switch", prices: { AU: salePrice(), US: salePrice({ regular_currency: "USD", sale_currency: "USD" }) } },
      { key: "keep-switch", prices: { US: salePrice({ regular_currency: "USD", sale_currency: "USD" }) } },
    ];
    pricesDb.replacePrices(db, entries, "2026-12-19T00:00:00.000Z");
    pricesDb.recordOffers(db, entries, "2026-12-19T00:00:00.000Z");
  } finally {
    close(db);
  }

  const result = repairPrices.repair({ folder, keys: ["stale-switch"] });
  assert.equal(result.priceRows, 2);
  assert.equal(result.offerRows, 2);

  const db2 = pricesDb.openPrices(folder);
  try {
    const remaining = pricesDb.loadPrices(db2);
    assert.deepEqual(remaining.map((entry) => entry.key), ["keep-switch"]);
    assert.equal(pricesDb.countOffers(db2), 1);
  } finally {
    close(db2);
  }
});

test("repairPrices can keep offer history and requires keys", (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const db = pricesDb.openPrices(folder);
  try {
    const entries = [{ key: "stale-switch", prices: { AU: salePrice() } }];
    pricesDb.replacePrices(db, entries, "2026-12-19T00:00:00.000Z");
    pricesDb.recordOffers(db, entries, "2026-12-19T00:00:00.000Z");
  } finally {
    close(db);
  }
  const result = repairPrices.repair({ folder, keys: ["stale-switch"], offers: false });
  assert.equal(result.priceRows, 1);
  assert.equal(result.offerRows, 0);

  assert.throws(() => repairPrices.repair({ folder, keys: [] }), /No keys given/);
});

test("parseKeys splits comma and whitespace lists", () => {
  assert.deepEqual(repairPrices.parseKeys("a-switch, b-switch"), ["a-switch", "b-switch"]);
  assert.deepEqual(repairPrices.parseKeys("a-switch b-switch"), ["a-switch", "b-switch"]);
  assert.deepEqual(repairPrices.parseKeys(""), []);
  assert.deepEqual(repairPrices.parseKeys(true), []);
});
