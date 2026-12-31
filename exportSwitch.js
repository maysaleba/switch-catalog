#!/usr/bin/env node
/**
 * Export the Switch website database into static gzipped files:
 *   catalog.json.gz     - all current sale cards
 *   catalog-all.json.gz - every card (on sale and off sale) for website search
 *   first.json.gz       - top preview cards for first paint
 *   {bucket}.json.gz    - individually addressable detail buckets
 *   status.json.gz      - slug -> {country: low status}
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, ".switch-catalog");
const BUCKETS = 512;
const FIRST_PAGE = 40;
const HOME_PREVIEW_COUNT = 6;
const CHUNK_SIZE = 400;
// The "All games" (on sale + off sale) popular chunks cover only the first few
// pages so the home Trending "See all" view loads fast; deeper pages use the
// full catalog-all.json.gz on the website.
const ALL_CHUNK_COUNT = 5;
// Chunk files written by switchListFiles (deals, all-games popular, and home
// section chunks).
const CHUNK_FILE_RE = /^(?:(?:switch2-)?(?:popular(?:-all)?|new-discounts)|home-(?:trending|new-discounts|latest-switch|latest-switch2))-\d+\.json\.gz$/;

function bucketForSlug(slug, bucketCount = BUCKETS) {
  let hash = 0x811c9dc5;
  const text = String(slug || "");
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % bucketCount;
}

function writeGzip(file, value) {
  const raw = Buffer.from(JSON.stringify(value), "utf8");
  const compressed = zlib.gzipSync(raw, { level: 6 });
  fs.writeFileSync(file, compressed);
  return compressed.length;
}

function scoreValue(card) {
  const text = card?.SCORE;
  if (text == null || String(text).trim() === "") return -Infinity;
  const num = Number(text);
  return Number.isFinite(num) ? num : -Infinity;
}

function popularityValue(card) {
  const num = Number(card?.Popularity);
  return Number.isFinite(num) ? num : 0;
}

function sortStorage(cards) {
  return [...cards].sort((a, b) => {
    const sa = scoreValue(a);
    const sb = scoreValue(b);
    if (sa !== sb) return sb - sa;
    return String(a.Slug).localeCompare(String(b.Slug));
  });
}

function popularOrder(cards) {
  return [...cards].sort((a, b) => {
    const pa = popularityValue(a);
    const pb = popularityValue(b);
    if (pa !== pb) return pb - pa;
    const sa = scoreValue(a);
    const sb = scoreValue(b);
    if (sa !== sb) return sb - sa;
    return String(a.Slug).localeCompare(String(b.Slug));
  });
}

// Mirrors the website's "New Discounts" sorter, applied to the stored order:
// newest SaleStarted first, then review SCORE (missing scores compare as ties).
function newDiscountsOrder(cards) {
  return popularOrder(cards).sort((a, b) =>
    (new Date(b.SaleStarted) - new Date(a.SaleStarted)) || (b.SCORE - a.SCORE));
}

function firstPage(cards) {
  return popularOrder(cards).slice(0, FIRST_PAGE);
}

function isDealCard(card) {
  return card?.SaleStarted !== "0000-00-00";
}

// Cards built by rowBuilder carry an explicit onSale flag; older exports only
// had deal cards, so fall back to the SaleStarted check when it is missing.
function isOnSaleCard(card) {
  if (card?.onSale === true) return true;
  if (card?.onSale === false) return false;
  return Boolean(card?.SaleStarted) && isDealCard(card);
}

// Every region price field rowBuilder writes (SalePrice is the US field).
const PRICE_FIELDS = [
  "SalePrice",
  "CanadaPrice",
  "SwitzerlandPrice",
  "PeruPrice",
  "AustraliaPrice",
  "ColombiaPrice",
  "SouthafricaPrice",
  "BrazilPrice",
  "NorwayPrice",
  "PolandPrice",
  "NewZealandPrice",
  "MexicoPrice",
  "HongKongPrice",
  "KoreaPrice",
  "JapanPrice",
  "SingaporePrice",
  "MalaysiaPrice",
  "ThailandPrice",
  "PhilippinesPrice",
  "ArgentinaPrice",
];

// A card is listable when at least one region has a numeric price. Free games
// carry "0" and stay listable; delisted/unavailable products with every field
// empty would otherwise render a pointless "₱--" card.
function hasPriceData(card) {
  for (const field of PRICE_FIELDS) {
    const raw = card?.[field];
    if (raw == null) continue;
    const text = String(raw).trim();
    if (text === "") continue;
    if (Number.isFinite(Number(text))) return true;
  }
  return false;
}

function platformMatches(card, route) {
  const platform = String(card?.platform || "").trim().toLowerCase();
  if (route === "switch 2") return platform === "nintendo switch 2";
  if (route === "switch") return platform === "nintendo switch";
  return platform === route;
}

function chunks(rows, size = CHUNK_SIZE, maxChunks = Infinity) {
  const parts = [];
  for (let index = 0; index < rows.length && parts.length < maxChunks; index += size) {
    parts.push(rows.slice(index, index + size));
  }
  return parts;
}

function popularCover(cards) {
  let best;
  for (const game of cards) {
    if (!game.Image || !Number.isFinite(Number(game.Popularity))) continue;
    if (!best || Number(game.Popularity) > Number(best.Popularity)) best = game;
  }
  return best?.Image || null;
}

// Same lists as the website: /switch shows Nintendo Switch 1, /switch-2 shows
// Nintendo Switch 2. Chunk cards carry their per-country low statuses
// (LowStatuses) so the default list views never need status.json.gz.
// `allCards` (every priced card) feeds the popular-all chunks used by the
// website's "All games" view for the first few pages.
function switchListFiles(cards, status, allCards = cards) {
  const deals = cards.filter(isDealCard);
  const switchRows = deals.filter((card) => platformMatches(card, "switch"));
  const switch2Rows = deals.filter((card) => platformMatches(card, "switch 2"));
  const allSwitchRows = allCards.filter((card) => platformMatches(card, "switch"));
  const allSwitch2Rows = allCards.filter((card) => platformMatches(card, "switch 2"));
  const withStatus = (rows) =>
    rows.map((card) => ({ ...card, LowStatuses: status[card.Slug] || {} }));
  const files = new Map();
  const add = (prefix, rows, maxChunks = Infinity) => {
    chunks(rows, CHUNK_SIZE, maxChunks).forEach((part, index) => {
      files.set(`${prefix}-${index}.json.gz`, withStatus(part));
    });
  };
  // Homepage Switch sections keep their own chunk families so the home "See
  // all" views load 400-card chunks instead of the full catalogs.
  const homeTrendingRows = homeTrendingList(allCards);
  const homeNewDiscountRows = homeNewDiscountsList(deals);
  const now = new Date();
  const homeLatestSwitchRows = homeLatestList(allCards, "Nintendo Switch", now);
  const homeLatestSwitch2Rows = homeLatestList(allCards, "Nintendo Switch 2", now);
  add("popular", popularOrder(switchRows));
  add("new-discounts", newDiscountsOrder(switchRows));
  add("switch2-popular", popularOrder(switch2Rows));
  add("switch2-new-discounts", newDiscountsOrder(switch2Rows));
  add("popular-all", popularOrder(allSwitchRows), ALL_CHUNK_COUNT);
  add("switch2-popular-all", popularOrder(allSwitch2Rows), ALL_CHUNK_COUNT);
  add("home-trending", homeTrendingRows, ALL_CHUNK_COUNT);
  add("home-new-discounts", homeNewDiscountRows, ALL_CHUNK_COUNT);
  add("home-latest-switch", homeLatestSwitchRows, ALL_CHUNK_COUNT);
  add("home-latest-switch2", homeLatestSwitch2Rows, ALL_CHUNK_COUNT);
  const countChunks = (rows) => Math.min(Math.ceil(rows.length / CHUNK_SIZE), ALL_CHUNK_COUNT);
  return {
    files,
    meta: {
      total: switchRows.length,
      switch2Total: switch2Rows.length,
      allTotal: allSwitchRows.length,
      switch2AllTotal: allSwitch2Rows.length,
      homeTotalAll: allCards.length,
      allChunkCount: countChunks(allSwitchRows),
      switch2AllChunkCount: countChunks(allSwitch2Rows),
      homeTrendingTotal: homeTrendingRows.length,
      homeTrendingChunkCount: countChunks(homeTrendingRows),
      homeNewDiscountsTotal: homeNewDiscountRows.length,
      homeNewDiscountsChunkCount: countChunks(homeNewDiscountRows),
      homeLatestSwitchTotal: homeLatestSwitchRows.length,
      homeLatestSwitchChunkCount: countChunks(homeLatestSwitchRows),
      homeLatestSwitch2Total: homeLatestSwitch2Rows.length,
      homeLatestSwitch2ChunkCount: countChunks(homeLatestSwitch2Rows),
      chunkSize: CHUNK_SIZE,
      cover: popularCover(allCards),
    },
  };
}

// Home page summary: mirrors the website's trending/new selection so the home
// page can render from a few KB instead of the whole catalog.
function isValidSale(card) {
  const started = card?.SaleStarted;
  if (!started || started === "0000-00-00") return false;
  return !Number.isNaN(new Date(started).getTime());
}

function hasReviewScore(card) {
  const score = Number(card?.SCORE);
  return Number.isFinite(score) && score > 0;
}

function uniqueByTitle(cards) {
  const seen = new Set();
  return cards.filter((card) => {
    const key = String(card?.Title || "").trim().toLowerCase();
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isExcludedHomeCard(card) {
  const type = String(card?.ESRBRating || card?.dlcType || "").trim().toUpperCase();
  // The card renderer uses both labels for downloadable-content entries.
  return ["INDIVIDUAL", "DLC"].includes(type);
}

// Full home-section lists (used by the exported home chunks and sliced to the
// preview count for home.json.gz).
function homeTrendingList(cards) {
  const eligibleCards = cards.filter((card) => !isExcludedHomeCard(card));
  return uniqueByTitle(popularOrder(eligibleCards));
}

function homeNewDiscountsList(onSaleCards) {
  return uniqueByTitle(
    [...onSaleCards.filter(isValidSale)]
      .filter((card) => !isExcludedHomeCard(card))
      .filter(hasReviewScore)
      .sort((a, b) => new Date(b.SaleStarted) - new Date(a.SaleStarted) || b.SCORE - a.SCORE)
  );
}

function homeLatestList(cards, platform, now = new Date()) {
  const nowTime = now.getTime();
  return uniqueByTitle(cards.filter((card) => {
    const releaseTime = new Date(card?.ReleaseDate).getTime();
    return card?.platform === platform && !isExcludedHomeCard(card)
      && Number.isFinite(releaseTime) && releaseTime <= nowTime;
  }).sort((a, b) => {
    const releaseDifference = new Date(b.ReleaseDate) - new Date(a.ReleaseDate);
    return releaseDifference || popularityValue(b) - popularityValue(a);
  }));
}

function latestReleaseOrder(cards, platform, now = new Date()) {
  return homeLatestList(cards, platform, now).slice(0, HOME_PREVIEW_COUNT);
}

function homeSummary(cards, onSaleCards = cards, count = HOME_PREVIEW_COUNT) {
  const onSale = onSaleCards.filter(isValidSale);
  // Trending matches the website's Popular sort across every priced game, so
  // off-sale games can trend too and the /switch?show=all list agrees.
  const trending = homeTrendingList(cards).slice(0, count);
  const fresh = homeNewDiscountsList(onSale).slice(0, count);
  // count stays the on-sale deduplicated title count; totalAll is the raw
  // priced-card count (on sale + off sale) matching the /switch All games total.
  return {
    count: uniqueByTitle(onSale).length,
    totalAll: cards.length,
    trending,
    new: fresh,
    latestSwitch: latestReleaseOrder(cards, "Nintendo Switch"),
    latestSwitch2: latestReleaseOrder(cards, "Nintendo Switch 2"),
  };
}

function exportData(source, destination, { bucketCount = BUCKETS, firstCount = FIRST_PAGE } = {}) {
  if (!fs.existsSync(source)) throw new Error(`Missing Switch database: ${source}`);
  const db = new Database(source, { readonly: true, fileMustExist: true });
  let cards;
  let status;
  let count;
  try {
    const snapshot = db.prepare("SELECT count FROM snapshot").get();
    if (!snapshot) throw new Error("Missing snapshot row");
    count = snapshot.count;
    cards = db
      .prepare("SELECT payload FROM games")
      .all()
      .map((row) => JSON.parse(row.payload));
    if (!cards.length || cards.length !== count) throw new Error("Incomplete Switch database");
    status = {};
    for (const row of db.prepare("SELECT slug, country, status FROM sale_status ORDER BY slug, country").all()) {
      if (!status[row.slug]) status[row.slug] = {};
      status[row.slug][row.country] = row.status;
    }
  } finally {
    db.close();
  }

  const sorted = sortStorage(cards);
  const buckets = Array.from({ length: bucketCount }, () => []);
  for (const card of sorted) {
    buckets[bucketForSlug(card.Slug, bucketCount)].push(card);
  }
  // The deal lists (catalog.json.gz, chunks, home summary) stay deals-only so
  // browsing never pays for off-sale cards. catalog-all.json.gz additionally
  // carries every off-sale card so website search can find games that are not
  // on sale. Detail-only fields (screenshots, description, Metacritic URL,
  // store URL, and legacy fields no list component reads) are bucket-only so
  // list payloads stay small.
  const LIST_DROP_FIELDS = new Set([
    "screenshots",
    "description",
    "onSale",
    "MexPrice",
    "OpenCriticURL",
    "NumberofPlayers",
    "Trailer",
    "URL",
  ]);
  const stripListCard = (card) => {
    const out = {};
    for (const [key, value] of Object.entries(card)) {
      if (LIST_DROP_FIELDS.has(key)) continue;
      out[key] = value;
    }
    return out;
  };
  const onSaleCards = sorted.filter(isOnSaleCard);
  const listCards = onSaleCards.map(stripListCard);
  // Off-sale cards without any price data (delisted titles, unpriced DLC) are
  // not listable; they stay reachable through their detail bucket.
  const allListCards = sorted.filter(hasPriceData).map(stripListCard);
  const unpricedCount = sorted.length - allListCards.length;

  destination = path.resolve(destination);
  fs.mkdirSync(destination, { recursive: true });
  const temp = fs.mkdtempSync(path.join(destination, ".export-"));
  try {
    const allCatalogBytes = writeGzip(path.join(temp, "catalog-all.json.gz"), allListCards);
    const sizes = buckets.map((items, index) => writeGzip(path.join(temp, `${index}.json.gz`), items));
    const preview = firstPage(listCards).slice(0, firstCount);
    const firstBytes = writeGzip(path.join(temp, "first.json.gz"), preview);
    const catalogBytes = writeGzip(path.join(temp, "catalog.json.gz"), listCards);
    const homeBytes = writeGzip(path.join(temp, "home.json.gz"), homeSummary(allListCards, listCards));
    writeGzip(path.join(temp, "status.json.gz"), status);
    const lists = switchListFiles(listCards, status, allListCards);
    let chunkBytes = 0;
    for (const [name, rows] of lists.files) {
      chunkBytes += writeGzip(path.join(temp, name), rows);
    }
    const metaBytes = writeGzip(path.join(temp, "meta.json.gz"), lists.meta);

    for (const existing of fs.readdirSync(destination)) {
      if (CHUNK_FILE_RE.test(existing)) fs.rmSync(path.join(destination, existing));
    }
    for (const name of fs.readdirSync(temp)) {
      fs.renameSync(path.join(temp, name), path.join(destination, name));
    }
    const total = catalogBytes + allCatalogBytes + firstBytes + homeBytes + sizes.reduce((sum, size) => sum + size, 0);
    console.log(
      `${sorted.length} games (${onSaleCards.length} on sale, ${unpricedCount} unpriced). catalog=${catalogBytes} allCatalog=${allCatalogBytes} first=${firstBytes} home=${homeBytes} ` +
        `chunks=${lists.files.size} (${chunkBytes} bytes) meta=${metaBytes} ` +
        `median=${sizes.slice().sort((a, b) => a - b)[Math.floor(bucketCount / 2)]} max=${Math.max(...sizes)} ` +
        `total=${total} bytes`
    );
    return { count: sorted.length, onSaleCount: onSaleCards.length, unpricedCount, catalogBytes, allCatalogBytes, firstBytes, homeBytes, chunkBytes, metaBytes, total, buckets: bucketCount };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = {
    source: path.join(ROOT, "switch.sqlite"),
    output: path.resolve(__dirname, "output/switch-data"),
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--output") args.output = argv[++i];
    else if (arg.startsWith("--output=")) args.output = arg.slice(9);
    else if (arg === "--source") args.source = argv[++i];
    else if (arg.startsWith("--source=")) args.source = arg.slice(9);
    else positional.push(arg);
  }
  if (positional[0]) args.source = positional[0];
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  try {
    exportData(path.resolve(args.source), args.output);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  BUCKETS,
  FIRST_PAGE,
  HOME_PREVIEW_COUNT,
  CHUNK_SIZE,
  ALL_CHUNK_COUNT,
  CHUNK_FILE_RE,
  bucketForSlug,
  isDealCard,
  isOnSaleCard,
  hasPriceData,
  PRICE_FIELDS,
  scoreValue,
  popularityValue,
  sortStorage,
  popularOrder,
  newDiscountsOrder,
  firstPage,
  homeTrendingList,
  homeNewDiscountsList,
  homeLatestList,
  homeSummary,
  switchListFiles,
  exportData,
};
