#!/usr/bin/env node
/**
 * US eShop fetcher + product-code enrichment writing to catalog.sqlite.
 * Combines switch-games/fetch_us.js and fetchProductCodesUS.js.
 */

const https = require("https");
const path = require("path");
const axios = require("axios");
const cheerio = require("cheerio");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const {
  sleep,
  jitter,
  pick,
  pickCode,
  mapWithConcurrency,
  parseArgs,
} = require("./scrapeUtils");

const CONFIG = { concurrency: 4, baseDelayMs: 900, retries: 2, rps: 0.8 };
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36";
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: CONFIG.concurrency * 2 });

// ---------- US listing fetch (Algolia) ----------
function isGenericUrlKey(urlKey, url) {
  if (!urlKey && !url) return true;
  const value = (urlKey || "").toLowerCase().trim();
  const badKeys = new Set(["switch", "games", "products", "nintendo", "eshop", "store"]);
  if (value && (value.length < 8 || badKeys.has(value))) return true;
  if (url && /\/store\/products\/switch\/?$/i.test(url)) return true;
  return false;
}

// Algolia's productGallery carries the eShop gallery: `image` entries are
// 1280x720 screenshots and `video` entries are trailers. Keep the image public
// IDs (they resolve on the Nintendo assets CDN) so the website can show a
// screenshot gallery without any extra scraping.
function galleryScreenshots(hit) {
  const gallery = Array.isArray(hit?.productGallery) ? hit.productGallery : [];
  const ids = [];
  for (const item of gallery) {
    if (item?.resourceType !== "image" || !item.publicId) continue;
    const id = String(item.publicId).replace(/^\/+/, "").trim();
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

async function safePost(url, payload, headers, retries = 3) {
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      return await axios.post(url, payload, { headers });
    } catch (error) {
      if (attempt === retries - 1) throw error;
      await sleep(500 * (attempt + 1));
    }
  }
}

function keyOf(hit) {
  return hit && (hit.nsuid || hit.nsuid_us || hit.objectID);
}

async function fetchUSGamesOnSale() {
  console.log("▶️ Starting US games fetch...");
  const indices = ["store_game_en_us_title_asc", "store_game_en_us_title_des"];
  const headers = {
    "Content-Type": "application/json",
    "x-algolia-agent": "Algolia for JavaScript (4.23.2); Browser",
    "x-algolia-application-id": "U3B6GR4UA3",
    "x-algolia-api-key": "a29c6927638bfd8cee23993e51e721c9",
  };
  const queryPrefixes = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
  const hitsPerPage = 100;
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
  const specialCases = { D: { depth: 2, delayMsBetweenSubqueries: 50 } };

  function expandPrefix(prefix, depth) {
    let list = [prefix];
    while (list[0].length < depth) {
      const next = [];
      for (const p of list) for (const c of chars) next.push(p + c);
      list = next;
    }
    return list;
  }

  async function fetchGroup(index, query) {
    let page = 0;
    let nbPages = 1;
    const groupHits = [];
    const seen = new Set();
    do {
      const payload = {
        query,
        filters:
          '(corePlatforms:"Nintendo Switch" OR corePlatforms:"Nintendo Switch 2") AND (topLevelFilters:"Deals")',
        hitsPerPage,
        page,
      };
      const { data } = await safePost(
        `https://u3b6gr4ua3-dsn.algolia.net/1/indexes/${index}/query`,
        payload,
        headers
      );
      const hits = data.hits || [];
      nbPages = data.nbPages;
      hits.forEach((hit) => {
        const key = keyOf(hit);
        if (key && !seen.has(key)) {
          seen.add(key);
          groupHits.push(hit);
        }
      });
      page++;
    } while (page < nbPages);
    await sleep(150);
    return groupHits;
  }

  async function fetchPrefix(index, prefix) {
    const cfg = specialCases[prefix];
    if (!cfg) return fetchGroup(index, prefix);
    const targets = expandPrefix(prefix, cfg.depth);
    const all = [];
    for (const target of targets) {
      if (cfg.expandDeeper && cfg.expandDeeper[target]) {
        const deeper = expandPrefix(target, cfg.expandDeeper[target]);
        for (const item of deeper) {
          all.push(...(await fetchGroup(index, item)));
          if (cfg.delayMsBetweenSubqueries) await sleep(cfg.delayMsBetweenSubqueries);
        }
        continue;
      }
      all.push(...(await fetchGroup(index, target)));
      if (cfg.delayMsBetweenSubqueries) await sleep(cfg.delayMsBetweenSubqueries);
    }
    return all;
  }

  const allResults = await Promise.all(
    indices.flatMap((index) => queryPrefixes.map((prefix) => fetchPrefix(index, prefix)))
  );
  const combined = allResults.flat();

  const unique = Array.from(new Map(combined.map((h) => [h.nsuid, h])).values())
    .map((h) => ({
      title: h.title || "",
      nsuid_us: h.nsuid || "",
      url: h.url || "",
      urlKey: h.urlKey || "",
      platform: h.platform || "Nintendo Switch",
      genres: Array.isArray(h.genres) ? h.genres : [],
      releaseDate: h.releaseDate || "",
      imageSquare: h.productImageSquare || "",
      imageKey: h.productImage || "",
      publisher: h.softwarePublisher || "",
      dlcType: h.dlcType || "",
      playerCount: h.playerCount || "",
      screenshots: galleryScreenshots(h),
    }))
    .filter((row) => !isGenericUrlKey(row.urlKey, row.url));

  console.log(`▶️ Completed US games fetch. Total unique: ${unique.length}`);
  return unique;
}

// ---------- Product code enrichment ----------
function fetchText(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": UA }, agent: httpsAgent }, (res) => {
        let html = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (html += chunk));
        res.on("end", () => resolve({ html, status: res.statusCode || 0 }));
      })
      .on("error", reject);
  });
}

function normalizeProductCode(value) {
  const code = String(value ?? "").trim().toUpperCase();
  return /^(?:HAC|BEE)[A-Z0-9]{6}$/.test(code) ? code : null;
}

function extractProductCodeFromHtml(html) {
  if (!html) return null;
  const $ = cheerio.load(html);
  const candidates = [];
  $('meta[itemprop="sku"][content], meta[name="sku"][content], [itemprop="sku"], [data-product-sku]').each(
    (_, el) => {
      const node = $(el);
      candidates.push(node.attr("content") || node.attr("data-product-sku") || node.text());
    }
  );

  function collectJsonProductCodes(value) {
    if (Array.isArray(value)) {
      for (const child of value) collectJsonProductCodes(child);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key.toLowerCase() === "productcode" && typeof child === "string") candidates.push(child);
      if (key.toLowerCase() === "sku" && typeof child === "string") candidates.push(child);
      collectJsonProductCodes(child);
    }
  }

  $("script").each((_, el) => {
    const text = $(el).contents().text().trim();
    if (!text) return;
    try {
      collectJsonProductCodes(JSON.parse(text));
    } catch {
      // Some scripts are executable JavaScript, not standalone JSON.
    }
  });

  const productCodeField = /["']productCode["']\s*:\s*["']((?:HAC|BEE)[A-Z0-9]{6})["']/gi;
  for (const match of html.matchAll(productCodeField)) candidates.push(match[1]);

  for (const candidate of candidates) {
    const code = normalizeProductCode(candidate);
    if (code) return code;
  }
  return null;
}

async function getProductCodeForUrl(url) {
  let html = null;
  let error = null;
  try {
    const res = await fetchText(url);
    html = res.html;
  } catch (err) {
    error = err;
  }
  if (!html) return { url, productCode: null, result: "ERROR", error: String(error) };
  const code = extractProductCodeFromHtml(html);
  if (code) return { url, productCode: code, result: "FOUND" };
  return { url, productCode: null, result: "NO_CODE" };
}

function resolveUSUrl(raw) {
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return raw;
  return `https://www.nintendo.com${raw.startsWith("/") ? "" : "/"}${raw}`;
}

// ---------- Merge ----------
function mergeUsRows(priorRows, fetchedRows, now) {
  const inBase = new Map();
  for (const row of fetchedRows) {
    const id = String(row.nsuid_us || row.nsuid || row.objectID || "");
    if (id) inBase.set(id, row);
  }
  const byNsuid = new Map();
  for (const row of priorRows) {
    const id = String((row && (row.nsuid_us || row.nsuid || row.objectID)) || "");
    if (id) byNsuid.set(id, row);
  }

  const unionIds = new Set([...inBase.keys(), ...byNsuid.keys()]);
  const working = [];

  for (const id of unionIds) {
    const base = inBase.get(id) || {};
    const prior = byNsuid.get(id) || {};
    const merged = { ...prior };

    if (base.title) merged.title = base.title;
    if (base.url) merged.url = base.url;
    if (base.urlKey) merged.urlKey = base.urlKey;
    if (base.platform) merged.platform = base.platform;

    merged.nsuid_us = pick(base.nsuid_us, merged.nsuid_us);
    merged.genres =
      Array.isArray(base.genres) && base.genres.length
        ? base.genres
        : Array.isArray(merged.genres)
          ? merged.genres
          : [];
    merged.releaseDate = pick(base.releaseDate, merged.releaseDate);
    merged.imageSquare = pick(base.imageSquare, merged.imageSquare);
    merged.imageKey = pick(base.imageKey, merged.imageKey);
    merged.publisher = pick(base.publisher, merged.publisher);
    merged.dlcType = pick(base.dlcType, merged.dlcType);
    merged.playerCount = pick(base.playerCount, merged.playerCount);
    // Keep the previous gallery when today's listing has no screenshots.
    const screenshots =
      Array.isArray(base.screenshots) && base.screenshots.length
        ? base.screenshots
        : Array.isArray(merged.screenshots) && merged.screenshots.length
          ? merged.screenshots
          : null;
    if (screenshots) merged.screenshots = screenshots;
    else delete merged.screenshots;

    // Legacy US treated active_in_base as sticky: the append-only base kept
    // previously-seen games active across runs. Preserve that here.
    merged.active_in_base = inBase.has(id) || prior.active_in_base === true;
    merged.first_seen_at = merged.first_seen_at || prior.first_seen_at || now;
    if (merged.active_in_base) merged.last_seen_at = now;
    else merged.last_seen_at = merged.last_seen_at || now;

    const pickedProductCode = pickCode(base.productCode_us, merged.productCode_us);
    merged.productCode_us =
      pickedProductCode === ""
        ? ""
        : normalizeProductCode(pickedProductCode) || pickedProductCode;

    working.push(merged);
  }

  return { working, currentNsuids: new Set(inBase.keys()) };
}

async function enrichProductCodes(working, now, onProgress) {
  const toProcess = working.filter((row) => {
    if (!row.active_in_base) return false;
    const code = row.productCode_us;
    if (code === "") return false;
    if (normalizeProductCode(code)) return false;
    return Boolean(resolveUSUrl(row.url));
  });

  const idxByNsuid = new Map();
  for (let i = 0; i < working.length; i++) {
    const id = String(working[i].nsuid_us || working[i].nsuid || working[i].objectID || "");
    if (id) idxByNsuid.set(id, i);
  }

  let processed = 0;
  let found = 0;
  let markedEmpty = 0;
  let markedNull = 0;

  await mapWithConcurrency(
    toProcess,
    Math.max(1, CONFIG.concurrency),
    async (row) => {
      const url = resolveUSUrl(row.url);
      const res = await getProductCodeForUrl(url);
      const index = idxByNsuid.get(String(row.nsuid_us || row.nsuid || row.objectID));
      if (index != null) {
        working[index].productCode_us = res.productCode;
        working[index].last_checked_at = now;
      }
      if (res.result === "FOUND") found++;
      else if (res.result === "NO_CODE" || res.result === "NOT_FOUND") markedEmpty++;
      else markedNull++;
      processed++;
      if (processed % 50 === 0 || processed === toProcess.length) {
        if (onProgress) onProgress();
      }
    },
    CONFIG.baseDelayMs
  );

  return { candidates: toProcess.length, processed, found, markedEmpty, markedNull };
}

async function run({ folder = ROOT, started = new Date().toISOString() } = {}) {
  const fetched = await fetchUSGamesOnSale();
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "us");
    const { working, currentNsuids } = mergeUsRows(prior, fetched, started);
    console.log(
      `[store.us MASTER] union=${working.length} active=${currentNsuids.size}`
    );
    const stats = await enrichProductCodes(working, started, () => {
      catalogDb.updateListingRecords(db, "us", working);
    });
    const result = catalogDb.saveRegionSnapshot(db, "us", working, {
      started,
      generated: started,
      currentNsuids,
    });
    console.log(
      `✅ US master=${result.saved} current=${result.freshSaved} candidates=${stats.candidates} ` +
        `found=${stats.found} noCode=${stats.markedEmpty} errors=${stats.markedNull}`
    );
    return { ...result, active: currentNsuids.size, ...stats };
  } finally {
    close(db);
  }
}

async function refreshNsuid(nsuid, folder) {
  const db = catalogDb.openCatalog(folder);
  try {
    const game = catalogDb.getListing(db, "us", nsuid);
    if (!game) throw new Error(`NSUID ${nsuid} was not found in catalog.sqlite`);
    const url = resolveUSUrl(game.url);
    if (!url) throw new Error(`No product URL found for NSUID ${nsuid}`);
    const result = await getProductCodeForUrl(url);
    if (result.result !== "FOUND") {
      throw new Error(`No valid product code found for ${nsuid} (${result.result})`);
    }
    game.productCode_us = result.productCode;
    game.last_checked_at = new Date().toISOString();
    catalogDb.updateListingRecords(db, "us", [game]);
    return { nsuid, title: game.title, ...result };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const folder = args.folder ? path.resolve(args.folder) : ROOT;
  if (args["check-url"]) {
    getProductCodeForUrl(args["check-url"])
      .then((result) => console.log(JSON.stringify(result, null, 2)))
      .catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
  } else if (args["refresh-nsuid"]) {
    refreshNsuid(args["refresh-nsuid"], folder)
      .then((result) => console.log(JSON.stringify(result, null, 2)))
      .catch((error) => {
        console.error(error);
        process.exit(1);
      });
  } else {
    run({ folder }).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  }
}

module.exports = {
  fetchUSGamesOnSale,
  mergeUsRows,
  enrichProductCodes,
  extractProductCodeFromHtml,
  normalizeProductCode,
  resolveUSUrl,
  isGenericUrlKey,
  galleryScreenshots,
  run,
};
