#!/usr/bin/env node
/**
 * Build the self-contained Switch website database (switch.sqlite) from the
 * merged entries, price cache, lowest/status history, reference data, and
 * popularity cache. Mirrors steam-catalog/buildWebsite.py: validates and
 * replaces the database atomically, then exports static gzipped files.
 */

const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const { ROOT, close, dbPath } = require("./db");
const schema = require("./schema");
const catalogDb = require("./catalogDb");
const pricesDb = require("./pricesDb");
const lowestDb = require("./lowestDb");
const referenceDb = require("./referenceDb");
const popularityDb = require("./popularityDb");
const { createHltbMatcher } = require("./hltbMatcher");
const { loadSlugReplacements } = require("./slug");
const rowBuilder = require("./rowBuilder");
const exportSwitch = require("./exportSwitch");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// Latest completed scraper membership per region; null when the catalog state
// is absent (row building then falls back to cached sale dates).
function loadMembership(folder) {
  const catalogFile = dbPath("catalog", folder);
  if (!fs.existsSync(catalogFile)) return null;
  const catalog = catalogDb.openCatalog(folder);
  try {
    const membership = catalogDb.getLatestMembership(catalog);
    // EU's listing is the whole EU catalog, and Solr's `price_has_discount_b`
    // only reflects the core EU store — it misses discounts that exist only in
    // AU/NZ/NO/PL/CH. Using it as a sale gate would hide those real discounts,
    // so fall back to the cached sale window for EU countries.
    delete membership.eu;
    return membership;
  } finally {
    close(catalog);
  }
}

function compareRowsForStorage(a, b) {
  const scoreA = Number(a.SCORE);
  const scoreB = Number(b.SCORE);
  const na = Number.isFinite(scoreA) && String(a.SCORE).trim() !== "" ? scoreA : -Infinity;
  const nb = Number.isFinite(scoreB) && String(b.SCORE).trim() !== "" ? scoreB : -Infinity;
  if (na !== nb) return nb - na;
  return String(a.Slug).localeCompare(String(b.Slug));
}

function build({
  folder = ROOT,
  entriesPath = path.resolve(__dirname, "output/merged_enriched.json"),
  replacementsPath = path.resolve(__dirname, "slug_replacements.txt"),
  now = new Date(),
  popularityMaxAgeSeconds = 86400,
} = {}) {
  if (!fs.existsSync(entriesPath)) throw new Error(`Missing merged entries: ${entriesPath}`);
  const merged = readJson(entriesPath);
  if (!Array.isArray(merged) || merged.length === 0) {
    throw new Error("Expected a non-empty merged entry array");
  }

  const pricesConn = pricesDb.openPrices(folder);
  let priceCache;
  try {
    priceCache = pricesDb.loadPrices(pricesConn);
  } finally {
    close(pricesConn);
  }

  const hltbConn = referenceDb.openHltb(folder);
  let hltbRows;
  try {
    hltbRows = referenceDb.loadHltb(hltbConn);
  } finally {
    close(hltbConn);
  }

  const metaConn = referenceDb.openMetacritic(folder);
  let metaRows;
  try {
    metaRows = referenceDb.loadMetacritic(metaConn);
  } finally {
    close(metaConn);
  }

  const popConn = popularityDb.openPopularity(folder);
  let popularityBySlug;
  try {
    popularityBySlug = popularityDb.loadPopularity(popConn, {
      maxAgeSeconds: popularityMaxAgeSeconds,
      nowSeconds: Math.floor(now.getTime() / 1000),
    });
  } finally {
    close(popConn);
  }

  const lowestConn = lowestDb.openLowest(folder);
  let currentSales;
  try {
    currentSales = lowestDb.loadCurrentSales(lowestConn);
  } finally {
    close(lowestConn);
  }

  const replacements = loadSlugReplacements(replacementsPath);
  const matchHltb = createHltbMatcher(hltbRows);
  const metaMap = rowBuilder.buildMetacriticMap(metaRows, replacements);
  const membership = loadMembership(folder);
  const sources = [];
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb,
    metaMap,
    replacements,
    popularityBySlug,
    now,
    membership,
    sourcesOut: sources,
  });
  if (!rows.length) throw new Error("Expected at least one game to build");
  if (!rows.some((row) => row.onSale)) {
    throw new Error("No currently discounted games to build");
  }

  // Align source entry with each built row for price export, and drop any
  // duplicate raw slug (last row wins, matching the legacy slug map).
  const sourceBySlug = new Map();
  const rowBySlug = new Map();
  for (let i = 0; i < rows.length; i++) {
    if (!rows[i].Slug) continue;
    sourceBySlug.set(rows[i].Slug, sources[i]);
    rowBySlug.set(rows[i].Slug, rows[i]);
  }
  const uniqueRows = [...rowBySlug.values()];
  uniqueRows.sort(compareRowsForStorage);
  rows.length = 0;
  rows.push(...uniqueRows);

  const output = dbPath("website", folder);
  fs.mkdirSync(folder, { recursive: true });
  const tempDir = fs.mkdtempSync(path.join(folder, ".build-"));
  const tempPath = path.join(tempDir, "switch.sqlite");
  const generated = now.toISOString();

  try {
    const db = new Database(tempPath);
    try {
      db.pragma("journal_mode = DELETE");
      db.pragma("foreign_keys = ON");
      db.exec(schema.WEBSITE);

      const insertGame = db.prepare(
        `INSERT INTO games(
           slug, title, platform, genre, image, url, sale_ends, sale_started, percent_off,
           price, currency, popularity, score, metacritic_url, main_story, main_extra,
           completionist, lowest_url, payload
         ) VALUES (
           @slug, @title, @platform, @genre, @image, @url, @sale_ends, @sale_started,
           @percent_off, @price, @currency, @popularity, @score, @metacritic_url,
           @main_story, @main_extra, @completionist, @lowest_url, @payload
         )`
      );
      const insertPrice = db.prepare(
        `INSERT INTO prices(slug, country, sale, regular, sale_currency, regular_currency, sale_start, sale_end)
         VALUES (@slug, @country, @sale, @regular, @sale_currency, @regular_currency, @sale_start, @sale_end)`
      );
      const insertStatus = db.prepare(
        "INSERT INTO sale_status(slug, country, status) VALUES (?,?,?)"
      );

      let insertedRows = 0;
      const write = db.transaction(() => {
        db.prepare("INSERT INTO snapshot(started, generated, count) VALUES (?,?,?)").run(
          generated,
          generated,
          rows.length
        );
        const seenSlugs = new Set();
        for (const row of rows) {
          if (!row.Slug || seenSlugs.has(row.Slug)) continue;
          seenSlugs.add(row.Slug);
          insertedRows += 1;
          const popularity =
            row.Popularity == null || row.Popularity === "" ? null : Number(row.Popularity);
          insertGame.run({
            slug: row.Slug,
            title: row.Title || "",
            platform: row.platform || null,
            genre: row.genre || null,
            image: row.Image || null,
            url: row.URL || null,
            sale_ends: row.onSale ? row.SaleEnds || null : null,
            sale_started: row.onSale ? row.SaleStarted || null : null,
            percent_off: row.onSale ? row.PercentOff || null : null,
            price: row.onSale && row.Price != null ? String(row.Price) : null,
            currency: row.onSale ? row.Currency || null : null,
            popularity: Number.isFinite(popularity) ? popularity : null,
            score: row.SCORE != null && String(row.SCORE) !== "" ? String(row.SCORE) : null,
            metacritic_url: row.OpenCriticURL || null,
            main_story: row.MainStory === "" || row.MainStory == null ? null : Number(row.MainStory),
            main_extra: row.MainExtra === "" || row.MainExtra == null ? null : Number(row.MainExtra),
            completionist:
              row.Completionist === "" || row.Completionist == null
                ? null
                : Number(row.Completionist),
            lowest_url: row.LowestPrice || null,
            payload: JSON.stringify(row),
          });

          // Price rows stay limited to on-sale games; archive pages carry
          // metadata only.
          const source = row.onSale ? sourceBySlug.get(row.Slug) : null;
          const prices = source ? rowBuilder.getFilteredPrices(source) : {};
          for (const [country, price] of Object.entries(prices)) {
            if (!price || typeof price !== "object") continue;
            insertPrice.run({
              slug: row.Slug,
              country,
              sale: price.sale != null ? String(price.sale) : null,
              regular: price.regular != null ? String(price.regular) : null,
              sale_currency: price.sale_currency != null ? String(price.sale_currency) : null,
              regular_currency:
                price.regular_currency != null ? String(price.regular_currency) : null,
              sale_start: price.sale_start != null ? String(price.sale_start) : null,
              sale_end: price.sale_end != null ? String(price.sale_end) : null,
            });
          }
        }

        const slugSet = new Set(rows.filter((row) => row.onSale).map((row) => row.Slug));
        for (const sale of currentSales) {
          if (!slugSet.has(sale.key)) continue;
          insertStatus.run(sale.key, sale.country, sale.status);
        }
        return insertedRows;
      });

      const inserted = write();
      if (inserted !== rows.length) throw new Error("Duplicate slugs in website build");

      if (db.pragma("integrity_check").length !== 1 || db.pragma("integrity_check")[0].integrity_check !== "ok") {
        throw new Error("Invalid website database integrity");
      }
      if (db.pragma("foreign_key_check").length) throw new Error("Invalid website foreign keys");
      const count = db.prepare("SELECT count(*) AS n FROM games").get().n;
      if (count !== rows.length) throw new Error("Website row count mismatch");
      const priceCount = db.prepare("SELECT count(*) AS n FROM prices").get().n;
      const onSaleCount = db.prepare("SELECT count(*) AS n FROM games WHERE sale_started IS NOT NULL").get().n;
      console.log(`switch.sqlite: ${count} games (${onSaleCount} on sale), ${priceCount} price rows`);
    } finally {
      db.close();
    }
    fs.renameSync(tempPath, output);
    console.log(output, rows.length, "games");
    return { output, count: rows.length, rows, generated };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const args = {
    folder: ROOT,
    entries: path.resolve(__dirname, "output/merged_enriched.json"),
    output: path.resolve(__dirname, "output/switch-data"),
    buildOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice(9);
    else if (arg === "--entries") args.entries = argv[++i];
    else if (arg.startsWith("--entries=")) args.entries = arg.slice(10);
    else if (arg === "--output") args.output = argv[++i];
    else if (arg.startsWith("--output=")) args.output = arg.slice(9);
    else if (arg === "--no-export") args.buildOnly = true;
  }
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const result = build({
      folder: path.resolve(args.folder),
      entriesPath: path.resolve(args.entries),
    });
    if (!args.buildOnly) {
      exportSwitch.exportData(result.output, path.resolve(args.output));
    }
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

module.exports = { build, compareRowsForStorage };
