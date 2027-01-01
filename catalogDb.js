"use strict";

const { open, ensureColumn } = require("./db");
const { CATALOG } = require("./schema");

const REGIONS = ["us", "eu", "jp", "hk", "as", "kr"];
const NSUID_FIELD = {
  us: "nsuid_us",
  eu: "nsuid_eu",
  jp: "nsuid_jp",
  hk: "nsuid_hk",
  as: "nsuid_as",
  kr: "nsuid_kr",
};
const PRODUCT_CODE_FIELD = {
  us: "productCode_us",
  eu: "productCode_eu",
  jp: "productCode_jp",
  hk: "productCode_hk",
  as: "productCode_as",
  kr: "productCode_kr",
};
const STRIPPED_FIELDS = [
  "first_seen_at",
  "last_seen_at",
  "last_checked_at",
  "active_in_base",
];

function openCatalog(folder) {
  const db = open("catalog", CATALOG, folder);
  // Partial runs (newest-pages delta scrapes) postdate the `partial` column.
  ensureColumn(db, "runs", "partial", "INTEGER NOT NULL DEFAULT 0");
  return db;
}

function nsuidOf(region, row) {
  const field = NSUID_FIELD[region];
  const value = (field && row?.[field]) ?? row?.nsuid ?? null;
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function productCodeOf(region, row) {
  const field = PRODUCT_CODE_FIELD[region];
  const value = (field && row?.[field]) ?? row?.productCode ?? null;
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

function stripRecord(row) {
  const record = { ...row };
  for (const field of STRIPPED_FIELDS) delete record[field];
  return record;
}

const UPSERT_LISTING = `
INSERT INTO listings(
  region, nsuid, product_code, url_key, title, platform, ordinal,
  active_in_base, on_sale, record, first_seen, last_seen, last_checked, last_run_id
) VALUES (
  @region, @nsuid, @product_code, @url_key, @title, @platform, @ordinal,
  @active_in_base, @on_sale, @record, @first_seen, @last_seen, @last_checked, @last_run_id
)
ON CONFLICT(region, nsuid) DO UPDATE SET
  product_code = excluded.product_code,
  url_key = excluded.url_key,
  title = excluded.title,
  platform = excluded.platform,
  ordinal = excluded.ordinal,
  active_in_base = excluded.active_in_base,
  on_sale = excluded.on_sale,
  record = excluded.record,
  first_seen = excluded.first_seen,
  last_seen = excluded.last_seen,
  last_checked = excluded.last_checked,
  last_run_id = excluded.last_run_id
`;

/**
 * Explicit discount indicator supplied by a region fetcher, if any. Returns
 * null when the row has no explicit flag so callers can fall back to
 * `active_in_base` (legacy sale-scrape behaviour).
 */
function explicitOnSale(row) {
  if (row?.ph_on_sale != null) return row.ph_on_sale === true;
  if (row?.eu_on_sale != null) return row.eu_on_sale === true;
  if (row?.us_on_sale != null) return row.us_on_sale === true;
  if (row?.jp_on_sale != null) return row.jp_on_sale === true;
  if (row?.price_has_discount != null) return row.price_has_discount === true;
  if (row?.sale_flg != null) return String(row.sale_flg) === "1";
  return null;
}

/** Whether a row is currently discounted, preferring explicit flags. */
function resolveOnSale(row, activeInBase) {
  const explicit = explicitOnSale(row);
  return explicit != null ? explicit : activeInBase;
}

/**
 * Store a region's merged master listing and mark the rows present in the
 * latest fetch via `currentNsuids`. Mirrors the legacy MASTER/SNAPSHOT pair.
 *
 * `partial` marks a delta run (only the newest pages were scraped). Such a run
 * must not become the membership baseline: its `currentNsuids` cover a handful
 * of titles, so treating it as `latestCompleteRun` would drop every other
 * region row out of the on-sale membership gate.
 */
function saveRegionSnapshot(
  db,
  region,
  rows,
  { started, generated = started, currentNsuids = null, partial = false } = {}
) {
  if (!REGIONS.includes(region)) throw new Error(`Unknown region: ${region}`);
  if (!started) throw new Error("started timestamp is required");
  const run = db.transaction(() => {
    const runInfo = db
      .prepare(
        "INSERT INTO runs(region, started, generated, complete, item_count, partial) VALUES (?,?,?,0,NULL,?)"
      )
      .run(region, started, generated, partial ? 1 : 0);
    const runId = Number(runInfo.lastInsertRowid);
    const selectOld = db.prepare(
      "SELECT first_seen, last_seen, last_checked, last_run_id FROM listings WHERE region=? AND nsuid=?"
    );
    const upsert = db.prepare(UPSERT_LISTING);
    let saved = 0;
    let freshSaved = 0;
    let skipped = 0;

    rows.forEach((row, ordinal) => {
      const nsuid = nsuidOf(region, row);
      if (!nsuid) {
        skipped += 1;
        return;
      }
      const old = selectOld.get(region, nsuid);
      const fresh = currentNsuids ? currentNsuids.has(nsuid) : true;
      // The master record's flag is the source of truth for merging; the
      // current snapshot only records membership in the latest fetch.
      const activeInBase = row.active_in_base === true;
      const onSale = resolveOnSale(row, activeInBase);

      const firstSeen = row.first_seen_at || old?.first_seen || started;
      const lastSeen = row.last_seen_at || old?.last_seen || started;
      const lastChecked = row.last_checked_at || old?.last_checked || null;
      const lastRunId = fresh ? runId : (old?.last_run_id ?? null);

      upsert.run({
        region,
        nsuid,
        product_code: productCodeOf(region, row),
        url_key: row.urlKey ? String(row.urlKey).trim() : null,
        title: row.title != null ? String(row.title) : null,
        platform: row.platform != null ? String(row.platform) : null,
        ordinal,
        active_in_base: activeInBase ? 1 : 0,
        on_sale: onSale ? 1 : 0,
        record: JSON.stringify(stripRecord(row)),
        first_seen: firstSeen,
        last_seen: lastSeen,
        last_checked: lastChecked,
        last_run_id: lastRunId,
      });
      saved += 1;
      if (fresh) freshSaved += 1;
    });

    db.prepare("UPDATE runs SET complete=1, generated=?, item_count=? WHERE id=?").run(
      generated,
      currentNsuids ? freshSaved : saved,
      runId
    );
    return { runId, saved, freshSaved, skipped };
  });
  return run();
}

const SELECT_RECORDS = `
SELECT region, nsuid, product_code, url_key, title, platform, ordinal,
       active_in_base, on_sale, record, first_seen, last_seen, last_checked, last_run_id
FROM listings
`;

function hydrateRecord(row) {
  const record = JSON.parse(row.record);
  const nsuidField = NSUID_FIELD[row.region];
  const pcField = PRODUCT_CODE_FIELD[row.region];
  record.active_in_base = row.active_in_base === 1;
  if (row.first_seen != null) record.first_seen_at = row.first_seen;
  if (row.last_seen != null) record.last_seen_at = row.last_seen;
  if (row.last_checked != null) record.last_checked_at = row.last_checked;
  if (nsuidField && record[nsuidField] == null) record[nsuidField] = row.nsuid;
  if (pcField && record[pcField] == null && row.product_code != null) {
    record[pcField] = row.product_code;
  }
  if (record.urlKey == null && row.url_key != null) record.urlKey = row.url_key;
  return record;
}

function latestCompleteRun(db, region) {
  return db
    .prepare(
      "SELECT id, started, generated, complete, item_count FROM runs WHERE region=? AND complete=1 AND partial=0 ORDER BY id DESC LIMIT 1"
    )
    .get(region);
}

function normalizeMembershipNsuid(region, value) {
  let nsuid = String(value ?? "").trim();
  if (region === "jp" && nsuid.startsWith("D")) nsuid = nsuid.slice(1);
  return nsuid;
}

/**
 * NSUIDs the latest scraper runs determined to be on sale per region
 * (`last_run_id` membership with `on_sale = 1`). The website build uses this
 * instead of cached `sale_end` dates so a game stops showing prices as soon as
 * the scraper no longer lists it, even if the announced date has not passed.
 *
 * Membership starts at the latest complete run but also counts rows whose
 * `last_run_id` points at a newer partial (newest-pages) run: such a run
 * re-checks those rows' on-sale flag, and they are exactly the recently
 * released titles. Comparing `last_run_id` for equality with the complete run
 * alone dropped them from the gate until the next full scrape.
 */
function getLatestMembership(db) {
  const membership = {};
  for (const region of REGIONS) {
    const latest = latestCompleteRun(db, region);
    if (!latest) continue;
    const rows = db
      .prepare("SELECT nsuid FROM listings WHERE region=? AND last_run_id>=? AND on_sale=1")
      .all(region, latest.id);
    if (!rows.length) continue;
    membership[region] = new Set(
      rows.map((row) => normalizeMembershipNsuid(region, row.nsuid))
    );
  }
  return membership;
}

/** Return the region's master records in their original ordering. */
function getRegionRecords(db, region, { currentOnly = false } = {}) {
  if (currentOnly) {
    const latest = latestCompleteRun(db, region);
    if (!latest) return [];
    return db
      .prepare(`${SELECT_RECORDS} WHERE region=? AND last_run_id=? ORDER BY ordinal ASC, nsuid ASC`)
      .all(region, latest.id)
      .map(hydrateRecord);
  }
  return db
    .prepare(`${SELECT_RECORDS} WHERE region=? ORDER BY ordinal ASC, nsuid ASC`)
    .all(region)
    .map(hydrateRecord);
}

function countListings(db, region) {
  const row = db
    .prepare("SELECT count(*) AS total, sum(active_in_base) AS active FROM listings WHERE region=?")
    .get(region);
  return { total: row.total, active: row.active || 0 };
}

/** Update master records in place without creating a new run (enrichment progress). */
function updateListingRecords(db, region, rows) {
  if (!REGIONS.includes(region)) throw new Error(`Unknown region: ${region}`);
  const update = db.prepare(
    `UPDATE listings SET product_code=@product_code, url_key=@url_key, title=@title,
       platform=@platform, record=@record
     WHERE region=@region AND nsuid=@nsuid`
  );
  const run = db.transaction(() => {
    let updated = 0;
    for (const row of rows || []) {
      const nsuid = nsuidOf(region, row);
      if (!nsuid) continue;
      const info = update.run({
        region,
        nsuid,
        product_code: productCodeOf(region, row),
        url_key: row.urlKey ? String(row.urlKey).trim() : null,
        title: row.title != null ? String(row.title) : null,
        platform: row.platform != null ? String(row.platform) : null,
        record: JSON.stringify(stripRecord(row)),
      });
      updated += info.changes;
    }
    return updated;
  });
  return run();
}

function getListing(db, region, nsuid) {
  const row = db
    .prepare(`${SELECT_RECORDS} WHERE region=? AND nsuid=?`)
    .get(region, String(nsuid).trim());
  return row ? hydrateRecord(row) : null;
}

function saveCheckpoint(db, region, { runId, started, state }) {
  db.prepare(
    `INSERT INTO checkpoint(region, run_id, started, state, updated) VALUES (?,?,?,?,?)
     ON CONFLICT(region) DO UPDATE SET run_id=excluded.run_id, started=excluded.started,
       state=excluded.state, updated=excluded.updated`
  ).run(region, runId, started, JSON.stringify(state), new Date().toISOString());
}

function getCheckpoint(db, region) {
  const row = db.prepare("SELECT run_id, started, state, updated FROM checkpoint WHERE region=?").get(region);
  if (!row) return null;
  return { runId: row.run_id, started: row.started, state: JSON.parse(row.state), updated: row.updated };
}

function clearCheckpoint(db, region) {
  db.prepare("DELETE FROM checkpoint WHERE region=?").run(region);
}

// Internal shared helpers for the probe/catalog counter tables. The table
// names are internal constants (never user input).
function readTotals(db, table) {
  const rows = db.prepare(`SELECT region, count, source, checked_at FROM ${table}`).all();
  const out = {};
  for (const row of rows) {
    out[row.region] = {
      count: row.count,
      source: row.source || "",
      checkedAt: row.checked_at,
    };
  }
  return out;
}

function writeTotals(db, table, entries, checkedAt) {
  const stmt = db.prepare(
    `INSERT INTO ${table}(region, count, source, checked_at) VALUES (?,?,?,?)
     ON CONFLICT(region) DO UPDATE SET count=excluded.count, source=excluded.source,
       checked_at=excluded.checked_at`
  );
  const tx = db.transaction((items) => {
    let saved = 0;
    for (const entry of items || []) {
      if (entry?.count == null || entry.error) continue;
      stmt.run(entry.region, entry.count, entry.source || "", checkedAt);
      saved += 1;
    }
    return saved;
  });
  return tx(entries);
}

function appendHistoryRows(db, table, entries, checkedAt) {
  const stmt = db.prepare(
    `INSERT INTO ${table}(region, count, previous_count, source, checked_at) VALUES (?,?,?,?,?)
     ON CONFLICT(region, checked_at) DO UPDATE SET count=excluded.count,
       previous_count=excluded.previous_count, source=excluded.source`
  );
  const tx = db.transaction((items) => {
    let saved = 0;
    for (const entry of items || []) {
      if (entry?.count == null || entry.previous == null || entry.previous === entry.count) continue;
      stmt.run(entry.region, entry.count, entry.previous, entry.source || "", checkedAt);
      saved += 1;
    }
    return saved;
  });
  return tx(entries);
}

function readHistory(db, table, { region = null, limit = 50 } = {}) {
  const rows = region
    ? db
        .prepare(
          `SELECT region, count, previous_count, source, checked_at FROM ${table}
           WHERE region=? ORDER BY checked_at DESC LIMIT ?`
        )
        .all(region, limit)
    : db
        .prepare(
          `SELECT region, count, previous_count, source, checked_at FROM ${table}
           ORDER BY checked_at DESC LIMIT ?`
        )
        .all(limit);
  return rows.map((row) => ({
    region: row.region,
    count: row.count,
    previous: row.previous_count,
    delta: row.count - row.previous_count,
    source: row.source || "",
    checkedAt: row.checked_at,
  }));
}

/** Last cheap-probe sale totals per region (baseline for probeTotals.js). */
function getProbeTotals(db) {
  return readTotals(db, "probe_totals");
}

/** Store the probe totals that succeeded (entries with a numeric count). */
function saveProbeTotals(db, entries, checkedAt = new Date().toISOString()) {
  return writeTotals(db, "probe_totals", entries, checkedAt);
}

/** Append count transitions (only rows where the count actually changed). */
function appendProbeHistory(db, entries, checkedAt = new Date().toISOString()) {
  return appendHistoryRows(db, "probe_history", entries, checkedAt);
}

/** Newest-first probe change history, optionally limited to one region. */
function getProbeHistory(db, options = {}) {
  return readHistory(db, "probe_history", options);
}

/** Last full-catalog totals per region (new-game probe baseline). */
function getCatalogTotals(db) {
  return readTotals(db, "catalog_totals");
}

/** Store the full-catalog totals that succeeded. */
function saveCatalogTotals(db, entries, checkedAt = new Date().toISOString()) {
  return writeTotals(db, "catalog_totals", entries, checkedAt);
}

/** Append full-catalog count transitions (new games/removals). */
function appendCatalogHistory(db, entries, checkedAt = new Date().toISOString()) {
  return appendHistoryRows(db, "catalog_history", entries, checkedAt);
}

/** Newest-first full-catalog change history, optionally limited to one region. */
function getCatalogHistory(db, options = {}) {
  return readHistory(db, "catalog_history", options);
}

/** Append one executed refresh (trigger, changed regions, scrapers, price groups). */
function appendRefreshLog(db, entry) {
  const info = db
    .prepare(
      `INSERT INTO refresh_log(started, trigger, region_group, changed, scrapers, price_groups)
       VALUES (@started, @trigger, @region_group, @changed, @scrapers, @price_groups)`
    )
    .run({
      started: entry?.started || new Date().toISOString(),
      trigger: entry?.trigger || "scheduled",
      region_group: entry?.regionGroup || "all",
      changed: entry?.changed || "",
      scrapers: entry?.scrapers || "",
      price_groups: entry?.priceGroups || "",
    });
  return Number(info.lastInsertRowid);
}

/** Newest-first refresh log, optionally filtered by trigger. */
function getRefreshLog(db, { limit = 50, trigger = null } = {}) {
  const rows = trigger
    ? db
        .prepare(
          `SELECT id, started, trigger, region_group, changed, scrapers, price_groups
           FROM refresh_log WHERE trigger=? ORDER BY started DESC, id DESC LIMIT ?`
        )
        .all(trigger, limit)
    : db
        .prepare(
          `SELECT id, started, trigger, region_group, changed, scrapers, price_groups
           FROM refresh_log ORDER BY started DESC, id DESC LIMIT ?`
        )
        .all(limit);
  return rows.map((row) => ({
    id: row.id,
    started: row.started,
    trigger: row.trigger,
    regionGroup: row.region_group,
    changed: row.changed,
    scrapers: row.scrapers,
    priceGroups: row.price_groups,
  }));
}

/** Persist a region's on-sale NSUID set (used as the "before" baseline for EU). */
function saveOnSaleSet(db, region, nsuids, checkedAt = new Date().toISOString()) {
  db.prepare(
    `INSERT INTO on_sale_sets(region, nsuids, checked_at) VALUES (?,?,?)
     ON CONFLICT(region) DO UPDATE SET nsuids=excluded.nsuids, checked_at=excluded.checked_at`
  ).run(region, JSON.stringify(Array.from(nsuids || [], String)), checkedAt);
}

/** Stored on-sale NSUID set for a region, or null when none was saved yet. */
function getOnSaleSet(db, region) {
  const row = db.prepare("SELECT nsuids, checked_at FROM on_sale_sets WHERE region=?").get(region);
  if (!row) return null;
  try {
    const list = JSON.parse(row.nsuids);
    if (!Array.isArray(list)) return null;
    return { nsuids: list.map(String), checkedAt: row.checked_at };
  } catch {
    return null;
  }
}

module.exports = {
  REGIONS,
  NSUID_FIELD,
  PRODUCT_CODE_FIELD,
  explicitOnSale,
  resolveOnSale,
  openCatalog,
  nsuidOf,
  productCodeOf,
  saveRegionSnapshot,
  updateListingRecords,
  getListing,
  getRegionRecords,
  latestCompleteRun,
  getLatestMembership,
  normalizeMembershipNsuid,
  countListings,
  saveCheckpoint,
  getCheckpoint,
  clearCheckpoint,
  getProbeTotals,
  saveProbeTotals,
  appendProbeHistory,
  getProbeHistory,
  getCatalogTotals,
  saveCatalogTotals,
  appendCatalogHistory,
  getCatalogHistory,
  appendRefreshLog,
  getRefreshLog,
  saveOnSaleSet,
  getOnSaleSet,
};
