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

// Algolia search returns at most 1,000 hits per query, so the sale sweep shards
// the title index by query prefix. A prefix whose `nbHits` exceeds that cap is
// split into its next-letter children; without the split the sweep silently
// keeps only the first 1,000 matches of that letter (measured ~7% of live US
// deals missed when only single letters were queried).
const US_SALE_PREFIX_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split("");
const US_SALE_MAX_PREFIX_DEPTH = 3;
const US_SALE_HITS_PER_PAGE = 1000;
const US_SALE_CONCURRENCY = 8;

/** Prefixes to query next: [] when the prefix fits in one response (or is deep enough). */
function nextUsSalePrefixes(prefix, nbHits, {
  maxDepth = US_SALE_MAX_PREFIX_DEPTH,
  chars = US_SALE_PREFIX_CHARS,
} = {}) {
  if (!(nbHits > US_SALE_HITS_PER_PAGE)) return [];
  if (String(prefix).length >= maxDepth) return [];
  return chars.map((char) => `${prefix}${char}`);
}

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

// Explicit discount indicator for a US Algolia hit.
function usHitOnSale(hit) {
  if (hit?.price && typeof hit.price.discounted === "boolean") return hit.price.discounted === true;
  if (Array.isArray(hit?.deals)) return hit.deals.includes("On sale");
  if (Array.isArray(hit?.topLevelFilters)) return hit.topLevelFilters.includes("Deals");
  return false;
}

// Algolia's US index no longer returns the legacy `genres` field; the current
// genre list lives in `gameGenreLabels`. Map its spellings onto the vocabulary
// already used by the site's genre filter and existing US/EU rows.
const US_GENRE_LABEL_ALIASES = {
  "role playing": "Role-playing",
  shooting: "Shooter",
  "narrative adventure": "Adventure",
  tabletop: "Board game",
  application: "Utility",
  pinball: "Arcade",
};

function normalizeUsGenreLabels(labels) {
  if (!Array.isArray(labels)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of labels) {
    if (typeof raw !== "string") continue;
    const label = raw.trim();
    if (!label) continue;
    const mapped = US_GENRE_LABEL_ALIASES[label.toLowerCase()] || label;
    const key = mapped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(mapped);
  }
  return out;
}

function usGenres(hit) {
  const legacy = normalizeUsGenreLabels(hit?.genres);
  return legacy.length ? legacy : normalizeUsGenreLabels(hit?.gameGenreLabels);
}

function mapUsHit(h) {
  return {
    title: h.title || "",
    nsuid_us: h.nsuid || "",
    url: h.url || "",
    urlKey: h.urlKey || "",
    platform: h.platform || "Nintendo Switch",
    genres: usGenres(h),
    releaseDate: h.releaseDate || "",
    imageSquare: h.productImageSquare || "",
    imageKey: h.productImage || "",
    publisher: h.softwarePublisher || "",
    dlcType: h.dlcType || "",
    playerCount: h.playerCount || "",
    screenshots: galleryScreenshots(h),
    us_on_sale: usHitOnSale(h),
  };
}

// ---------- US all-catalog enumeration (facet-partitioned) ----------
const US_ALL_FILTERS = '(corePlatforms:"Nintendo Switch" OR corePlatforms:"Nintendo Switch 2")';
const US_SALE_FILTERS = `${US_ALL_FILTERS} AND (topLevelFilters:"Deals")`;
const US_ALL_FACETS = [
  "priceRange",
  "platform",
  "contentRatingCode",
  "hasDlc",
  "availability",
  "editions",
  "dlcType",
  "deals",
  "nsoFeatures",
  "playerCount",
  "topLevelFilters",
  "_collections",
  "gameGenreLabels",
  "waysToPlayLabels",
  "tagLabels",
  "gameFeatureLabels",
  "genres",
  "stockStatus",
  "contentRating.code",
  "softwarePublisher",
  "softwareDeveloper",
  "franchises",
  "contentDescriptors.label",
];
const US_HIT_FIELDS = [
  "title",
  "nsuid",
  "url",
  "urlKey",
  "platform",
  "genres",
  "gameGenreLabels",
  "releaseDate",
  "productImageSquare",
  "productImage",
  "softwarePublisher",
  "dlcType",
  "playerCount",
  "productGallery",
  "price",
  "deals",
  "topLevelFilters",
];
const US_ALGOLIA_INDEX = "store_game_en_us_title_asc";
// Release-date descending replica: new listings sit on the first page(s), which
// is what the newest-titles delta mode pages through.
const US_RELEASE_INDEX = "store_game_en_us_release_des";
const US_NEW_MAX_PAGES = 5;
const US_ALGOLIA_HEADERS = {
  "Content-Type": "application/json",
  "x-algolia-agent": "Algolia for JavaScript (4.23.2); Browser",
  "x-algolia-application-id": "U3B6GR4UA3",
  "x-algolia-api-key": "a29c6927638bfd8cee23993e51e721c9",
};
const US_PAGE_SIZE = 200;

function quoteFacetValue(attr, value) {
  if (attr === "hasDlc" || attr === "isSalableQty") return String(value);
  if (/^(true|false)$/i.test(String(value))) return String(value);
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

/**
 * Algolia's search API caps pagination at 1,000 hits, so enumerate the full
 * catalog by recursively partitioning with facet filters until each leaf is
 * <=1,000 hits. Splits are disjoint (value buckets + NOT-all-values leftover).
 */
async function fetchUSAllGames() {
  console.log("▶️ Starting US all-catalog fetch (facet-partitioned)...");
  const endpoint = `https://u3b6gr4ua3-dsn.algolia.net/1/indexes/${US_ALGOLIA_INDEX}/query`;
  const hitsByNsuid = new Map();
  let requests = 0;
  let leaves = 0;

  async function post(payload) {
    requests++;
    const { data } = await safePost(endpoint, payload, US_ALGOLIA_HEADERS);
    return data;
  }

  async function fetchLeaf(filters) {
    let page = 0;
    let nbPages = 1;
    do {
      const data = await post({
        query: "",
        filters,
        hitsPerPage: US_PAGE_SIZE,
        page,
        attributesToRetrieve: US_HIT_FIELDS,
      });
      nbPages = data.nbPages || 0;
      for (const hit of data.hits || []) {
        const id = String(keyOf(hit) || "");
        if (id && !hitsByNsuid.has(id)) hitsByNsuid.set(id, hit);
      }
      page++;
    } while (page < nbPages);
    leaves++;
  }

  async function enumerate(filters) {
    const data = await post({
      query: "",
      filters,
      hitsPerPage: 0,
      page: 0,
      facets: US_ALL_FACETS,
      maxValuesPerFacet: 1000,
    });
    const count = data.nbHits || 0;
    if (count === 0) return;
    if (count <= 1000) return fetchLeaf(filters);

    // 1) Prefer a complete, small-cardinality facet for a multi-way split.
    let multi = null;
    for (const attr of US_ALL_FACETS) {
      const f = data.facets?.[attr];
      if (!f) continue;
      const entries = Object.entries(f);
      if (!entries.length || entries.length > 12) continue;
      const sum = entries.reduce((s, [, c]) => s + c, 0);
      const missing = count - sum;
      if (missing < 0) continue;
      const maxChild = Math.max(missing, ...entries.map(([, c]) => c));
      if (maxChild >= count) continue;
      if (!multi || maxChild < multi.maxChild) multi = { attr, entries, missing, maxChild };
    }
    if (multi) {
      const jobs = multi.entries.map(
        ([v]) => `${filters} AND ${multi.attr}:${quoteFacetValue(multi.attr, v)}`
      );
      if (multi.missing > 0) {
        const nots = multi.entries
          .map(([v]) => `NOT ${multi.attr}:${quoteFacetValue(multi.attr, v)}`)
          .join(" AND ");
        jobs.push(`${filters} AND ${nots}`);
      }
      for (const job of jobs) await enumerate(job);
      return;
    }

    // 2) Fall back to a binary split on the largest single facet value.
    let bin = null;
    for (const attr of US_ALL_FACETS) {
      const entries = Object.entries(data.facets?.[attr] || {}).sort((a, b) => b[1] - a[1]);
      if (!entries.length) continue;
      const [v, c] = entries[0];
      if (c >= count) continue;
      const maxChild = Math.max(c, count - c);
      if (!bin || maxChild < bin.maxChild) bin = { attr, v, maxChild };
    }
    if (!bin) {
      console.warn(`⚠️ US enumeration: no split for ${count} hits; truncating leaf.`);
      return fetchLeaf(filters);
    }
    const clause = `${bin.attr}:${quoteFacetValue(bin.attr, bin.v)}`;
    await enumerate(`${filters} AND ${clause}`);
    await enumerate(`${filters} AND NOT ${clause}`);
  }

  await enumerate(US_ALL_FILTERS);
  const unique = Array.from(hitsByNsuid.values())
    .map(mapUsHit)
    .filter((row) => !isGenericUrlKey(row.urlKey, row.url));
  console.log(
    `▶️ Completed US all-catalog fetch: ${unique.length} unique (requests=${requests}, leaves=${leaves})`
  );
  return unique;
}

/**
 * Delta fetch for newly listed titles: the release-date replica returns the
 * newest listings first, so the loop stops as soon as a page adds nothing new
 * (or once `expectNew` NSUIDs were found). Algolia caps paging at 1,000 hits,
 * hence the page cap of US_NEW_MAX_PAGES at US_PAGE_SIZE. `run()` falls back to
 * the full enumeration when the probe reported growth but nothing new turned up.
 */
async function fetchUSNewGames({
  knownIds = new Set(),
  maxPages = US_NEW_MAX_PAGES,
  expectNew = 0,
} = {}) {
  console.log("▶️ Starting US newest-titles fetch (release date desc)...");
  const endpoint = `https://u3b6gr4ua3-dsn.algolia.net/1/indexes/${US_RELEASE_INDEX}/query`;
  const collected = new Map();
  let pages = 0;
  let foundNew = 0;
  let nbPages = 1;

  while (pages < Math.max(1, maxPages) && pages < nbPages) {
    const { data } = await safePost(
      endpoint,
      {
        query: "",
        filters: US_ALL_FILTERS,
        hitsPerPage: US_PAGE_SIZE,
        page: pages,
        attributesToRetrieve: US_HIT_FIELDS,
      },
      US_ALGOLIA_HEADERS
    );
    const hits = data.hits || [];
    nbPages = data.nbPages || 0;
    pages += 1;
    let fresh = 0;
    for (const hit of hits) {
      const id = String(keyOf(hit) || "");
      if (!id || collected.has(id)) continue;
      collected.set(id, hit);
      if (!knownIds.has(id)) fresh += 1;
    }
    foundNew += fresh;
    console.log(
      `US newest page ${pages}: ${hits.length} hits, +${fresh} new (found ${foundNew}/${expectNew || "?"})`
    );
    if (!hits.length || fresh === 0) break;
    if (expectNew > 0 && foundNew >= expectNew) break;
    await sleep(150);
  }

  const items = Array.from(collected.values())
    .map(mapUsHit)
    .filter((row) => !isGenericUrlKey(row.urlKey, row.url));
  console.log(`✅ US newest-titles fetch: pages=${pages} items=${items.length} new=${foundNew}`);
  return { items, pages, foundNew };
}

async function fetchUSGamesOnSale({ all = false } = {}) {
  if (all) return fetchUSAllGames();
  console.log("▶️ Starting US games fetch...");
  const hitsByKey = new Map();
  let requests = 0;
  let truncated = 0;

  async function fetchQuery(query) {
    let page = 0;
    let nbPages = 1;
    let nbHits = 0;
    do {
      requests += 1;
      const payload = {
        query,
        filters: US_SALE_FILTERS,
        hitsPerPage: US_SALE_HITS_PER_PAGE,
        page,
      };
      const { data } = await safePost(
        `https://u3b6gr4ua3-dsn.algolia.net/1/indexes/${US_ALGOLIA_INDEX}/query`,
        payload,
        US_ALGOLIA_HEADERS
      );
      nbHits = data.nbHits || 0;
      nbPages = data.nbPages || 0;
      for (const hit of data.hits || []) {
        const key = keyOf(hit);
        if (key && !hitsByKey.has(key)) hitsByKey.set(key, hit);
      }
      page += 1;
    } while (page < nbPages);
    return nbHits;
  }

  let frontier = [...US_SALE_PREFIX_CHARS];
  for (let depth = 1; frontier.length; depth += 1) {
    const prefixes = frontier;
    const results = await mapWithConcurrency(prefixes, US_SALE_CONCURRENCY, fetchQuery);
    const next = [];
    results.forEach((nbHits, index) => {
      if (nbHits && typeof nbHits === "object" && nbHits.error) {
        throw new Error(`US sale sweep failed for prefix "${prefixes[index]}": ${nbHits.error}`);
      }
      const children = nextUsSalePrefixes(prefixes[index], nbHits);
      if (nbHits > US_SALE_HITS_PER_PAGE && children.length === 0) {
        truncated += 1;
        console.warn(
          `⚠️ US sale sweep: prefix "${prefixes[index]}" still reports ${nbHits} hits at depth ${depth}; keeping the first ${US_SALE_HITS_PER_PAGE}`
        );
      }
      next.push(...children);
    });
    frontier = next;
  }

  const unique = Array.from(hitsByKey.values())
    .map(mapUsHit)
    .filter((row) => !isGenericUrlKey(row.urlKey, row.url));

  console.log(
    `▶️ Completed US games fetch. Total unique: ${unique.length} ` +
      `(requests=${requests}, truncated leaves=${truncated})`
  );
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

// ---------- Genre backfill ----------
const ALGOLIA_OBJECTS_ENDPOINT = "https://u3b6gr4ua3-dsn.algolia.net/1/indexes/*/objects";
const GENRE_BACKFILL_BATCH = 500;

// Algolia's US objectID is derived from the 14-digit NSUID by dropping digits
// at positions 1, 2, 6 and 7 (e.g. 70010000002617 -> 7100002617).
function algoliaObjectIdFromNsuid(nsuid) {
  const digits = String(nsuid ?? "").replace(/\D+/g, "");
  if (digits.length !== 14) return null;
  return `${digits[0]}${digits[3]}00${digits.slice(-6)}`;
}

async function fetchGenreLabelsByObjectIds(objectIds) {
  const { data } = await safePost(
    ALGOLIA_OBJECTS_ENDPOINT,
    {
      requests: objectIds.map((id) => ({
        indexName: US_ALGOLIA_INDEX,
        objectID: id,
        attributesToRetrieve: ["nsuid", "gameGenreLabels"],
      })),
    },
    US_ALGOLIA_HEADERS
  );
  return data.results || [];
}

// One-off repair for existing US listings: earlier scrapes stored `genres`
// from a field Algolia no longer returns, so rows added since then have [].
// Look up each missing row by its derived objectID and fill from
// `gameGenreLabels`. DLC and most bundle rows have no labels and stay empty.
async function backfillGenres({
  folder = ROOT,
  findObjects = fetchGenreLabelsByObjectIds,
  batchSize = GENRE_BACKFILL_BATCH,
  log = console.log,
} = {}) {
  const db = catalogDb.openCatalog(folder);
  try {
    const rows = catalogDb.getRegionRecords(db, "us");
    const missing = rows.filter((row) => {
      if (normalizeUsGenreLabels(row.genres).length) return false;
      return Boolean(algoliaObjectIdFromNsuid(row.nsuid_us ?? row.nsuid));
    });
    const updated = [];
    let notFound = 0;
    let batches = 0;

    for (let i = 0; i < missing.length; i += batchSize) {
      const batch = missing.slice(i, i + batchSize);
      const objectIds = batch.map((row) => algoliaObjectIdFromNsuid(row.nsuid_us ?? row.nsuid));
      const results = await findObjects(objectIds);
      batches += 1;
      results.forEach((hit, index) => {
        const row = batch[index];
        if (!row) return;
        if (!hit || !hit.nsuid) {
          notFound += 1;
          return;
        }
        const genres = normalizeUsGenreLabels(hit.gameGenreLabels);
        if (genres.length) {
          row.genres = genres;
          updated.push(row);
        }
      });
      if (missing.length > batchSize && (batches % 10 === 0 || i + batchSize >= missing.length)) {
        log(
          `Genre backfill: ${Math.min(i + batchSize, missing.length)}/${missing.length} checked, ${updated.length} filled`
        );
      }
    }

    if (updated.length) catalogDb.updateListingRecords(db, "us", updated);
    const summary = {
      missing: missing.length,
      filled: updated.length,
      stillEmpty: missing.length - updated.length,
      notFound,
      batches,
    };
    log(
      `✅ US genre backfill: missing=${summary.missing} filled=${summary.filled} ` +
        `stillEmpty=${summary.stillEmpty} notFound=${summary.notFound} batches=${summary.batches}`
    );
    return summary;
  } finally {
    close(db);
  }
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
    if (base.us_on_sale != null) merged.us_on_sale = base.us_on_sale;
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
    // Skip rows explicitly known to be not on sale (all-catalog backfill rows).
    if (row.us_on_sale === false) return false;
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

async function run({
  folder = ROOT,
  started = new Date().toISOString(),
  all = false,
  newest = false,
  maxPages = US_NEW_MAX_PAGES,
  expectNew = 0,
  enrich,
} = {}) {
  const doEnrich = enrich == null ? !all && !newest : enrich;
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "us");
    let fetched;
    let partial = false;
    if (newest) {
      const knownIds = new Set(
        prior.map((row) => String(row.nsuid_us || row.nsuid || "")).filter(Boolean)
      );
      const delta = await fetchUSNewGames({ knownIds, maxPages, expectNew });
      fetched = delta.items;
      partial = true;
      if (expectNew > 0 && delta.foundNew === 0) {
        console.warn(
          `⚠️ US newest-titles pass found nothing new (probe delta ${expectNew}); falling back to the full catalog scan`
        );
        fetched = await fetchUSAllGames();
        partial = false;
      }
    } else {
      fetched = await fetchUSGamesOnSale({ all });
    }
    const { working, currentNsuids } = mergeUsRows(prior, fetched, started);
    console.log(
      `[store.us MASTER] union=${working.length} active=${currentNsuids.size}${partial ? " (partial)" : ""}`
    );
    let stats = { candidates: 0, processed: 0, found: 0, markedEmpty: 0, markedNull: 0 };
    if (doEnrich) {
      stats = await enrichProductCodes(working, started, () => {
        catalogDb.updateListingRecords(db, "us", working);
      });
    } else {
      console.log("⏭️ Skipping US product-code enrichment (all-catalog backfill; pass --enrich to force)");
    }
    const result = catalogDb.saveRegionSnapshot(db, "us", working, {
      started,
      generated: started,
      currentNsuids,
      partial,
    });
    console.log(
      `✅ US master=${result.saved} current=${result.freshSaved} candidates=${stats.candidates} ` +
        `found=${stats.found} noCode=${stats.markedEmpty} errors=${stats.markedNull}`
    );
    return { ...result, active: currentNsuids.size, partial, ...stats };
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
  } else if (args["backfill-genres"]) {
    backfillGenres({ folder }).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  } else {
    run({
      folder,
      all: Boolean(args.all),
      newest: Boolean(args.new),
      maxPages: args["max-pages"] ? Number(args["max-pages"]) : US_NEW_MAX_PAGES,
      expectNew: args["expect-new"] ? Number(args["expect-new"]) : 0,
      enrich: args.enrich ? true : undefined,
    }).catch((error) => {
      console.error(error);
      process.exit(1);
    });
  }
}

module.exports = {
  US_ALL_FILTERS,
  US_SALE_FILTERS,
  US_SALE_HITS_PER_PAGE,
  US_SALE_MAX_PREFIX_DEPTH,
  US_ALGOLIA_INDEX,
  US_RELEASE_INDEX,
  US_NEW_MAX_PAGES,
  nextUsSalePrefixes,
  fetchUSGamesOnSale,
  fetchUSAllGames,
  fetchUSNewGames,
  normalizeUsGenreLabels,
  usGenres,
  algoliaObjectIdFromNsuid,
  fetchGenreLabelsByObjectIds,
  backfillGenres,
  mapUsHit,
  usHitOnSale,
  mergeUsRows,
  enrichProductCodes,
  extractProductCodeFromHtml,
  normalizeProductCode,
  resolveUSUrl,
  isGenericUrlKey,
  galleryScreenshots,
  run,
};
