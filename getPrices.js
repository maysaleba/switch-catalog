#!/usr/bin/env node
/**
 * Nintendo eShop price fetcher writing to prices.sqlite.
 * Port of switch-games/getPrices.js: reuses cached prices while a sale is
 * still active, fetches missing/expired regions per group, and records the
 * current cache plus offer history.
 */

const fs = require("fs");
const path = require("path");
const { ROOT, FILES, close } = require("./db");
const pricesDb = require("./pricesDb");
const { entryKey } = require("./slug");
const { sleep } = require("./scrapeUtils");
const catalogDb = require("./catalogDb");
const { COUNTRY_REGION, regionOnSale } = require("./rowBuilder");

const PRICE_GET_URL = "https://api.ec.nintendo.com/v1/price";
const PRICE_LIST_LIMIT = 50;
const PRICE_GET_LANG = "en";
const COUNTRY_POOL_SIZE = 1;
const BACKOFF_BASE_MS = 800;

const regionSets = {
  US: ["US", "MX", "BR", "CA", "AR"],
  EU: ["AU", "NZ", "NO", "PL", "CH"],
  JP: ["JP"],
  KR: ["KR"],
  HK: ["HK"],
  AS: [],
  PH: ["PH"],
};

const GROUPS = {
  us: ["US"],
  eu: ["EU"],
  asia: ["JP", "KR", "HK", "AS", "PH"],
};

function getEntryKey(e) {
  return entryKey(e);
}

function activeCountries(groupArg) {
  const group = String(groupArg || "all").toLowerCase();
  if (group !== "all" && !GROUPS[group]) {
    throw new Error(`Unknown group "${groupArg}". Use: us | eu | asia | all`);
  }
  const keys = group === "all" ? Object.keys(regionSets) : GROUPS[group];
  return new Set(keys.flatMap((key) => regionSets[key]));
}

function saleStillActive(entry, country, now = Date.now()) {
  const p = entry?.prices?.[country];
  if (!p) return false;
  if (p.sale == null || p.sale === "") return false;
  if (!p.sale_end) return false;
  const end = new Date(p.sale_end);
  if (Number.isNaN(end.getTime())) return false;
  return end.getTime() > now;
}

function mergePriceMaps(existing = {}, incoming = {}, now = Date.now()) {
  const merged = { ...existing };
  for (const [country, price] of Object.entries(incoming || {})) {
    const current = merged[country];
    const currentActive = saleStillActive({ prices: { [country]: current } }, country, now);
    const incomingActive = saleStillActive({ prices: { [country]: price } }, country, now);
    if (!current || incomingActive || !currentActive) merged[country] = price;
  }
  return merged;
}

const COUNTRY_NSUID_FIELD = {
  US: "nsuid_us",
  MX: "nsuid_us",
  BR: "nsuid_us",
  CA: "nsuid_us",
  AR: "nsuid_us",
  AU: "nsuid_eu",
  NZ: "nsuid_eu",
  NO: "nsuid_eu",
  PL: "nsuid_eu",
  CH: "nsuid_eu",
  JP: "nsuid_jp",
  KR: "nsuid_kr",
  HK: "nsuid_hk",
};

function countryNsuid(entry, country) {
  let raw;
  if (country === "PH") raw = entry?.nsuid_ph ?? entry?.nsuid_as;
  else {
    const field = COUNTRY_NSUID_FIELD[country];
    if (!field) return null;
    raw = entry?.[field];
  }
  const nsuid = normalizeNsuid(raw);
  return nsuid || null;
}

function toPriceCache(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    if (entry.active_in_base !== true) continue;
    const key = getEntryKey(entry);
    if (!key || Object.keys(entry.prices || {}).length === 0) continue;
    byKey.set(key, { key, prices: mergePriceMaps(byKey.get(key)?.prices, entry.prices) });
  }
  return Array.from(byKey.values());
}

/** key -> country -> regional NSUID that produced each cached price row. */
function toPriceSources(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    if (entry.active_in_base !== true) continue;
    const key = getEntryKey(entry);
    if (!key || Object.keys(entry.prices || {}).length === 0) continue;
    let byCountry = byKey.get(key);
    if (!byCountry) {
      byCountry = {};
      byKey.set(key, byCountry);
    }
    for (const country of Object.keys(entry.prices || {})) {
      const nsuid = countryNsuid(entry, country);
      if (nsuid) byCountry[country] = nsuid;
    }
  }
  return byKey;
}

function hydratePreviousPrices(entries, previous, previousSources = null) {
  const sourceFor = (key) =>
    previousSources instanceof Map ? previousSources.get(key) : previousSources?.[key];
  const previousByKey = new Map();
  for (const old of previous || []) {
    const key = old.key || getEntryKey(old);
    if (!key) continue;
    const existing = previousByKey.get(key);
    previousByKey.set(key, {
      ...old,
      prices: mergePriceMaps(existing?.prices, old.prices),
      sources: { ...existing?.sources, ...sourceFor(key) },
    });
  }
  let copied = 0;
  for (const entry of entries) {
    if (entry.active_in_base !== true) continue;
    const key = getEntryKey(entry);
    const old = previousByKey.get(key);
    if (!old?.prices) continue;
    const usable = {};
    for (const [country, price] of Object.entries(old.prices)) {
      const oldNsuid = old.sources?.[country];
      const currentNsuid = countryNsuid(entry, country);
      // A slug can be remapped to a different regional NSUID by a merge fix;
      // cached prices fetched for the old NSUID must not follow the slug.
      if (oldNsuid && oldNsuid !== currentNsuid) continue;
      usable[country] = price;
    }
    if (Object.keys(usable).length) {
      entry.prices = mergePriceMaps(usable, entry.prices);
      copied++;
    }
  }
  return copied;
}

// Pre-orders carry real regular/discount prices before release. They are kept
// with their `preorder` status so the website can classify and filter them.
function isPreorderStatus(status) {
  return String(status ?? "").trim().toLowerCase() === "preorder";
}

/** Normalize API row */
function formatPriceRow(row) {
  const status = row?.sales_status || null;
  const reg = row?.regular_price || {};
  const disc = row?.discount_price || {};
  const pickRaw = (p) => (p ? p.raw_value ?? null : null);
  // `not_found`, `sales_termination` and `unreleased` responses still carry a
  // placeholder regular_price of 0; only "onsale" and "preorder" rows have a
  // real price, so delisted titles never get stored as free.
  if (status && status !== "onsale" && !isPreorderStatus(status)) {
    return {
      regular: null,
      regular_currency: null,
      sale: null,
      sale_currency: null,
      sale_start: null,
      sale_end: null,
      sales_status: status,
    };
  }
  return {
    regular: pickRaw(reg),
    regular_currency: reg.currency || null,
    sale: pickRaw(disc),
    sale_currency: disc.currency || null,
    sale_start: disc.start_datetime || null,
    sale_end: disc.end_datetime || null,
    sales_status: status,
  };
}

function mergeBack(entries, country, priceRows, countryToIdToIndexes) {
  const idMap = countryToIdToIndexes[country] || {};
  let applied = 0;
  for (const row of priceRows) {
    const id = String(row?.title_id || "");
    const targets = idMap[id];
    if (!targets) continue;
    const formatted = formatPriceRow(row);
    for (const idx of targets) {
      if (!entries[idx].prices) entries[idx].prices = {};
      entries[idx].prices[country] = formatted;
      applied++;
    }
  }
  return applied;
}

function hasEnglish(value) {
  if (!value) return false;
  let tokens = [];
  if (Array.isArray(value)) tokens = value;
  else if (typeof value === "string") tokens = value.split(/[\s,;|/]+/);
  else return false;
  return tokens.some((tok) => {
    if (!tok) return false;
    const t = String(tok).trim().toLowerCase();
    return t === "en" || t === "english" || /^en([-_][a-z]+)?$/.test(t);
  });
}

function supportsEnglishForRegion(entry, region) {
  switch (region) {
    case "JP":
      return hasEnglish(entry.supportLanguage_jp);
    case "KR":
      return hasEnglish(entry.supportLanguage_kr);
    case "HK":
      return hasEnglish(entry.supportLanguage_hk);
    default:
      return true;
  }
}

function normalizeNsuid(value) {
  let text = String(value ?? "").trim();
  if (/^D\d/.test(text)) text = text.slice(1);
  return text;
}

const SCOPE_NSUID_FIELDS = [
  "nsuid_us",
  "nsuid_eu",
  "nsuid_jp",
  "nsuid_hk",
  "nsuid_as",
  "nsuid_ph",
  "nsuid_kr",
];

/** Normalize a scope (array or {nsuids:[...]}) into a Set of NSUIDs. */
function normalizeScope(scope) {
  if (!scope || typeof scope !== "object") return null;
  const raw = Array.isArray(scope) ? scope : scope.nsuids || scope.titles || null;
  if (!Array.isArray(raw)) return null;
  return new Set(raw.map(normalizeNsuid).filter(Boolean));
}

function entryNsuids(entry) {
  const ids = [];
  for (const field of SCOPE_NSUID_FIELDS) {
    const value = entry?.[field];
    if (value != null && String(value).trim() !== "") ids.push(normalizeNsuid(value));
  }
  return ids;
}

/** True when a cached regular price already exists for the country. */
function hasKnownRegular(entry, country) {
  const p = entry?.prices?.[country];
  if (!p) return false;
  return p.regular != null && String(p.regular).trim() !== "";
}

/**
 * True when a cached price row exists for the country. Rows are stored for
 * every checked NSUID, including ones with a null regular price (not sold in
 * that country), so an existing row means the country was already answered.
 */
function hasCachedPrice(entry, country) {
  const p = entry?.prices?.[country];
  return Boolean(p && typeof p === "object");
}

/** True when the cached row carries either a regular or a sale price. */
function hasAnyPrice(entry, country) {
  const p = entry?.prices?.[country];
  if (!p || typeof p !== "object") return false;
  const present = (v) => v != null && String(v).trim() !== "";
  return present(p.regular) || present(p.sale);
}

/**
 * A cached regular price of 0 without a confirmed "onsale" status predates the
 * non-onsale placeholder fix; re-check it so real free games get confirmed and
 * delisted titles are cleared.
 */
function isUnverifiedZeroPrice(entry, country) {
  const p = entry?.prices?.[country];
  if (!p || typeof p !== "object") return false;
  if (p.sale != null && String(p.sale).trim() !== "") return false;
  if (p.regular == null || String(p.regular).trim() === "") return false;
  if (Number(p.regular) !== 0) return false;
  return p.sales_status !== "onsale";
}

/**
 * Cached pre-order rows are time-sensitive: the API flips to `onsale` at
 * release, and older cache rows (or legacy rows whose pre-order prices were
 * discarded as nulls) are re-checked on cache-first runs.
 */
function isPreorderPrice(price) {
  return isPreorderStatus(price?.sales_status);
}

/** Latest on-sale membership per region from catalog.sqlite (null when absent). */
function loadMembership(folder) {
  const catalogFile = path.join(folder, FILES.catalog);
  if (!fs.existsSync(catalogFile)) return null;
  const db = catalogDb.openCatalog(folder);
  try {
    return catalogDb.getLatestMembership(db);
  } finally {
    close(db);
  }
}

/** An entry is in scope when any of its regional NSUIDs matches the set. */
function entryInScope(entry, scopeSet) {
  if (!scopeSet) return true;
  for (const id of entryNsuids(entry)) {
    if (scopeSet.has(id)) return true;
  }
  return false;
}

function buildCountryBatches(entries, {
  groupArg = "all",
  now = Date.now(),
  log = () => {},
  scope = null,
  onlyMissing = false,
  refreshAll = false,
  membership = null,
} = {}) {
  const active = activeCountries(groupArg);
  const countryToIds = {};
  const countryToIdToIndexes = {};
  const scopeSet = normalizeScope(scope);
  const scoped = Boolean(scopeSet);
  let skippedActiveKnownSales = 0;
  let skippedOutOfScope = 0;
  let skippedExisting = 0;

  // Cache-first: by default fetch a country only when it has no cached price
  // row yet, or the title is currently on sale and the cached row holds a
  // price worth refreshing. Rows that already answered "no price here" (both
  // regular and sale empty) are skipped even for on-sale titles.
  // --only-missing narrows this to rows with no regular price (missing/null),
  // skipping the on-sale refresh; --refresh-all disables the cache short-cut.
  const cacheIsSufficient = (entry, country) => {
    if (onlyMissing) return hasKnownRegular(entry, country);
    if (!hasCachedPrice(entry, country)) return false;
    if (isUnverifiedZeroPrice(entry, country)) return false;
    if (isPreorderPrice(entry?.prices?.[country])) return false;
    if (!hasAnyPrice(entry, country)) return true;
    const region = COUNTRY_REGION[country];
    if (!region) return true;
    return regionOnSale(entry, region, membership) !== true;
  };

  const upsert = (country, id, idx) => {
    if (!active.has(country)) return;
    // Pre-orders are re-checked even while their discount window is active so
    // the status flips to "onsale" once the title releases.
    if (
      !isPreorderPrice(entries[idx]?.prices?.[country]) &&
      saleStillActive(entries[idx], country, now)
    ) {
      skippedActiveKnownSales++;
      return;
    }
    if (!scoped && !refreshAll && cacheIsSufficient(entries[idx], country)) {
      skippedExisting++;
      return;
    }
    if (!countryToIds[country]) countryToIds[country] = new Set();
    if (!countryToIdToIndexes[country]) countryToIdToIndexes[country] = {};
    if (!countryToIdToIndexes[country][id]) countryToIdToIndexes[country][id] = [];
    countryToIds[country].add(id);
    countryToIdToIndexes[country][id].push(idx);
  };

  entries.forEach((e, idx) => {
    if (!e || e.active_in_base !== true) return;
    if (scopeSet && !entryInScope(e, scopeSet)) {
      skippedOutOfScope++;
      return;
    }
    if (e.nsuid_us) regionSets.US.forEach((c) => upsert(c, String(e.nsuid_us), idx));
    if (e.nsuid_eu) regionSets.EU.forEach((c) => upsert(c, String(e.nsuid_eu), idx));
    const phNsuid = e.nsuid_ph ?? e.nsuid_as;
    if (phNsuid) regionSets.PH.forEach((c) => upsert(c, String(phNsuid), idx));
    if (e.nsuid_jp && supportsEnglishForRegion(e, "JP")) {
      regionSets.JP.forEach((c) => upsert(c, String(e.nsuid_jp), idx));
    } else if (e.nsuid_jp) {
      log(`   ⤷ skip JP (no EN) for idx=${idx} title="${e.title || ""}"`);
    }
    if (e.nsuid_kr && supportsEnglishForRegion(e, "KR")) {
      regionSets.KR.forEach((c) => upsert(c, String(e.nsuid_kr), idx));
    } else if (e.nsuid_kr) {
      log(`   ⤷ skip KR (no EN) for idx=${idx} title="${e.title || ""}"`);
    }
    if (e.nsuid_hk && supportsEnglishForRegion(e, "HK")) {
      regionSets.HK.forEach((c) => upsert(c, String(e.nsuid_hk), idx));
    } else if (e.nsuid_hk) {
      log(`   ⤷ skip HK (no EN) for idx=${idx} title="${e.title || ""}"`);
    }
  });

  const countryToIdsArr = {};
  for (const [country, set] of Object.entries(countryToIds)) {
    countryToIdsArr[country] = Array.from(set);
  }
  log(`⏭️ Skipped ${skippedActiveKnownSales} country-price checks because sale_end is still active`);
  if (skippedExisting > 0) {
    log(`⏭️ Skipped ${skippedExisting} country-price checks because a cached price already exists`);
  }
  if (scopeSet) {
    log(`⏭️ Skipped ${skippedOutOfScope} entries outside the delta price scope`);
  }
  return {
    countryToIds: countryToIdsArr,
    countryToIdToIndexes,
    skippedActiveKnownSales,
    skippedOutOfScope,
    skippedExisting,
  };
}

// ---------- network ----------
async function fetchPricesPageWithRetry(country, idsChunk, { retries = 3, backoffBase = BACKOFF_BASE_MS } = {}) {
  const params = new URLSearchParams();
  params.set("country", country);
  params.set("limit", String(PRICE_LIST_LIMIT));
  params.set("lang", PRICE_GET_LANG);
  idsChunk.forEach((id) => params.append("ids", id));
  const url = `${PRICE_GET_URL}?${params.toString()}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const bodyText = await res.text().catch(() => "");
        if (res.status === 429 && attempt < retries) {
          const retryAfter = res.headers.get("retry-after");
          let waitMs;
          if (retryAfter) {
            const n = Number(retryAfter);
            waitMs = Number.isFinite(n) ? n * 1000 : backoffBase * 2 ** attempt;
          } else {
            waitMs = backoffBase * 2 ** attempt;
          }
          waitMs += Math.floor(Math.random() * 250);
          console.log(`   ⚠️  ${country} 429; waiting ${waitMs}ms`);
          await sleep(waitMs);
          continue;
        }
        throw new Error(`PRICE_get_request_failed ${res.status} ${bodyText}`);
      }
      return await res.json();
    } catch (err) {
      if (attempt === retries) throw err;
      const wait = backoffBase * 2 ** attempt + Math.floor(Math.random() * 250);
      console.log(`   ⚠️  ${country} retry ${attempt + 1} in ${wait}ms (${err.message || err})`);
      await sleep(wait);
    }
  }
}

async function getPricesForCountry(country, ids) {
  let acc = [];
  console.log(`→ Fetching ${ids.length} IDs for ${country}…`);
  for (let offset = 0; offset < ids.length; offset += PRICE_LIST_LIMIT) {
    const chunk = ids.slice(offset, offset + PRICE_LIST_LIMIT);
    const page = await fetchPricesPageWithRetry(country, chunk);
    if (Array.isArray(page?.prices)) acc = acc.concat(page.prices);
    console.log(
      `   ▸ ${country} fetched ${Math.min(offset + PRICE_LIST_LIMIT, ids.length)}/${ids.length} (acc=${acc.length})`
    );
  }
  console.log(`✓ Completed ${country} (${acc.length} rows)`);
  return { country, prices: acc };
}

async function runPool(tasks, concurrency) {
  let i = 0;
  let active = 0;
  return new Promise((resolve, reject) => {
    const next = () => {
      if (i >= tasks.length && active === 0) return resolve();
      while (active < concurrency && i < tasks.length) {
        const idx = i++;
        active++;
        Promise.resolve()
          .then(tasks[idx])
          .then(() => {
            active--;
            next();
          })
          .catch(reject);
      }
    };
    next();
  });
}

async function run({
  folder = ROOT,
  groupArg = "all",
  entriesPath = path.resolve(__dirname, "output/merged_enriched.json"),
  now = Date.now(),
  observedAt = new Date().toISOString(),
  fetchCountry = getPricesForCountry,
  scope = null,
  onlyMissing = false,
  keepPartial = false,
  refreshAll = false,
  membership = undefined,
} = {}) {
  activeCountries(groupArg); // validates the group before doing anything
  if (!fs.existsSync(entriesPath)) throw new Error(`Missing input file: ${entriesPath}`);
  const entries = JSON.parse(fs.readFileSync(entriesPath, "utf8"));
  if (!Array.isArray(entries)) throw new Error("Expected top-level array in merged_enriched.json");
  console.log(`Loaded ${entries.length} entries (group: ${groupArg})`);

  const pricesDbConn = pricesDb.openPrices(folder);
  try {
    const previous = pricesDb.loadPrices(pricesDbConn);
    const previousSources = pricesDb.loadPriceSources(pricesDbConn);
    const copied = hydratePreviousPrices(entries, previous, previousSources);
    console.log(`♻️ Reused previous prices for ${copied}/${entries.length} entries`);

    const resolvedMembership = membership === undefined ? loadMembership(folder) : membership;
    const { countryToIds, countryToIdToIndexes } = buildCountryBatches(entries, {
      groupArg,
      now,
      log: console.log,
      scope,
      onlyMissing,
      refreshAll,
      membership: resolvedMembership,
    });
    const countries = Object.keys(countryToIds).filter((c) => (countryToIds[c]?.length ?? 0) > 0);
    console.log(`Countries to fetch (${countries.length}): ${countries.join(", ") || "(none)"}`);
    countries.forEach((c) => console.log(`  - ${c}: ${countryToIds[c].length} IDs`));

    const failedCountries = [];
    const tasks = countries.map((country) => async () => {
      try {
        const { prices } = await fetchCountry(country, countryToIds[country]);
        mergeBack(entries, country, prices, countryToIdToIndexes);
        await sleep(150);
      } catch (err) {
        console.error(`❌ FAILED ${country}: ${err.message || err}`);
        failedCountries.push(country);
      }
    });
    await runPool(tasks, COUNTRY_POOL_SIZE);
    if (failedCountries.length > 0) {
      if (!keepPartial) {
        throw new Error(`Price fetching failed for: ${failedCountries.join(", ")}`);
      }
      console.warn(
        `⚠️  Keeping partial results; failed countries will stay on cached/absent prices: ${failedCountries.join(", ")}`
      );
    }

    const priceCache = toPriceCache(entries);
    const priceSources = toPriceSources(entries);
    const rows = pricesDb.replacePrices(pricesDbConn, priceCache, observedAt, priceSources);
    const offers = pricesDb.recordOffers(pricesDbConn, priceCache, observedAt);
    console.log(
      `✅ prices.sqlite: ${priceCache.length} entries, ${rows} price rows, ${offers} offer observations`
    );
    return {
      entries: entries.length,
      cacheEntries: priceCache.length,
      rows,
      offers,
      failedCountries,
    };
  } finally {
    close(pricesDbConn);
  }
}

function parseArgs(argv) {
  const args = { folder: ROOT, group: "all", entries: null, scope: null, onlyMissing: false, keepPartial: false, refreshAll: false };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice(9);
    else if (arg === "--entries") args.entries = argv[++i];
    else if (arg.startsWith("--entries=")) args.entries = arg.slice(10);
    else if (arg === "--scope") args.scope = argv[++i];
    else if (arg.startsWith("--scope=")) args.scope = arg.slice(8);
    else if (arg === "--only-missing") args.onlyMissing = true;
    else if (arg === "--keep-partial") args.keepPartial = true;
    else if (arg === "--refresh-all") args.refreshAll = true;
    else positional.push(arg);
  }
  if (positional[0]) args.group = positional[0];
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const scope = args.scope
    ? JSON.parse(fs.readFileSync(path.resolve(args.scope), "utf8"))
    : null;
  run({
    folder: path.resolve(args.folder),
    groupArg: args.group,
    entriesPath: path.resolve(args.entries || path.resolve(__dirname, "output/merged_enriched.json")),
    scope,
    onlyMissing: args.onlyMissing,
    keepPartial: args.keepPartial,
    refreshAll: args.refreshAll,
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  regionSets,
  GROUPS,
  getEntryKey,
  activeCountries,
  saleStillActive,
  normalizeNsuid,
  normalizeScope,
  entryNsuids,
  hasKnownRegular,
  hasCachedPrice,
  hasAnyPrice,
  isUnverifiedZeroPrice,
  isPreorderPrice,
  isPreorderStatus,
  loadMembership,
  entryInScope,
  mergePriceMaps,
  toPriceCache,
  toPriceSources,
  countryNsuid,
  hydratePreviousPrices,
  formatPriceRow,
  mergeBack,
  hasEnglish,
  supportsEnglishForRegion,
  buildCountryBatches,
  getPricesForCountry,
  run,
};
