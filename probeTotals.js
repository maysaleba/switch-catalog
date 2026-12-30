#!/usr/bin/env node
"use strict";
/**
 * Cheap "did anything change?" probes for the Switch eShop sale catalogs.
 *
 * Each region is checked with one lightweight request (and one page load for
 * JP, which requires the store bearer) instead of the full scrape + enrichment.
 * The observed sale counts are compared with the last stored baseline in
 * `catalog.sqlite` (`probe_totals`), which travels with the encrypted state.
 *
 * Signals (all sale-only):
 *   eu  Solr `response.numFound` with `price_has_discount_b:true` (rows=0).
 *       Note: the scraper query uses `price_has_discount_b:*`, which also
 *       matches `false`, so its numFound is the whole catalog; the probe does
 *       not copy that filter.
 *   us  Algolia `nbHits` with the Deals filter (hitsPerPage=0).
 *   as  PH search API `result.facet_fields.sale_flg["1"]` (the `result.total`
 *       is the full catalog, not the sale count).
 *   jp  the listing page embeds its search state (`pagingInfo.totalCount`), so
 *       the count comes from one plain HTML request. Playwright (captured
 *       bearer) is only a fallback for when that request is blocked.
 *   hk  unavailable — the HTML listing exposes no count; skipped.
 *
 * Run: node probeTotals.js [--only eu,us,as,jp,hk] [--skip-browser] [--no-save] [--json]
 *      node probeTotals.js --catalog [--only ...] [--skip-browser] [--no-save] [--json]
 *
 * `--catalog` swaps the sale filters for full-catalog ones and stores its
 * baselines in `catalog_totals`/`catalog_history` (separate from sale counts),
 * so the workflow can detect newly added (including non-sale) games and run the
 * `--all` backfill for those regions.
 *
 * Exit code: 0 on success (including when totals changed); non-zero only when
 * a probe itself failed or state could not be read/written.
 */

const fs = require("fs");
const path = require("path");
const axios = require("axios");
const { ROOT, FILES, close } = require("./db");
const catalogDb = require("./catalogDb");
const { parseArgs } = require("./scrapeUtils");
const { US_ALL_FILTERS } = require("./fetchUs");

const REGIONS = ["eu", "us", "as", "jp", "hk"];

const EU_URL = "http://search.nintendo-europe.com/en/select";
// `price_has_discount_b:*` matches both true and false; the sale set is :true.
const EU_SALE_FQ =
  "(type:GAME OR type:DLC) AND price_has_discount_b:true AND nsuid_txt:*";
// Full catalog (games+DLC in any price state) for the new-games probe.
const EU_CATALOG_FQ = "(type:GAME OR type:DLC) AND nsuid_txt:*";

const US_ALGOLIA_URL =
  "https://u3b6gr4ua3-dsn.algolia.net/1/indexes/store_game_en_us_title_asc/query";
const US_HEADERS = {
  "Content-Type": "application/json",
  "x-algolia-agent": "Algolia for JavaScript (4.23.2); Browser",
  "x-algolia-application-id": "U3B6GR4UA3",
  "x-algolia-api-key": "a29c6927638bfd8cee23993e51e721c9",
};
const US_FILTERS =
  '(corePlatforms:"Nintendo Switch" OR corePlatforms:"Nintendo Switch 2") AND (topLevelFilters:"Deals")';

const PH_API = "https://search.nintendo.jp/nintendo_soft_ph/search.json";

const JP_LISTING_PAGE =
  "https://store-jp.nintendo.com/list/software?softType=TITLE&isSale=true&srule=most-popular&page=1";
const JP_LISTING_PAGE_ALL =
  "https://store-jp.nintendo.com/list/software?softType=TITLE&srule=most-popular&page=1";
const JP_SEARCH_PATH =
  "/mobify/proxy/api/custom/search/v1/organizations/f_ecom_bfgj_prd/search";
const JP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36";
const JP_HEADERS = {
  "User-Agent": JP_UA,
  "Accept-Language": "ja,en;q=0.9",
};

const HK_REASON = "no count exposed by the HK HTML listing";

// ---------------- Pure parsers ----------------
function toFiniteNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseEuTotal(data) {
  return toFiniteNumber(data?.response?.numFound);
}

function parseUsTotal(data) {
  return toFiniteNumber(data?.nbHits);
}

function parseJpTotal(data) {
  return toFiniteNumber(data?.pagingInfo?.totalCount);
}

/** Sale count from the PH API's `sale_flg` facet (array pair or object). */
function parsePhSaleTotal(data) {
  const facet = data?.result?.facet_fields?.sale_flg;
  if (Array.isArray(facet)) {
    for (let i = 0; i + 1 < facet.length; i += 2) {
      if (String(facet[i]) === "1") return toFiniteNumber(facet[i + 1]);
    }
    return null;
  }
  if (facet && typeof facet === "object" && "1" in facet) {
    return toFiniteNumber(facet["1"]);
  }
  return null;
}

/** Full catalog size from the PH search API (`result.total`). */
function parsePhCatalogTotal(data) {
  return toFiniteNumber(data?.result?.total);
}

/**
 * Compare current probe results against the stored baseline. Regions whose
 * probe is unavailable (null count) or skipped are ignored; failed probes are
 * reported separately so a transient error does not look like a change.
 */
function diffTotals(previous, results) {
  const changed = [];
  const unchanged = [];
  const skipped = [];
  const failed = [];
  for (const item of results || []) {
    if (item.error) {
      failed.push({ region: item.region, error: item.error });
      continue;
    }
    if (item.count == null) {
      skipped.push({ region: item.region, reason: item.reason || "no count available" });
      continue;
    }
    const prev = previous?.[item.region];
    if (!prev || prev.count !== item.count) {
      changed.push({
        region: item.region,
        from: prev ? prev.count : null,
        to: item.count,
        delta: prev ? item.count - prev.count : null,
      });
    } else {
      unchanged.push({ region: item.region, count: item.count });
    }
  }
  return { changed, unchanged, skipped, failed };
}

// ---------------- Probes (one cheap request each) ----------------
async function probeEu() {
  const { data } = await axios.get(EU_URL, {
    params: { fq: EU_SALE_FQ, q: "*", wt: "json", rows: 0 },
    timeout: 20000,
  });
  return parseEuTotal(data);
}

async function probeUs() {
  const { data } = await axios.post(
    US_ALGOLIA_URL,
    { query: "", filters: US_FILTERS, hitsPerPage: 0, page: 0 },
    { headers: US_HEADERS, timeout: 20000 }
  );
  return parseUsTotal(data);
}

async function probeAs() {
  const { data } = await axios.get(PH_API, {
    params: { limit: 1, page: 1 },
    timeout: 30000,
    headers: { "User-Agent": "Mozilla/5.0 (compatible; MSB-catalog-fetcher/1.0)" },
  });
  return parsePhSaleTotal(data);
}

// ---------------- Catalog-scope probes (new-game detection) ----------------
async function probeEuCatalog() {
  const { data } = await axios.get(EU_URL, {
    params: { fq: EU_CATALOG_FQ, q: "*", wt: "json", rows: 0 },
    timeout: 20000,
  });
  return parseEuTotal(data);
}

async function probeUsCatalog() {
  const { data } = await axios.post(
    US_ALGOLIA_URL,
    { query: "", filters: US_ALL_FILTERS, hitsPerPage: 0, page: 0 },
    { headers: US_HEADERS, timeout: 20000 }
  );
  return parseUsTotal(data);
}

async function probeAsCatalog() {
  const { data } = await axios.get(PH_API, {
    params: { limit: 1, page: 1 },
    timeout: 30000,
    headers: { "User-Agent": "Mozilla/5.0 (compatible; MSB-catalog-fetcher/1.0)" },
  });
  return parsePhCatalogTotal(data);
}

// The JP listing page server-renders its search state, so `pagingInfo.totalCount`
// can be read from the HTML directly: one small GET, no browser, no bearer.
function parseJpListingTotal(html) {
  const text = String(html || "");
  const start = text.indexOf('"pagingInfo"');
  if (start === -1) return null;
  const match = /"totalCount"\s*:\s*(\d+)/.exec(text.slice(start, start + 600));
  return match ? toFiniteNumber(match[1]) : null;
}

async function fetchJpListingTotal(url, { timeoutMs = 30000, retries = 2 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const { data } = await axios.get(url, {
        headers: JP_HEADERS,
        timeout: timeoutMs,
        responseType: "text",
      });
      const total = parseJpListingTotal(data);
      if (total != null) return total;
      lastError = new Error("JP listing page has no pagingInfo.totalCount");
    } catch (error) {
      lastError = error;
    }
    if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
  }
  throw lastError;
}

// Fallback only: capture the store bearer and wait for the search API response.
async function probeJpListingWithBrowser(url, { timeoutMs = 90000 } = {}) {
  const { chromium } = require("playwright");
  const browser = await chromium.launch({ headless: true });
  try {
    const context = await browser.newContext({
      userAgent: JP_UA,
      locale: "ja-JP",
      extraHTTPHeaders: { "Accept-Language": "ja,en;q=0.9" },
    });
    await context.route("**/*", async (route) => {
      const type = route.request().resourceType();
      if (type === "image" || type === "media" || type === "font") return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    try {
      const total = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for JP search API totalCount")),
          timeoutMs
        );
        page.on("response", (res) => {
          if (!res.url().includes(JP_SEARCH_PATH)) return;
          res
            .json()
            .then((data) => {
              const count = parseJpTotal(data);
              if (count != null) {
                clearTimeout(timer);
                resolve(count);
              }
            })
            .catch(() => {});
        });
        page
          .goto(url, { waitUntil: "domcontentloaded", timeout: 30000 })
          .catch((error) => {
            clearTimeout(timer);
            reject(error);
          });
      });
      return total;
    } finally {
      await context.close().catch(() => {});
    }
  } finally {
    await browser.close().catch(() => {});
  }
}

async function probeJpListing(url, { skipBrowser = false, timeoutMs } = {}) {
  try {
    return await fetchJpListingTotal(url);
  } catch (error) {
    if (skipBrowser) throw error;
    console.warn(
      `JP listing HTML probe failed (${error?.message || error}); falling back to the browser`
    );
    return probeJpListingWithBrowser(url, { timeoutMs });
  }
}

function probeJp({ skipBrowser, timeoutMs } = {}) {
  return probeJpListing(JP_LISTING_PAGE, { skipBrowser, timeoutMs });
}

function probeJpCatalog({ skipBrowser, timeoutMs } = {}) {
  return probeJpListing(JP_LISTING_PAGE_ALL, { skipBrowser, timeoutMs });
}

const PROBES = {
  eu: { run: probeEu, source: "eu:price_has_discount_b:true#numFound" },
  us: { run: probeUs, source: "us:algolia#nbHits" },
  as: { run: probeAs, source: "as:facet.sale_flg" },
  jp: { run: probeJp, source: "jp:pagingInfo.totalCount" },
};

const CATALOG_PROBES = {
  eu: { run: probeEuCatalog, source: "eu:fq_all#numFound" },
  us: { run: probeUsCatalog, source: "us:algolia_all#nbHits" },
  as: { run: probeAsCatalog, source: "as:result.total" },
  jp: { run: probeJpCatalog, source: "jp:all#pagingInfo.totalCount" },
};

function pickProbes(catalog) {
  return catalog ? CATALOG_PROBES : PROBES;
}

async function probeRegionWith(probes, region, { skipBrowser = false } = {}) {
  if (region === "hk") return { region, count: null, reason: HK_REASON };
  const probe = probes[region];
  if (!probe) return { region, count: null, reason: "unknown region" };
  try {
    // Only JP reads anything from a browser, and only as a fallback, so
    // --skip-browser just forbids that fallback instead of skipping the probe.
    const count = await probe.run({ skipBrowser });
    if (count == null) return { region, count: null, reason: "missing count field" };
    return { region, count, source: probe.source };
  } catch (error) {
    return { region, count: null, error: String(error?.message || error) };
  }
}

async function probeRegion(region, options = {}) {
  return probeRegionWith(PROBES, region, options);
}

async function probeCatalogRegion(region, options = {}) {
  return probeRegionWith(CATALOG_PROBES, region, options);
}

// Accepts `eu,us` and `eu us` alike: the workflow exports space-separated lists
// for other steps and comma-separated ones elsewhere, and a mismatch used to
// fail the post-refresh baseline step with "No known regions selected".
function parseOnly(value) {
  if (!value || value === true) return null;
  return String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

/** Transition rows for probe_history (real changes only; new baselines excluded). */
function changedHistoryEntries(results, diff) {
  const byRegion = new Map((results || []).map((r) => [r.region, r]));
  return (diff?.changed || [])
    .filter((c) => c.from != null)
    .map((c) => ({
      region: c.region,
      count: c.to,
      previous: c.from,
      source: byRegion.get(c.region)?.source || "",
    }));
}

async function run({
  folder = ROOT,
  only = null,
  save = true,
  skipBrowser = false,
  json = false,
  catalog = false,
} = {}) {
  const selected = (only && only.length ? only : REGIONS).filter((r) => REGIONS.includes(r));
  if (!selected.length) throw new Error(`No known regions selected: ${only}`);

  const probeFn = catalog ? probeCatalogRegion : probeRegion;
  const getTotals = catalog ? catalogDb.getCatalogTotals : catalogDb.getProbeTotals;
  const saveTotals = catalog ? catalogDb.saveCatalogTotals : catalogDb.saveProbeTotals;
  const appendHistory = catalog ? catalogDb.appendCatalogHistory : catalogDb.appendProbeHistory;

  const results = [];
  for (const region of selected) {
    const result = await probeFn(region, { skipBrowser });
    results.push(result);
  }

  const checkedAt = new Date().toISOString();
  const catalogFile = path.join(folder, FILES.catalog);
  let previous = {};
  let diff = null;
  if (fs.existsSync(catalogFile)) {
    const db = catalogDb.openCatalog(folder);
    try {
      previous = getTotals(db);
      diff = diffTotals(previous, results);
      if (save) {
        saveTotals(db, results, checkedAt);
        appendHistory(db, changedHistoryEntries(results, diff), checkedAt);
      }
    } finally {
      close(db);
    }
  } else {
    diff = diffTotals(previous, results);
    if (save) {
      const db = catalogDb.openCatalog(folder);
      try {
        saveTotals(db, results, checkedAt);
        appendHistory(db, changedHistoryEntries(results, diff), checkedAt);
      } finally {
        close(db);
      }
    }
  }

  const summary = {
    scope: catalog ? "catalog" : "sale",
    checkedAt,
    saved: save,
    results,
    previous,
    ...diff,
  };

  if (json) {
    console.log(JSON.stringify(summary));
    return summary;
  }

  for (const item of results) {
    if (item.error) {
      console.log(`${item.region}: ERROR ${item.error}`);
      continue;
    }
    if (item.count == null) {
      console.log(`${item.region}: skipped (${item.reason})`);
      continue;
    }
    const prev = previous[item.region];
    const change = diff.changed.find((c) => c.region === item.region);
    if (change) {
      const delta = change.delta == null ? "" : ` (${change.delta >= 0 ? "+" : ""}${change.delta})`;
      console.log(
        `${item.region}: ${item.count}${delta} CHANGED${prev ? ` from ${prev.count}` : " (new baseline)"}`
      );
    } else {
      console.log(`${item.region}: ${item.count} unchanged`);
    }
  }
  for (const entry of diff.failed) {
    // Already printed above with the region row; keep the summary explicit.
    console.log(`failed: ${entry.region}`);
  }
  console.log(
    `changed=${diff.changed.map((c) => c.region).join(",") || "none"} ` +
      `unchanged=${diff.unchanged.map((c) => c.region).join(",") || "none"} ` +
      `skipped=${diff.skipped.map((c) => c.region).join(",") || "none"}`
  );
  return summary;
}

async function hist({ folder = ROOT, region = null, limit = 50, json = false, catalog = false } = {}) {
  const catalogFile = path.join(folder, FILES.catalog);
  if (!fs.existsSync(catalogFile)) {
    console.log("No catalog state found; run probeTotals.js first.");
    return [];
  }
  const db = catalogDb.openCatalog(folder);
  let rows;
  try {
    rows = catalog ? catalogDb.getCatalogHistory(db, { region, limit }) : catalogDb.getProbeHistory(db, { region, limit });
  } finally {
    close(db);
  }
  if (json) {
    console.log(JSON.stringify(rows));
    return rows;
  }
  if (!rows.length) {
    console.log(
      catalog ? "No catalog-count changes recorded yet." : "No sale-count changes recorded yet."
    );
    return rows;
  }
  for (const row of rows) {
    const delta = row.delta >= 0 ? `+${row.delta}` : String(row.delta);
    console.log(
      `${row.checkedAt}  ${row.region}  ${row.previous} -> ${row.count} (${delta})  ${row.source}`
    );
  }
  return rows;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const folder = args.folder ? path.resolve(args.folder) : ROOT;
  const catalog = Boolean(args.catalog);
  const task = args.history ? hist : run;
  const options = args.history
    ? {
        folder,
        region: typeof args.history === "string" ? args.history.trim().toLowerCase() : null,
        limit: args.limit ? Number(args.limit) : 50,
        json: Boolean(args.json),
        catalog,
      }
    : {
        folder,
        only: parseOnly(args.only),
        save: !args["no-save"],
        skipBrowser: Boolean(args["skip-browser"]),
        json: Boolean(args.json),
        catalog,
      };
  task(options).catch((error) => {
    console.error(`probe failed: ${error?.stack || error}`);
    process.exit(1);
  });
}

module.exports = {
  REGIONS,
  EU_URL,
  EU_SALE_FQ,
  EU_CATALOG_FQ,
  US_FILTERS,
  US_ALL_FILTERS,
  PH_API,
  JP_SEARCH_PATH,
  JP_LISTING_PAGE,
  JP_LISTING_PAGE_ALL,
  parseEuTotal,
  parseUsTotal,
  parseJpTotal,
  parseJpListingTotal,
  parsePhSaleTotal,
  parsePhCatalogTotal,
  diffTotals,
  probeEu,
  probeUs,
  probeAs,
  probeJp,
  probeEuCatalog,
  probeUsCatalog,
  probeAsCatalog,
  probeJpCatalog,
  probeRegion,
  probeCatalogRegion,
  parseOnly,
  changedHistoryEntries,
  run,
  hist,
};
