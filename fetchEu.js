#!/usr/bin/env node
/**
 * EU eShop fetcher writing to catalog.sqlite.
 * Mirrors switch-games/fetch_eu.js: non-destructive union of today's fetch
 * with the prior master, plus first/last seen bookkeeping.
 */

const axios = require("axios");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const { sleep, pick, parseArgs } = require("./scrapeUtils");

async function safeGet(url, { params = {}, headers = {} } = {}, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await axios.get(url, { params, headers, timeout: 20000 });
    } catch (error) {
      if (attempt === retries - 1) throw error;
      const backoff = 500 * Math.pow(2, attempt);
      console.warn(`⚠️  EU request failed (attempt ${attempt + 1}). Retrying in ${backoff}ms`);
      await sleep(backoff);
    }
  }
}

function euKey(doc) {
  const value = doc?.nsuid_txt;
  const list = Array.isArray(value) ? value.map(String) : value ? [String(value)] : [];
  if (doc?.type === "GAME") {
    const preferred = list.find((id) => id.startsWith("7001"));
    if (preferred) return preferred;
  }
  return list[0] || null;
}

function normalizeTitleForSlug(text) {
  return (text || "")
    .replace(/[™®]/g, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/’/g, "'")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .toLowerCase();
}

// EU's listing response carries a short plain-text description
// (`product_catalog_description_s`, with `excerpt` as fallback). Normalize
// whitespace so the website can render it as one paragraph.
function euDescription(doc) {
  const raw = doc?.product_catalog_description_s || doc?.excerpt || "";
  return String(raw).replace(/\s+/g, " ").trim();
}

function mapDoc(doc) {
  const nsuid = euKey(doc) || "";
  const hasDiscount =
    typeof doc?.price_has_discount_b === "boolean" ? doc.price_has_discount_b : null;

  const platformName =
    Array.isArray(doc?.system_names_txt) && doc.system_names_txt.length > 0
      ? doc.system_names_txt[0]
      : Array.isArray(doc?.required_system_txt) && doc.required_system_txt.length > 0
        ? doc.required_system_txt[0]
        : "Nintendo Switch";

  const slugBase = normalizeTitleForSlug(doc?.title || "")
    .trim()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  let platformKey;
  if (platformName === "Nintendo Switch") platformKey = "switch";
  else if (platformName === "Nintendo Switch 2") platformKey = "switch-2";
  else platformKey = platformName.toLowerCase().replace(/\s+/g, "-");

  const urlKey = slugBase ? `${slugBase}-${platformKey}` : "";

  return {
    title: doc?.title || "",
    nsuid_eu: nsuid,
    url: doc?.url || "",
    urlKey,
    platform: platformName,
    genres: Array.isArray(doc?.pretty_game_categories_txt) ? doc.pretty_game_categories_txt : [],
    releaseDate:
      Array.isArray(doc?.dates_released_dts) && doc.dates_released_dts.length > 0
        ? doc.dates_released_dts[0]
        : "",
    imageSquare: doc?.image_url_sq_s || "",
    imageKey: doc?.image_url || "",
    description: euDescription(doc),
    publisher: doc?.publisher || "",
    dlcType: doc?.type || "",
    playerCount: doc?.players_to || "",
    productCode_eu:
      Array.isArray(doc?.product_code_txt) && doc.product_code_txt.length > 0
        ? doc.product_code_txt[0]
        : "",
    eu_on_sale: hasDiscount,
  };
}

async function fetchEUGamesOnSale({ locale = "en", limit = 50000, all = false } = {}) {
  console.log(`▶️ Starting EU games fetch...${all ? " (all-catalog)" : ""}`);
  const base = `http://search.nintendo-europe.com/${locale}/select`;
  const pageSize = 1000;
  const rateDelayMs = 600;
  const baseParams = {
    fq: all
      ? "(type:GAME OR type:DLC) AND nsuid_txt:*"
      : "(type:GAME OR type:DLC) AND price_has_discount_b:* AND nsuid_txt:*",
    q: "*",
    sort: "sorting_title asc",
    wt: "json",
  };

  const collected = new Map();
  let start = 0;
  let numFound = 0;

  do {
    const params = { ...baseParams, rows: pageSize, start, _t: Date.now() };
    const { data } = await safeGet(base, { params });
    const docs = data?.response?.docs || [];
    numFound = data?.response?.numFound ?? numFound;
    for (const doc of docs) {
      const key = euKey(doc);
      if (key && !collected.has(key)) collected.set(key, doc);
    }
    start += pageSize;
    await sleep(rateDelayMs);
  } while (start < numFound && collected.size < limit);

  const unique = Array.from(collected.values()).slice(0, limit).map(mapDoc);
  console.log(`▶️ Completed EU games fetch. Total unique: ${unique.length}`);
  return unique;
}

/** Non-destructive union of today's fetch with the prior master. */
function mergeEuRows(priorRows, fetchedRows, now) {
  const fetchedById = new Map();
  for (const row of fetchedRows) {
    if (row.nsuid_eu) fetchedById.set(row.nsuid_eu, row);
  }
  const existingById = new Map();
  for (const row of priorRows) {
    if (row && row.nsuid_eu) existingById.set(row.nsuid_eu, row);
  }

  const unionIds = new Set([...fetchedById.keys(), ...existingById.keys()]);
  const master = [];
  for (const id of unionIds) {
    const base = fetchedById.get(id) || {};
    const prior = existingById.get(id) || {};
    const merged = { ...prior };

    merged.title = pick(base.title, merged.title);
    merged.url = pick(base.url, merged.url);
    merged.urlKey = pick(base.urlKey, merged.urlKey);
    merged.platform = pick(base.platform, merged.platform);
    merged.genres =
      Array.isArray(base.genres) && base.genres.length
        ? base.genres
        : Array.isArray(merged.genres)
          ? merged.genres
          : [];
    merged.releaseDate = pick(base.releaseDate, merged.releaseDate);
    merged.imageSquare = pick(base.imageSquare, merged.imageSquare);
    merged.imageKey = pick(base.imageKey, merged.imageKey);
    merged.description = pick(base.description, merged.description);
    merged.publisher = pick(base.publisher, merged.publisher);
    merged.dlcType = pick(base.dlcType, merged.dlcType);
    merged.playerCount = pick(base.playerCount, merged.playerCount);
    merged.nsuid_eu = pick(base.nsuid_eu, merged.nsuid_eu);
    merged.productCode_eu = pick(base.productCode_eu, merged.productCode_eu);
    if (base.eu_on_sale != null) merged.eu_on_sale = base.eu_on_sale;

    merged.active_in_base = fetchedById.has(id);
    merged.first_seen_at = merged.first_seen_at || prior.first_seen_at || now;
    if (merged.active_in_base) {
      merged.last_seen_at = now;
      merged.last_checked_at = now;
    } else {
      merged.last_seen_at = merged.last_seen_at || now;
    }
    master.push(merged);
  }
  return { master, currentNsuids: new Set(fetchedById.keys()) };
}

async function run({ folder = ROOT, started = new Date().toISOString(), all = false } = {}) {
  const fetched = await fetchEUGamesOnSale({ all });
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "eu");
    const { master, currentNsuids } = mergeEuRows(prior, fetched, started);
    const result = catalogDb.saveRegionSnapshot(db, "eu", master, {
      started,
      generated: started,
      currentNsuids,
    });
    console.log(
      `✅ EU master=${result.saved} current=${result.freshSaved} active=${currentNsuids.size}`
    );
    return { ...result, active: currentNsuids.size };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  run({
    folder: args.folder ? require("path").resolve(args.folder) : ROOT,
    all: Boolean(args.all),
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { fetchEUGamesOnSale, mergeEuRows, euKey, euDescription, mapDoc, run };
