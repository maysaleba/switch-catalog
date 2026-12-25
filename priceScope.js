#!/usr/bin/env node
"use strict";
/**
 * Delta price scope for probe-triggered refreshes.
 *
 * The probe only tells us a region's sale count changed, not which titles.
 * To price only the titles that newly appeared in the on-sale set, we compare
 * the region's on-sale NSUID set before and after the scrape:
 *
 *   snapshot  --regions us,eu --output before.json   (run before scrapers)
 *   diff      --before before.json --regions us,eu --output scope.json
 *
 * Sources per region:
 *   us, jp, hk, as  latest completed scraper membership (`on_sale=1` NSUIDs)
 *   eu              stored set in `catalog.sqlite` (`on_sale_sets` table), seeded
 *                   by `remember` after scheduled refreshes and updated by `diff`
 *                   (the EU scraper keeps the broader `:*` filter, so its
 *                   membership is the full EU catalog and cannot be used, and a
 *                   live query at snapshot time would already include the change)
 *
 * The scope file lists the added NSUIDs; getPrices.js --scope matches any
 * NSUID of an entry, so every applicable country of an added title is priced
 * from all price groups.
 *
 * Run: node priceScope.js snapshot --regions us,eu --output before.json
 *      node priceScope.js diff --before before.json --regions us,eu --output scope.json
 *      node priceScope.js remember --regions eu
 */

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { ROOT, FILES, close } = require("./db");
const catalogDb = require("./catalogDb");
const { sleep, parseArgs } = require("./scrapeUtils");

const EU_URL = "http://search.nintendo-europe.com/en/select";
// `price_has_discount_b:*` matches true and false; the on-sale set is :true.
const EU_SALE_FQ =
  "(type:GAME OR type:DLC) AND price_has_discount_b:true AND nsuid_txt:*";
const EU_PAGE_SIZE = 1000;
const EU_PAGE_DELAY_MS = 600;

const KNOWN_REGIONS = ["eu", "us", "as", "jp", "hk", "kr"];
const MEMBERSHIP_REGIONS = ["us", "as", "jp", "hk", "kr"];

function normalizeNsuid(value) {
  let text = String(value ?? "").trim();
  if (/^D\d/.test(text)) text = text.slice(1);
  return text;
}

function pickEuKey(doc) {
  const value = doc?.nsuid_txt;
  const list = Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
  if (doc?.type === "GAME") {
    const preferred = list.find((id) => id.startsWith("7001"));
    if (preferred) return preferred;
  }
  return list[0] || null;
}

function parseRegions(value) {
  if (!value || value === true) return null;
  return String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/** Region -> sorted on-sale NSUID list from a catalog membership snapshot (EU excluded). */
function setsFromMembership(membership, regions) {
  const sets = {};
  for (const region of regions || []) {
    if (!MEMBERSHIP_REGIONS.includes(region)) continue;
    const set = membership?.[region];
    if (!set) {
      sets[region] = [];
      continue;
    }
    sets[region] = Array.from(set, normalizeNsuid).filter(Boolean).sort();
  }
  return sets;
}

async function defaultGetEuPage(params) {
  const { data } = await axios.get(EU_URL, { params, timeout: 20000 });
  return { data };
}

/** Fetch the current EU discounted NSUID list from the Solr listing API. */
async function fetchEuSaleNsuids({
  getPage = defaultGetEuPage,
  pageSize = EU_PAGE_SIZE,
  delayMs = EU_PAGE_DELAY_MS,
  log = () => {},
} = {}) {
  const ids = new Set();
  let start = 0;
  let numFound = 0;
  do {
    const { data } = await getPage({
      fq: EU_SALE_FQ,
      q: "*",
      wt: "json",
      rows: pageSize,
      start,
      fl: "nsuid_txt,type",
    });
    const docs = data?.response?.docs || [];
    numFound = Number(data?.response?.numFound ?? numFound) || 0;
    for (const doc of docs) {
      const key = pickEuKey(doc);
      if (key) ids.add(normalizeNsuid(key));
    }
    start += pageSize;
    if (delayMs > 0 && start < numFound) await sleep(delayMs);
  } while (start < numFound);
  log(`EU on-sale NSUIDs: ${ids.size} (numFound ${numFound})`);
  return Array.from(ids).sort();
}

function readMembership(folder) {
  if (!fs.existsSync(path.join(folder, FILES.catalog))) return {};
  const db = catalogDb.openCatalog(folder);
  try {
    return catalogDb.getLatestMembership(db);
  } finally {
    close(db);
  }
}

/** Current on-sale NSUID sets for the requested regions. */
async function regionOnSaleSets({
  membership = {},
  regions = KNOWN_REGIONS,
  fetchEu = fetchEuSaleNsuids,
  log = () => {},
} = {}) {
  const selected = (regions || []).filter((region) => KNOWN_REGIONS.includes(region));
  const sets = setsFromMembership(membership, selected);
  if (selected.includes("eu")) {
    sets.eu = await fetchEu({ log });
  }
  return sets;
}

/** Regions whose on-sale set is persisted in catalog.sqlite (EU membership is unusable). */
const STORED_SET_REGIONS = ["eu"];

function readStoredSets(folder, regions) {
  const out = {};
  if (!fs.existsSync(path.join(folder, FILES.catalog))) return out;
  const db = catalogDb.openCatalog(folder);
  try {
    for (const region of regions || []) {
      if (!STORED_SET_REGIONS.includes(region)) continue;
      const entry = catalogDb.getOnSaleSet(db, region);
      if (entry && Array.isArray(entry.nsuids)) {
        out[region] = entry.nsuids.map(normalizeNsuid).filter(Boolean).sort();
      }
    }
  } finally {
    close(db);
  }
  return out;
}

function writeStoredSets(folder, sets, checkedAt = new Date().toISOString()) {
  const entries = Object.entries(sets || {}).filter(([region]) =>
    STORED_SET_REGIONS.includes(region)
  );
  if (!entries.length) return 0;
  const db = catalogDb.openCatalog(folder);
  try {
    for (const [region, nsuids] of entries) {
      catalogDb.saveOnSaleSet(db, region, nsuids, checkedAt);
    }
    return entries.length;
  } finally {
    close(db);
  }
}

/** Added NSUIDs (after - before) per region, flattened for getPrices --scope. */
function diffAdded(before, after, regions) {
  const added = {};
  const nsuids = new Set();
  for (const region of regions || []) {
    const prev = new Set((before?.[region] || []).map(normalizeNsuid).filter(Boolean));
    const next = (after?.[region] || []).map(normalizeNsuid).filter(Boolean);
    const fresh = [];
    for (const id of next) {
      if (!prev.has(id)) {
        fresh.push(id);
        nsuids.add(id);
      }
    }
    added[region] = fresh.sort();
  }
  return { added, nsuids: Array.from(nsuids).sort() };
}

function readBefore(file) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(file), "utf8"));
  if (raw && typeof raw === "object" && raw.sets && typeof raw.sets === "object") return raw.sets;
  if (raw && typeof raw === "object") return raw;
  return {};
}

/** Resolve titles for added NSUIDs from catalog.sqlite (JP rows may keep a D prefix). */
function lookupAddedTitles(folder, added, regions, limit = 100) {
  const out = {};
  if (!fs.existsSync(path.join(folder, FILES.catalog))) return out;
  const db = catalogDb.openCatalog(folder);
  try {
    const stmt = db.prepare(
      "SELECT title FROM listings WHERE region=? AND (nsuid=? OR nsuid=?) LIMIT 1"
    );
    for (const region of regions || []) {
      out[region] = new Map();
      const ids = (added?.[region] || []).slice(0, limit);
      for (const id of ids) {
        const row = stmt.get(region, id, `D${id}`);
        if (row?.title) out[region].set(id, row.title);
      }
    }
  } finally {
    close(db);
  }
  return out;
}

async function snapshot({ folder = ROOT, regions = KNOWN_REGIONS, output } = {}) {
  const selected = (regions || []).filter((region) => KNOWN_REGIONS.includes(region));
  if (!selected.length) throw new Error("No known regions selected");
  const sets = setsFromMembership(readMembership(folder), selected);
  const stored = readStoredSets(folder, selected);
  for (const region of selected) {
    if (!STORED_SET_REGIONS.includes(region)) continue;
    if (!stored[region]) {
      throw new Error(
        `No stored ${region.toUpperCase()} on-sale set; run priceScope.js remember --regions ${region} after a refresh`
      );
    }
    sets[region] = stored[region];
  }
  const payload = { generatedAt: new Date().toISOString(), regions: selected, sets };
  if (output) {
    fs.writeFileSync(path.resolve(output), JSON.stringify(payload));
    console.log(
      `Saved pre-scrape on-sale snapshot to ${output} ` +
        `(${Object.entries(sets).map(([region, ids]) => `${region}=${ids.length}`).join(", ")})`
    );
  } else {
    console.log(JSON.stringify(payload));
  }
  return payload;
}

/**
 * Seed/refresh the persisted on-sale sets (EU) from a live query. Called after
 * scheduled refreshes so the next probe refresh has a "before" baseline.
 */
async function remember({
  folder = ROOT,
  regions = STORED_SET_REGIONS,
  fetchEu = fetchEuSaleNsuids,
  log = () => {},
} = {}) {
  const selected = (regions || []).filter((region) => STORED_SET_REGIONS.includes(region));
  if (!selected.length) {
    console.log("Nothing to remember for the selected regions");
    return {};
  }
  const sets = {};
  if (selected.includes("eu")) sets.eu = await fetchEu({ log });
  writeStoredSets(folder, sets);
  console.log(
    `Remembered on-sale sets: ${Object.entries(sets)
      .map(([region, ids]) => `${region}=${ids.length}`)
      .join(", ")}`
  );
  return sets;
}

async function diff({
  folder = ROOT,
  regions = KNOWN_REGIONS,
  beforeFile,
  output,
  fetchEu = fetchEuSaleNsuids,
} = {}) {
  const selected = (regions || []).filter((region) => KNOWN_REGIONS.includes(region));
  if (!selected.length) throw new Error("No known regions selected");
  if (!beforeFile) throw new Error("--before file is required");
  const before = readBefore(beforeFile);
  const after = await regionOnSaleSets({
    membership: readMembership(folder),
    regions: selected,
    fetchEu,
    log: (message) => console.error(message),
  });
  // Diff computes the post-scrape live sets (including EU); remember them so
  // the next snapshot starts from this state.
  writeStoredSets(folder, after);
  const { added, nsuids } = diffAdded(before, after, selected);
  const payload = {
    generatedAt: new Date().toISOString(),
    regions: selected,
    added,
    nsuids,
  };
  if (output) {
    fs.writeFileSync(path.resolve(output), JSON.stringify(payload));
  }
  const summary = selected
    .map((region) => {
      const prev = (before[region] || []).length;
      const next = (after[region] || []).length;
      return `${region}: before=${prev} after=${next} added=${added[region].length}`;
    })
    .join("; ");
  console.log(`Delta price scope (${nsuids.length} added NSUIDs): ${summary}`);
  const titles = lookupAddedTitles(folder, added, selected);
  let printed = 0;
  const maxPrinted = 100;
  for (const region of selected) {
    for (const id of added[region] || []) {
      if (printed >= maxPrinted) break;
      const title = titles[region]?.get(id);
      console.log(`  added ${region}: ${id}${title ? ` - ${title}` : ""}`);
      printed += 1;
    }
  }
  if (nsuids.length > printed) {
    console.log(`  ... and ${nsuids.length - printed} more added NSUIDs (see scope JSON)`);
  }
  if (!output) console.log(JSON.stringify(payload));
  return payload;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const action = args._?.[0];
  const folder = args.folder ? path.resolve(args.folder) : ROOT;
  const regions = parseRegions(args.regions) || KNOWN_REGIONS;
  if (action === "snapshot") {
    await snapshot({ folder, regions, output: args.output });
    return;
  }
  if (action === "remember") {
    await remember({
      folder,
      regions,
      log: (message) => console.error(message),
    });
    return;
  }
  if (action === "diff") {
    await diff({ folder, regions, beforeFile: args.before, output: args.output });
    return;
  }
  console.error(
    "Usage: node priceScope.js snapshot --regions us,eu --output before.json\n" +
      "       node priceScope.js diff --before before.json --regions us,eu --output scope.json\n" +
      "       node priceScope.js remember --regions eu"
  );
  process.exit(1);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`priceScope failed: ${error?.stack || error}`);
    process.exit(1);
  });
}

module.exports = {
  EU_URL,
  EU_SALE_FQ,
  KNOWN_REGIONS,
  MEMBERSHIP_REGIONS,
  STORED_SET_REGIONS,
  normalizeNsuid,
  pickEuKey,
  parseRegions,
  setsFromMembership,
  fetchEuSaleNsuids,
  readMembership,
  readStoredSets,
  writeStoredSets,
  regionOnSaleSets,
  diffAdded,
  readBefore,
  lookupAddedTitles,
  snapshot,
  remember,
  diff,
  main,
};
