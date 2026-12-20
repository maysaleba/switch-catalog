#!/usr/bin/env node
/**
 * Export the Switch website database into static gzipped files:
 *   catalog.json.gz  - all current sale cards
 *   first.json.gz    - top preview cards for first paint
 *   {bucket}.json.gz - individually addressable detail buckets
 *   status.json.gz   - slug -> {country: low status}
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, ".switch-catalog");
const BUCKETS = 512;
const FIRST_PAGE = 40;
const HOME_PREVIEW_COUNT = 6;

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

function firstPage(cards) {
  return [...cards]
    .sort((a, b) => {
      const pa = popularityValue(a);
      const pb = popularityValue(b);
      if (pa !== pb) return pb - pa;
      const sa = scoreValue(a);
      const sb = scoreValue(b);
      if (sa !== sb) return sb - sa;
      return String(a.Slug).localeCompare(String(b.Slug));
    })
    .slice(0, FIRST_PAGE);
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

function homeSummary(cards, count = HOME_PREVIEW_COUNT) {
  const onSale = cards.filter(isValidSale);
  const trending = uniqueByTitle(
    [...onSale].sort((a, b) => b.Popularity - a.Popularity)
  ).slice(0, count);
  const fresh = uniqueByTitle(
    [...onSale]
      .filter(hasReviewScore)
      .sort((a, b) => new Date(b.SaleStarted) - new Date(a.SaleStarted) || b.SCORE - a.SCORE)
  ).slice(0, count);
  return { count: uniqueByTitle(onSale).length, trending, new: fresh };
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

  destination = path.resolve(destination);
  fs.mkdirSync(destination, { recursive: true });
  const temp = fs.mkdtempSync(path.join(destination, ".export-"));
  try {
    const sizes = buckets.map((items, index) => writeGzip(path.join(temp, `${index}.json.gz`), items));
    const preview = firstPage(sorted).slice(0, firstCount);
    const firstBytes = writeGzip(path.join(temp, "first.json.gz"), preview);
    const catalogBytes = writeGzip(path.join(temp, "catalog.json.gz"), sorted);
    const homeBytes = writeGzip(path.join(temp, "home.json.gz"), homeSummary(sorted));
    writeGzip(path.join(temp, "status.json.gz"), status);

    for (const name of fs.readdirSync(temp)) {
      fs.renameSync(path.join(temp, name), path.join(destination, name));
    }
    const total = catalogBytes + firstBytes + homeBytes + sizes.reduce((sum, size) => sum + size, 0);
    console.log(
      `${sorted.length} games. catalog=${catalogBytes} first=${firstBytes} home=${homeBytes} ` +
        `median=${sizes.slice().sort((a, b) => a - b)[Math.floor(bucketCount / 2)]} max=${Math.max(...sizes)} ` +
        `total=${total} bytes`
    );
    return { count: sorted.length, catalogBytes, firstBytes, homeBytes, total, buckets: bucketCount };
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
  bucketForSlug,
  scoreValue,
  popularityValue,
  sortStorage,
  firstPage,
  homeSummary,
  exportData,
};
