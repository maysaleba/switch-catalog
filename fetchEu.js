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

// Full-catalog filter (games + DLC in any price state) and the newest-first
// sort used by the delta mode: new titles land at the top of this listing, so a
// catalog change only needs the first page(s).
const EU_CATALOG_FQ = "(type:GAME OR type:DLC) AND nsuid_txt:*";
const EU_SALE_FQ = "(type:GAME OR type:DLC) AND price_has_discount_b:* AND nsuid_txt:*";
const EU_SORT_TITLE = "sorting_title asc";
const EU_SORT_NEWEST = "dates_released_dts desc";
const EU_PAGE_SIZE = 1000;
const EU_NEW_MAX_PAGES = 5;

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

function euQueryParams({ all = false, newest = false } = {}) {
  return {
    fq: all || newest ? EU_CATALOG_FQ : EU_SALE_FQ,
    q: "*",
    sort: newest ? EU_SORT_NEWEST : EU_SORT_TITLE,
    wt: "json",
  };
}

async function fetchEUGamesOnSale({ locale = "en", limit = 50000, all = false } = {}) {
  console.log(`▶️ Starting EU games fetch...${all ? " (all-catalog)" : ""}`);
  const base = `http://search.nintendo-europe.com/${locale}/select`;
  const pageSize = EU_PAGE_SIZE;
  const rateDelayMs = 600;
  const baseParams = euQueryParams({ all });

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

/**
 * Delta fetch for newly listed titles: the catalog sorted by release date
 * descending puts the new listings first, so the loop stops as soon as a page
 * adds nothing new (or once `expectNew` NSUIDs were found). A typical catalog
 * change costs 1-2 requests instead of the ~32 a full scan needs. `run()` falls
 * back to the full scan when the probe reported growth but this pass found
 * nothing new at all (a back-catalog title with an old release date).
 */
async function fetchEUNewGames({
  locale = "en",
  knownIds = new Set(),
  maxPages = EU_NEW_MAX_PAGES,
  expectNew = 0,
  limit = 50000,
} = {}) {
  console.log("▶️ Starting EU newest-titles fetch (release date desc)...");
  const base = `http://search.nintendo-europe.com/${locale}/select`;
  const rateDelayMs = 600;
  const baseParams = euQueryParams({ newest: true });
  const collected = new Map();
  let start = 0;
  let pages = 0;
  let foundNew = 0;

  while (pages < Math.max(1, maxPages)) {
    const params = { ...baseParams, rows: EU_PAGE_SIZE, start, _t: Date.now() };
    const { data } = await safeGet(base, { params });
    const docs = data?.response?.docs || [];
    const numFound = data?.response?.numFound ?? 0;
    pages += 1;
    let fresh = 0;
    for (const doc of docs) {
      const key = euKey(doc);
      if (!key || collected.has(key)) continue;
      collected.set(key, doc);
      if (!knownIds.has(key)) fresh += 1;
    }
    foundNew += fresh;
    console.log(
      `EU newest page ${pages}: ${docs.length} docs, +${fresh} new (found ${foundNew}/${expectNew || "?"})`
    );
    start += EU_PAGE_SIZE;
    if (!docs.length || fresh === 0) break;
    if (expectNew > 0 && foundNew >= expectNew) break;
    if (start >= numFound) break;
    await sleep(rateDelayMs);
  }

  const items = Array.from(collected.values()).slice(0, limit).map(mapDoc);
  console.log(`✅ EU newest-titles fetch: pages=${pages} items=${items.length} new=${foundNew}`);
  return { items, pages, foundNew };
}

/**
 * Non-destructive union of today's fetch with the prior master. A partial
 * (newest-pages) fetch only re-sees the newest listings, so rows it did not
 * fetch keep their previous `active_in_base` instead of being marked gone.
 */
function mergeEuRows(priorRows, fetchedRows, now, { partial = false } = {}) {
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

    merged.active_in_base = fetchedById.has(id) || (partial && prior.active_in_base === true);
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

async function run({
  folder = ROOT,
  started = new Date().toISOString(),
  all = false,
  newest = false,
  maxPages = EU_NEW_MAX_PAGES,
  expectNew = 0,
} = {}) {
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "eu");
    let fetched;
    let partial = false;
    if (newest) {
      const knownIds = new Set(prior.map((row) => row.nsuid_eu).filter(Boolean));
      const delta = await fetchEUNewGames({ knownIds, maxPages, expectNew });
      fetched = delta.items;
      partial = true;
      if (expectNew > 0 && delta.foundNew === 0) {
        console.warn(
          `⚠️ EU newest-titles pass found nothing new (probe delta ${expectNew}); falling back to the full catalog scan`
        );
        fetched = await fetchEUGamesOnSale({ all: true });
        partial = false;
      }
    } else {
      fetched = await fetchEUGamesOnSale({ all });
    }
    const { master, currentNsuids } = mergeEuRows(prior, fetched, started, { partial });
    const result = catalogDb.saveRegionSnapshot(db, "eu", master, {
      started,
      generated: started,
      currentNsuids,
      partial,
    });
    console.log(
      `✅ EU master=${result.saved} current=${result.freshSaved} active=${currentNsuids.size}${partial ? " (partial)" : ""}`
    );
    return { ...result, active: currentNsuids.size, partial };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  run({
    folder: args.folder ? require("path").resolve(args.folder) : ROOT,
    all: Boolean(args.all),
    newest: Boolean(args.new),
    maxPages: args["max-pages"] ? Number(args["max-pages"]) : EU_NEW_MAX_PAGES,
    expectNew: args["expect-new"] ? Number(args["expect-new"]) : 0,
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  EU_CATALOG_FQ,
  EU_SALE_FQ,
  EU_SORT_NEWEST,
  EU_NEW_MAX_PAGES,
  euQueryParams,
  fetchEUGamesOnSale,
  fetchEUNewGames,
  mergeEuRows,
  euKey,
  euDescription,
  mapDoc,
  run,
};
