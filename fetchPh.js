#!/usr/bin/env node
/**
 * Nintendo Philippines eShop catalog scraper writing to catalog.sqlite.
 * Fetches every search page and marks catalog items on sale using sale_flg.
 * Run: node fetchPh.js [--include-all-languages]
 */

const path = require("path");
const axios = require("axios");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const { sleep, pick, parseArgs } = require("./scrapeUtils");

const API = "https://search.nintendo.jp/nintendo_soft_ph/search.json";
const LIMIT = 100;
const DELAY_MS = 600;

function hasEnglish(field) {
  if (field == null) return false;
  const values = Array.isArray(field) ? field : String(field).split(/[\s,;|/]+/);
  return values.some((v) => /^en(?:[-_][a-z]+)?$/i.test(String(v).trim()));
}

function slug(title) {
  return String(title || "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/’/g, "'")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .toLowerCase()
    .replace(/'/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function platformOf(item) {
  const values = [item?.hard, item?.hards, item?.sform_s, item?.platform, item?.hardware]
    .flat()
    .filter(Boolean)
    .join(" ")
    .toUpperCase();
  return /(?:^|[^A-Z])BEE(?:[^A-Z]|$)|SWITCH\s*2/.test(values)
    ? "Nintendo Switch 2"
    : "Nintendo Switch";
}

function isOnSale(item) {
  return String(item?.sale_flg ?? "") === "1";
}

function mapItem(item, { includeAllLanguages = false, all = false } = {}) {
  const language = item?.lang ?? item?.language ?? null;
  if (!includeAllLanguages && language != null && !hasEnglish(language)) return null;

  const nsuid = String(item?.nsuid || item?.id || "").trim();
  if (!nsuid) return null;

  const title = item?.title || "";
  const platform = platformOf(item);
  const icode = String(item?.icode || "");
  const imageKey = item?.iurl || "";
  const prefix = platform === "Nintendo Switch 2" ? "BEEP" : "HACP";
  const phOnSale = isOnSale(item);

  return {
    title,
    url: "",
    urlKey: `${slug(title)}-${platform === "Nintendo Switch 2" ? "switch-2" : "switch"}`,
    platform,
    genres: [],
    releaseDate: item?.pdate || "",
    imageSquare: imageKey ? `https://img-eshop.cdn.nintendo.net/i/${imageKey}.jpg` : "",
    imageKey,
    publisher: "",
    dlcType: "",
    playerCount: "",
    nsuid_as: nsuid,
    productCode_as: icode ? `${prefix}${icode}` : "",
    supportLanguage: hasEnglish(language) ? "en" : "",
    sale_flg: String(item?.sale_flg ?? ""),
    ph_on_sale: phOnSale,
    active_in_base: all ? true : phOnSale,
  };
}

async function fetchPage(page) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const { data } = await axios.get(API, {
        params: { limit: LIMIT, page },
        timeout: 30000,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; MSB-catalog-fetcher/1.0)" },
      });
      if (!Array.isArray(data?.result?.items)) {
        throw new Error("Unexpected API response: result.items is not an array");
      }
      return data;
    } catch (error) {
      if (attempt === 4) throw error;
      console.warn(`Page ${page}: ${error.message}; retry ${attempt}/3`);
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

async function fetchPHCatalog({ includeAllLanguages = false, all = false } = {}) {
  const fetched = new Map();
  let page = 1;
  let received = 0;
  let missingId = 0;
  let filteredLanguage = 0;

  while (true) {
    const data = await fetchPage(page);
    const items = data.result.items;
    if (page === 1) console.log(`API reports total: ${data.result.total ?? "unknown"}`);
    if (items.length === 0) {
      console.log(`Page ${page}: empty; stopping.`);
      break;
    }
    received += items.length;
    for (const item of items) {
      const id = String(item?.nsuid || item?.id || "").trim();
      if (!id) {
        missingId++;
        continue;
      }
      const mapped = mapItem(item, { includeAllLanguages, all });
      if (!mapped) {
        filteredLanguage++;
        continue;
      }
      if (!fetched.has(id)) fetched.set(id, mapped);
    }
    console.log(`Page ${page}: ${items.length} items; ${fetched.size} unique retained`);
    page++;
    await sleep(DELAY_MS);
  }

  return { fetched, received, missingId, filteredLanguage };
}

function mergePhRows(priorRows, fetched, now) {
  const previousById = new Map(
    priorRows.filter((row) => row?.nsuid_as).map((row) => [String(row.nsuid_as), row])
  );
  const output = [];

  for (const id of new Set([...previousById.keys(), ...fetched.keys()])) {
    const old = previousById.get(id) || {};
    const fresh = fetched.get(id);
    const merged = { ...old };

    if (fresh) {
      for (const [key, value] of Object.entries(fresh)) {
        if (key === "genres") {
          merged[key] =
            Array.isArray(value) && value.length ? value : old.genres || [];
        } else {
          merged[key] = pick(value, old[key]);
        }
      }
    }

    if (merged.prices?.PH) {
      delete merged.prices.PH;
      if (Object.keys(merged.prices).length === 0) delete merged.prices;
    }
    delete merged.ph_price_checked_at;

    // The PH fetch covers the whole catalogue, so a fetched row is active
    // regardless of sale state (sticky like us/jp/hk). Reset it to sale-only
    // and every non-sale PH backfill row loses its active flag on the next
    // normal scrape, dropping PH-only titles from the merged output.
    merged.active_in_base = fresh ? true : old.active_in_base === true;
    merged.first_seen_at = old.first_seen_at || now;
    merged.last_seen_at = fresh ? now : old.last_seen_at || now;
    merged.last_checked_at = fresh ? now : old.last_checked_at || now;
    output.push(merged);
  }

  return { master: output, currentNsuids: new Set(fetched.keys()) };
}

async function run({ folder = ROOT, started = new Date().toISOString(), includeAllLanguages = false, all = false } = {}) {
  const { fetched, received, missingId, filteredLanguage } = await fetchPHCatalog({
    includeAllLanguages,
    all,
  });
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "as");
    const { master, currentNsuids } = mergePhRows(prior, fetched, started);
    const result = catalogDb.saveRegionSnapshot(db, "as", master, {
      started,
      generated: started,
      currentNsuids,
    });
    const active = master.filter((row) => row.active_in_base === true).length;
    console.log(
      `✅ PH raw=${received} current=${currentNsuids.size} onSale=${active} master=${result.saved} ` +
        `missingId=${missingId} filteredLanguage=${filteredLanguage}`
    );
    return { ...result, active, current: currentNsuids.size };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  run({
    folder: args.folder ? path.resolve(args.folder) : ROOT,
    includeAllLanguages: Boolean(args["include-all-languages"]),
    all: Boolean(args.all),
  }).catch((error) => {
    console.error("Scrape failed:", error);
    process.exit(1);
  });
}

module.exports = { isOnSale, mapItem, mergePhRows, fetchPHCatalog, run };
