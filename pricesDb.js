"use strict";

const { open, ensureColumn } = require("./db");
const { PRICES } = require("./schema");
const { entryKey } = require("./slug");

function openPrices(folder) {
  const db = open("prices", PRICES, folder);
  ensureColumn(db, "prices", "sales_status", "TEXT");
  ensureColumn(db, "prices", "nsuid", "TEXT");
  return db;
}

function priceFromRow(row) {
  // Legacy price objects always carry all six keys, using null for absent values.
  const price = {
    regular: row.regular,
    regular_currency: row.regular_currency,
    sale: row.sale,
    sale_currency: row.sale_currency,
    sale_start: row.sale_start,
    sale_end: row.sale_end,
  };
  if (row.sales_status != null) price.sales_status = row.sales_status;
  return price;
}

/** Reconstruct the legacy `[{key, prices}]` cache shape. */
function loadPrices(db) {
  const byKey = new Map();
  for (const row of db.prepare("SELECT * FROM prices ORDER BY key, country").all()) {
    let entry = byKey.get(row.key);
    if (!entry) {
      entry = { key: row.key, prices: {} };
      byKey.set(row.key, entry);
    }
    entry.prices[row.country] = priceFromRow(row);
  }
  return Array.from(byKey.values());
}

function toEntries(entries) {
  if (Array.isArray(entries)) return entries;
  return Array.from(entries || [], ([key, prices]) => ({ key, prices }));
}

/**
 * Replace the current price cache with this run's active entries.
 * `sources` optionally maps key -> country -> NSUID that produced the price so
 * later runs can drop cached prices when the merge remaps the title's NSUID.
 */
function replacePrices(db, entries, checkedAt = new Date().toISOString(), sources = null) {
  const list = toEntries(entries);
  const insert = db.prepare(
    `INSERT INTO prices(key, country, regular, regular_currency, sale, sale_currency,
       sale_start, sale_end, sales_status, nsuid, checked_at)
     VALUES (@key, @country, @regular, @regular_currency, @sale, @sale_currency,
       @sale_start, @sale_end, @sales_status, @nsuid, @checked_at)`
  );
  const sourceFor = (key, country) => {
    if (!sources) return null;
    const byCountry = sources instanceof Map ? sources.get(key) : sources[key];
    const value = byCountry?.[country];
    if (value == null) return null;
    const text = String(value).trim();
    return text || null;
  };
  const run = db.transaction(() => {
    db.prepare("DELETE FROM prices").run();
    let rows = 0;
    for (const entry of list) {
      const key = String(entry?.key || entryKey(entry) || "").trim();
      if (!key) continue;
      for (const [country, raw] of Object.entries(entry.prices || {})) {
        if (!raw || typeof raw !== "object") continue;
        insert.run({
          key,
          country,
          regular: raw.regular != null ? String(raw.regular) : null,
          regular_currency: raw.regular_currency != null ? String(raw.regular_currency) : null,
          sale: raw.sale != null ? String(raw.sale) : null,
          sale_currency: raw.sale_currency != null ? String(raw.sale_currency) : null,
          sale_start: raw.sale_start != null ? String(raw.sale_start) : null,
          sale_end: raw.sale_end != null ? String(raw.sale_end) : null,
          sales_status: raw.sales_status != null ? String(raw.sales_status) : null,
          nsuid: sourceFor(key, country),
          checked_at: checkedAt,
        });
        rows += 1;
      }
    }
    return rows;
  });
  return run();
}

/** Map key -> country -> NSUID recorded with the current price cache rows. */
function loadPriceSources(db) {
  const map = new Map();
  for (const row of db.prepare("SELECT key, country, nsuid FROM prices").all()) {
    if (!row.nsuid) continue;
    let byCountry = map.get(row.key);
    if (!byCountry) {
      byCountry = {};
      map.set(row.key, byCountry);
    }
    byCountry[row.country] = row.nsuid;
  }
  return map;
}

/** Append/refresh offer history without discarding older observations. */
function recordOffers(db, entries, observedAt = new Date().toISOString()) {
  const list = toEntries(entries);
  const insert = db.prepare(
    `INSERT INTO offers(key, country, sale, regular, currency, sale_end, first_seen, last_seen)
     VALUES (@key, @country, @sale, @regular, @currency, @sale_end, @first_seen, @last_seen)
     ON CONFLICT(key, country, sale, sale_end) DO UPDATE SET
       regular = coalesce(offers.regular, excluded.regular),
       currency = coalesce(offers.currency, excluded.currency),
       last_seen = CASE WHEN excluded.last_seen > offers.last_seen
                        THEN excluded.last_seen ELSE offers.last_seen END`
  );
  const run = db.transaction(() => {
    let rows = 0;
    for (const entry of list) {
      const key = String(entry?.key || entryKey(entry) || "").trim();
      if (!key) continue;
      for (const [country, raw] of Object.entries(entry.prices || {})) {
        if (!raw || typeof raw !== "object") continue;
        if (raw.sale == null || String(raw.sale).trim() === "") continue;
        if (!Number.isFinite(Number(raw.sale))) continue;
        insert.run({
          key,
          country,
          sale: String(raw.sale),
          regular: raw.regular != null ? String(raw.regular) : null,
          currency: raw.sale_currency || raw.regular_currency || null,
          sale_end: raw.sale_end != null ? String(raw.sale_end) : "",
          first_seen: observedAt,
          last_seen: observedAt,
        });
        rows += 1;
      }
    }
    return rows;
  });
  return run();
}

function countOffers(db) {
  return db.prepare("SELECT count(*) AS total FROM offers").get().total;
}

module.exports = {
  openPrices,
  loadPrices,
  loadPriceSources,
  replacePrices,
  recordOffers,
  countOffers,
};
