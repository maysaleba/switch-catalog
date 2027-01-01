"use strict";

/**
 * Website row builder ported from switch-games/sync_build_csvjson.js.
 * Produces the row objects consumed by the React website.
 */

const dayjs = require("dayjs");
const utc = require("dayjs/plugin/utc");
const { entryKey } = require("./slug");

// Format dates in UTC (matching the UTC CI runners that produced the legacy
// data) so local runs never shift SaleEnds/SaleStarted by a day.
dayjs.extend(utc);

// human-readable output keys per region for sale prices
const REGION_KEY_MAP = {
  US: "SalePrice",
  MX: "MexicoPrice",
  BR: "BrazilPrice",
  CA: "CanadaPrice",
  CO: "ColombiaPrice",
  AR: "ArgentinaPrice",
  PE: "PeruPrice",
  AU: "AustraliaPrice",
  ZA: "SouthafricaPrice",
  NZ: "NewZealandPrice",
  PL: "PolandPrice",
  NO: "NorwayPrice",
  CH: "SwitzerlandPrice",
  JP: "JapanPrice",
  KR: "KoreaPrice",
  HK: "HongKongPrice",
  MY: "MalaysiaPrice",
  SG: "SingaporePrice",
  TH: "ThailandPrice",
  PH: "PhilippinesPrice",
};

// fallback chain for "Price" (regular) column
const REGULAR_FALLBACK = ["US", "AU", "JP", "PH", "HK"];

// Countries disabled from price fetching; ignore cached values too.
const IGNORED_PRICE_COUNTRIES = new Set(["CO", "PE", "ZA", "TH", "SG", "MY"]);

// Additional country exclusions for individual game slugs.
const PRICE_EXCLUSIONS = {
  "ghost-of-a-tale-switch": ["AR", "CO"],
  "super-meat-boy-forever-switch": ["CO"],
  "assassins-creed-anniversary-edition-mega-bundle-switch": ["AR"],
  "digimon-story-time-stranger-ultimate-edition-switch": ["HK"],
  // US-only double pack reuses the single Pokémon Sword product code / NSUID
  // prefix, so the single-game EU/JP/HK rows must never contribute prices.
  "pokemon-sword-and-pokemon-shield-double-pack-digital-version-switch": [
    "AU", "NZ", "NO", "PL", "CH", "JP", "HK",
  ],
};

function getEntryKey(e) {
  return entryKey(e);
}

function shouldExcludePrice(slug, country) {
  return (
    IGNORED_PRICE_COUNTRIES.has(country) ||
    (PRICE_EXCLUSIONS[slug]?.includes(country) ?? false)
  );
}

function getFilteredPrices(g) {
  const rawSlug = (g.urlKey || "").trim();
  const prices = structuredClone(g.prices || {});
  for (const country of Object.keys(prices)) {
    if (shouldExcludePrice(rawSlug, country)) delete prices[country];
  }
  return prices;
}

function isPreorderPrice(price) {
  return String(price?.sales_status ?? "").trim().toLowerCase() === "preorder";
}

function isCurrentlyDiscounted(price, now = new Date()) {
  if (
    !price ||
    price.sale == null ||
    price.sale === "" ||
    price.regular == null ||
    price.regular === "" ||
    !price.sale_end
  ) {
    return false;
  }
  const sale = Number(price.sale);
  const regular = Number(price.regular);
  const end = new Date(price.sale_end);
  if (
    !Number.isFinite(sale) ||
    !Number.isFinite(regular) ||
    sale >= regular ||
    Number.isNaN(end.getTime()) ||
    end <= now
  ) {
    return false;
  }
  if (price.sale_start) {
    const start = new Date(price.sale_start);
    if (Number.isNaN(start.getTime()) || start > now) return false;
  }
  return true;
}

function attachPricesFromCache(merged, priceCache, now = new Date()) {
  const priceByKey = new Map();
  for (const row of priceCache || []) {
    const key = row.key || getEntryKey(row);
    if (!key) continue;
    const mergedPrices = priceByKey.get(key) || {};
    for (const [country, price] of Object.entries(row.prices || {})) {
      const current = mergedPrices[country];
      if (!current || isCurrentlyDiscounted(price, now) || !isCurrentlyDiscounted(current, now)) {
        mergedPrices[country] = price;
      }
    }
    priceByKey.set(key, mergedPrices);
  }
  for (const g of merged) {
    const key = getEntryKey(g);
    g.prices = priceByKey.get(key) || {};
  }
  return merged;
}

function buildNintendoUrl(u) {
  if (!u) return "";
  const s = String(u).trim();
  if (!s) return "";
  if (s.startsWith("https")) return s;
  const p = s.startsWith("/") ? s : `/${s}`;
  return `https://www.nintendo.com${p}`;
}

function toNumber(val) {
  if (val == null) return NaN;
  if (typeof val === "number") return val;
  const s = String(val).trim();
  if (!s) return NaN;
  const num = s.replace(/[^\d.,-]/g, "").replace(",", ".");
  return Number(num);
}

function computeMaxPercentOffAcrossRegions(pricesObj) {
  let best = 0;
  for (const [, p] of Object.entries(pricesObj || {})) {
    if (!p) continue;
    const sale = toNumber(p.sale);
    const regular = toNumber(p.regular);
    if (Number.isFinite(sale) && Number.isFinite(regular) && regular > 0 && sale >= 0 && sale < regular) {
      const pct = Math.round((1 - sale / regular) * 100);
      if (pct > best) best = pct;
    }
  }
  return best > 0 ? `${best}%` : "";
}

// ---------- slug sanitize (external map + "-s" rule) ----------
function applySlugReplacements(slug, replacements) {
  if (!slug) return slug;
  if (replacements?.has(slug)) slug = replacements.get(slug);
  if (slug !== "dragon-quest-xi-s-echoes-of-an-elusive-age") {
    slug = slug.replace(/-s(?![a-zA-Z])/g, "s");
  }
  return slug;
}

// Metacritic normalization: strip trailing "-switch" or "-switch-2"
function normalizeForMetacritic(slug) {
  if (!slug) return slug;
  return slug.replace(/-switch(?:-2)?$/, "");
}

function buildImageUrl(g) {
  const imgEU = g.imageSquare_eu && g.imageSquare_eu.trim();
  const imgJP = g.imageSquare_jp && g.imageSquare_jp.trim();
  const img = g.imageSquare && g.imageSquare.trim();
  const imgPH = g.imageSquare_ph && g.imageSquare_ph.trim();
  const imgAS = g.imageSquare_as && g.imageSquare_as.trim();
  const proxy = (url) => `https://images.weserv.nl/?url=${encodeURIComponent(url)}&w=240`;
  const nsuid = String(
    g.nsuid_us ??
      g.nsuid_eu ??
      g.nsuid_jp ??
      g.nsuid_hk ??
      g.nsuid_as ??
      g.nsuid_ph ??
      g.nsuid_kr ??
      g.nsuid ??
      ""
  );
  const preferredImages = nsuid.startsWith("7001")
    ? [imgEU, img, imgPH, imgJP, imgAS]
    : [img, imgPH, imgJP, imgEU, imgAS];
  const preferredImage = preferredImages.find(Boolean);
  if (preferredImage) return proxy(preferredImage);
  if (g.imageKey) {
    if (g.imageKey.startsWith("https")) return proxy(g.imageKey);
    return `https://images.weserv.nl/?url=https://assets.nintendo.com/image/upload/${g.imageKey}&w=240`;
  }
  return "";
}

function buildMexPrice(g) {
  const imgEU = g.imageSquare_eu && g.imageSquare_eu.trim();
  const img = g.imageSquare && g.imageSquare.trim();
  if (imgEU) return imgEU;
  if (img) return img;
  if (g.imageKey) return `https://assets.nintendo.com/image/upload/${g.imageKey}`;
  return "";
}

const SCREENSHOT_URL_PREFIX = "https://assets.nintendo.com/image/upload/q_auto/f_auto/dpr_2.0/";

// US gallery public IDs -> full-size screenshot URLs. The website derives
// smaller variants from these URLs for the carousel and preview strip.
function buildScreenshotUrls(g) {
  const list = Array.isArray(g?.screenshots) ? g.screenshots : [];
  const urls = [];
  for (const value of list) {
    const id = String(value || "").trim();
    if (!id) continue;
    const url = /^https?:\/\//i.test(id)
      ? id
      : `${SCREENSHOT_URL_PREFIX}${id.replace(/^\/+/, "")}`;
    if (!urls.includes(url)) urls.push(url);
  }
  return urls;
}

function pickRegular(prices) {
  for (const code of REGULAR_FALLBACK) {
    const p = prices?.[code];
    const regular = p?.regular;
    if (regular != null && String(regular) !== "") {
      return { code, currency: p?.regular_currency || "", value: String(regular) };
    }
  }
  return { code: "", currency: "", value: "" };
}

function ensureAllRegionKeys(row) {
  for (const label of Object.values(REGION_KEY_MAP)) {
    if (row[label] == null) row[label] = "";
  }
}

// Load Metacritic rows into a map keyed by normalized slug.
function buildMetacriticMap(rows, replacements) {
  const map = new Map();
  for (const row of rows || []) {
    const rawSlug = (row?.slug || "").trim();
    if (!rawSlug) continue;
    const norm = normalizeForMetacritic(applySlugReplacements(rawSlug, replacements));
    map.set(norm, { score: row.critic_score || "" });
  }
  return map;
}

const EMPTY_HLTB = { MainStory: "", MainExtra: "", Completionist: "", LowestPrice: "" };

const COUNTRY_REGION = {
  US: "us", MX: "us", BR: "us", CA: "us", AR: "us",
  AU: "eu", NZ: "eu", NO: "eu", PL: "eu", CH: "eu",
  JP: "jp", KR: "kr", HK: "hk", PH: "as",
};

const REGION_NSUID_FIELDS = {
  us: ["nsuid_us"],
  eu: ["nsuid_eu"],
  jp: ["nsuid_jp"],
  hk: ["nsuid_hk"],
  as: ["nsuid_as", "nsuid_ph"],
  kr: ["nsuid_kr"],
};

// Legacy "no sale" sentinel: keeps the card out of the deal lists
// (exportSwitch.isDealCard) and shows the default no-deal state on the site.
const NO_SALE_START = "0000-00-00";

function regionNsuid(entry, region) {
  for (const field of REGION_NSUID_FIELDS[region] || []) {
    const value = entry?.[field];
    if (value != null && String(value).trim() !== "") {
      let nsuid = String(value).trim();
      if (region === "jp") nsuid = nsuid.replace(/^D/i, "");
      return nsuid;
    }
  }
  return "";
}

/**
 * Whether the latest scraper run listed the game as on sale in a region.
 * Returns null when there is no membership information for that region, so
 * callers can fall back to the cached sale dates.
 */
function regionOnSale(entry, region, membership) {
  if (!membership) return null;
  const set = membership[region];
  if (!set) return null;
  const nsuid = regionNsuid(entry, region);
  return Boolean(nsuid) && set.has(nsuid);
}

function isCountryOnSale(entry, country, price, now, membership) {
  if (!isCurrentlyDiscounted(price, now)) return false;
  const region = COUNTRY_REGION[country];
  if (!region) return true;
  const listed = regionOnSale(entry, region, membership);
  return listed == null ? true : listed;
}

function buildRowFromSource(g, {
  matchHltb,
  metaMap,
  replacements,
  popularity,
  now = new Date(),
  membership = null,
} = {}) {
  const rawSlug = (g.urlKey || "").trim();
  const prices = getFilteredPrices(g);
  const isPreorder = Object.values(prices).some(isPreorderPrice);

  // On-sale countries: cached discount still active AND (when membership data
  // exists) the latest scraper run still lists the game for that region.
  const activePrices = {};
  for (const [country, p] of Object.entries(prices)) {
    if (isCountryOnSale(g, country, p, now, membership)) activePrices[country] = p;
  }
  const onSale = Object.keys(activePrices).length > 0;

  const saleEnds = [];
  const saleStarts = [];
  for (const [, p] of Object.entries(activePrices)) {
    if (p?.sale_end) saleEnds.push(dayjs(p.sale_end));
    if (p?.sale_start) saleStarts.push(dayjs(p.sale_start));
  }
  const SaleEnds = saleEnds.length
    ? saleEnds.sort((a, b) => a - b)[0].utc().format("YYYY-MM-DD")
    : "";
  const SaleStarted = saleStarts.length
    ? dayjs(Math.max(...saleStarts)).utc().format("YYYY-MM-DD")
    : "";
  const PercentOff = onSale ? computeMaxPercentOffAcrossRegions(activePrices) : "";
  // Per-region regular prices for countries currently on sale, so the website
  // can strike each region's own regular price instead of one shared value.
  // Countries not on sale already carry their regular price in the region
  // price field, so they need no entry here.
  const regularPrices = {};
  for (const [country, p] of Object.entries(activePrices)) {
    const regular = p?.regular;
    if (regular != null && String(regular) !== "") regularPrices[country] = String(regular);
  }
  const hltb = matchHltb ? matchHltb(g.title || "") : EMPTY_HLTB;
  const Image = buildImageUrl(g);
  const MexPrice = buildMexPrice(g);
  const Screenshots = buildScreenshotUrls(g);
  const regularPick = pickRegular(prices);
  const metaSlug = normalizeForMetacritic(applySlugReplacements(rawSlug, replacements));

  // Region price display: the active sale price where the game is on sale,
  // otherwise the regular price (never a stale/expired sale price). Off-sale
  // pages keep the regular prices so the site can still rank the regions.
  // The US field (`SalePrice`) is built the same way: an on-sale card whose
  // sale does not include the US still shows the US regular price instead of
  // going blank, matching every other region field.
  const regionPrice = (country) => {
    const p = prices?.[country];
    if (!p) return "";
    if (activePrices[country]) return p.sale ?? p.regular ?? "";
    return p.regular ?? "";
  };

  const row = {
    CanadaPrice: regionPrice("CA"),
    SCORE: "",
    SaleEnds,
    LowestPrice: hltb.LowestPrice,
    SaleStarted: onSale ? SaleStarted : NO_SALE_START,
    description: g.description ? String(g.description).trim() : "",
    Image,
    NewZealandPrice: regionPrice("NZ"),
    URL: buildNintendoUrl(g.url),
    platform: g.platform || "",
    MainStory: hltb.MainStory,
    Trailer: "",
    PeruPrice: regionPrice("PE"),
    PercentOff,
    Completionist: hltb.Completionist,
    genre: Array.isArray(g.genres) ? g.genres.join(", ") : g.genre || "",
    ArgentinaPrice: regionPrice("AR"),
    AustraliaPrice: regionPrice("AU"),
    MexPrice,
    ColombiaPrice: regionPrice("CO"),
    SouthafricaPrice: regionPrice("ZA"),
    BrazilPrice: regionPrice("BR"),
    OpenCriticURL: "",
    Title: g.title || "",
    ESRBRating: g.dlcType || "",
    Publisher: g.publisher || "",
    ReleaseDate: g.releaseDate || "",
    Slug: rawSlug,
    PolandPrice: regionPrice("PL"),
    NumberofPlayers: "https://shope.ee/5ALD8alAHo",
    NorwayPrice: regionPrice("NO"),
    Price: regularPick.value,
    Currency: regularPick.currency,
    RegularPrices: regularPrices,
    MexicoPrice: regionPrice("MX"),
    MainExtra: hltb.MainExtra,
    SalePrice: regionPrice("US"),
    Popularity: popularity ?? null,
    screenshots: Screenshots,
    onSale,
    isPreorder,
  };

  for (const [code, label] of Object.entries(REGION_KEY_MAP)) {
    if (label === "SalePrice") continue;
    row[label] = regionPrice(code);
  }
  ensureAllRegionKeys(row);

  const meta = metaMap?.get(metaSlug);
  if (meta) row.SCORE = meta.score || "";
  row.OpenCriticURL = metaSlug
    ? `https://www.metacritic.com/game/${metaSlug}/critic-reviews/?platform=nintendo-switch`
    : "";

  return row;
}

/**
 * Build website rows from merged entries and price/reference data.
 * Every active entry gets a row (the default "no deal" page); rows currently
 * on sale carry prices, the rest only metadata. Deduplicated by match slug
 * (last entry wins).
 */
function buildRows(merged, priceCache, {
  matchHltb,
  metaMap,
  replacements,
  popularityBySlug,
  now = new Date(),
  membership = null,
  sourcesOut = null,
} = {}) {
  const attached = attachPricesFromCache(
    merged.map((row) => ({ ...row })),
    priceCache,
    now
  );
  const sourceBySlug = new Map();
  for (const g of attached) {
    if (g.active_in_base !== true) continue;
    const rawSlug = (g.urlKey || "").trim();
    const matchSlug = applySlugReplacements(rawSlug, replacements);
    if (matchSlug) sourceBySlug.set(matchSlug, g);
  }
  const rows = [];
  for (const g of sourceBySlug.values()) {
    const rawSlug = (g.urlKey || "").trim();
    const popularity = popularityBySlug ? popularityBySlug[rawSlug] : undefined;
    rows.push(
      buildRowFromSource(g, {
        matchHltb,
        metaMap,
        replacements,
        popularity: popularity == null ? null : String(popularity),
        now,
        membership,
      })
    );
    if (sourcesOut) sourcesOut.push(g);
  }
  return rows;
}

module.exports = {
  REGION_KEY_MAP,
  REGULAR_FALLBACK,
  IGNORED_PRICE_COUNTRIES,
  PRICE_EXCLUSIONS,
  getEntryKey,
  shouldExcludePrice,
  getFilteredPrices,
  isPreorderPrice,
  isCurrentlyDiscounted,
  attachPricesFromCache,
  buildNintendoUrl,
  toNumber,
  computeMaxPercentOffAcrossRegions,
  applySlugReplacements,
  normalizeForMetacritic,
  buildImageUrl,
  buildMexPrice,
  buildScreenshotUrls,
  regionNsuid,
  regionOnSale,
  isCountryOnSale,
  COUNTRY_REGION,
  REGION_NSUID_FIELDS,
  NO_SALE_START,
  pickRegular,
  ensureAllRegionKeys,
  buildMetacriticMap,
  buildRowFromSource,
  buildRows,
};
