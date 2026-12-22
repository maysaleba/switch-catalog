"use strict";

const { open } = require("./db");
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
  return open("catalog", CATALOG, folder);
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
 * Store a region's merged master listing and mark the rows present in the
 * latest fetch via `currentNsuids`. Mirrors the legacy MASTER/SNAPSHOT pair.
 */
function saveRegionSnapshot(db, region, rows, { started, generated = started, currentNsuids = null } = {}) {
  if (!REGIONS.includes(region)) throw new Error(`Unknown region: ${region}`);
  if (!started) throw new Error("started timestamp is required");
  const run = db.transaction(() => {
    const runInfo = db
      .prepare("INSERT INTO runs(region, started, generated, complete, item_count) VALUES (?,?,?,0,NULL)")
      .run(region, started, generated);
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
      const onSale =
        row.ph_on_sale != null
          ? row.ph_on_sale === true
          : row.sale_flg != null
            ? String(row.sale_flg) === "1"
            : activeInBase;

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
    .prepare("SELECT id, started, generated, complete, item_count FROM runs WHERE region=? AND complete=1 ORDER BY id DESC LIMIT 1")
    .get(region);
}

function normalizeMembershipNsuid(region, value) {
  let nsuid = String(value ?? "").trim();
  if (region === "jp" && nsuid.startsWith("D")) nsuid = nsuid.slice(1);
  return nsuid;
}

/**
 * NSUIDs the latest completed scraper run determined to be on sale per region
 * (`last_run_id` membership with `on_sale = 1`). The website build uses this
 * instead of cached `sale_end` dates so a game stops showing prices as soon as
 * the scraper no longer lists it, even if the announced date has not passed.
 */
function getLatestMembership(db) {
  const membership = {};
  for (const region of REGIONS) {
    const latest = latestCompleteRun(db, region);
    if (!latest) continue;
    const rows = db
      .prepare("SELECT nsuid FROM listings WHERE region=? AND last_run_id=? AND on_sale=1")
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

module.exports = {
  REGIONS,
  NSUID_FIELD,
  PRODUCT_CODE_FIELD,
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
};
