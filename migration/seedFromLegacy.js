"use strict";

/**
 * One-time seed of the switch-catalog SQLite state from the legacy
 * switch-games JSON/CSV files. Safe to rerun with --force.
 */

const fs = require("fs");
const path = require("path");

const { ROOT, FILES, close } = require("../db");
const catalogDb = require("../catalogDb");
const gamesDb = require("../gamesDb");
const pricesDb = require("../pricesDb");
const lowestDb = require("../lowestDb");
const referenceDb = require("../referenceDb");
const popularityDb = require("../popularityDb");

const REGION_FILES = [
  { region: "us", master: "data/us_games_enriched.json", current: "data/us_games_enriched_current.json" },
  { region: "eu", master: "data/eu_games_enriched.json", current: "data/eu_games_enriched_current.json" },
  { region: "jp", master: "data/jp_games_enriched.json", current: "data/jp_games_enriched_current.json" },
  { region: "hk", master: "data/hk_games_enriched.json", current: "data/hk_games_enriched_current.json" },
  { region: "as", master: "data/ph_games_enriched.json", current: "data/ph_games_enriched_current.json" },
];

function readJson(file) {
  if (!fs.existsSync(file)) return null;
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseCsvLine(line) {
  const out = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          quoted = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else if (ch === '"') {
      quoted = true;
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

function parseMetacriticCsv(text) {
  const lines = String(text || "").split(/\r?\n/).filter((line) => line.trim() !== "");
  if (!lines.length) return [];
  const header = parseCsvLine(lines.shift());
  const index = Object.fromEntries(header.map((name, i) => [name.trim().toLowerCase(), i]));
  const pick = (parts, name) => {
    const i = index[name];
    return i == null ? "" : (parts[i] ?? "").trim();
  };
  return lines.map((line) => {
    const parts = parseCsvLine(line);
    return {
      id: pick(parts, "id"),
      title: pick(parts, "title"),
      slug: pick(parts, "slug"),
      release_date: pick(parts, "release date"),
      rating: pick(parts, "rating"),
      critic_score: pick(parts, "critic score"),
      genre: pick(parts, "genre"),
    };
  });
}

function latestTimestamp(rows, fields = ["last_checked_at", "last_seen_at", "first_seen_at"]) {
  let best = null;
  let bestTime = -Infinity;
  for (const row of rows || []) {
    for (const field of fields) {
      const value = row?.[field];
      if (!value) continue;
      const time = Date.parse(value);
      if (Number.isFinite(time) && time > bestTime) {
        bestTime = time;
        best = value;
      }
    }
  }
  return best;
}

// Rows stamped with the newest last_seen_at are the items observed in the
// region's latest fetch. Older *_current.json snapshots can be stale relative
// to the master, so the master timestamps are the source of truth.
function latestSeenNsuids(region, rows) {
  let latest = null;
  for (const row of rows || []) {
    if (row?.last_seen_at && (!latest || row.last_seen_at > latest)) latest = row.last_seen_at;
  }
  if (!latest) return null;
  const ids = new Set();
  for (const row of rows || []) {
    if (row?.last_seen_at === latest) {
      const nsuid = catalogDb.nsuidOf(region, row);
      if (nsuid) ids.add(nsuid);
    }
  }
  return ids.size ? ids : null;
}

function freshFolder(folder, force) {
  const existing = Object.values(FILES)
    .map((name) => path.join(folder, name))
    .filter((file) => fs.existsSync(file));
  if (!existing.length) return;
  if (!force) {
    throw new Error(
      `Destination already contains databases (${existing.map((f) => path.basename(f)).join(", ")}). ` +
        "Remove them or rerun with --force."
    );
  }
  for (const file of existing) {
    for (const suffix of ["", "-wal", "-journal", "-shm"]) {
      fs.rmSync(file + suffix, { force: true });
    }
  }
}

function migrate({ source, folder = ROOT, force = false, now = new Date() } = {}) {
  const legacyDir = path.resolve(source || path.resolve(__dirname, "../../switch-games"));
  const destination = path.resolve(folder);
  if (!fs.existsSync(legacyDir)) {
    throw new Error(`Legacy switch-games folder not found: ${legacyDir}`);
  }
  freshFolder(destination, force);
  const nowIso = now.toISOString();
  const summary = { regions: {}, prices: null, lowest: null, games: null, reference: {}, popularity: null };

  // 1) Region listings
  let latestRun = nowIso;
  const catalog = catalogDb.openCatalog(destination);
  try {
    for (const config of REGION_FILES) {
      const masterFile = path.join(legacyDir, config.master);
      const currentFile = path.join(legacyDir, config.current);
      const master = readJson(masterFile);
      if (!Array.isArray(master)) {
        console.warn(`skip region ${config.region}: missing ${config.master}`);
        continue;
      }
      const current = readJson(currentFile);
      let currentNsuids = latestSeenNsuids(config.region, master);
      if (!currentNsuids) {
        if (Array.isArray(current)) {
          currentNsuids = new Set(
            current.map((row) => catalogDb.nsuidOf(config.region, row)).filter(Boolean)
          );
        } else {
          currentNsuids = new Set(
            master
              .filter((row) => row.active_in_base === true)
              .map((row) => catalogDb.nsuidOf(config.region, row))
              .filter(Boolean)
          );
        }
      }
      const started = latestTimestamp(master) || nowIso;
      if (started > latestRun) latestRun = started;
      const result = catalogDb.saveRegionSnapshot(catalog, config.region, master, {
        started,
        generated: started,
        currentNsuids,
      });
      summary.regions[config.region] = {
        master: master.length,
        current: currentNsuids.size,
        saved: result.saved,
        fresh: result.freshSaved,
        skipped: result.skipped,
        active: catalogDb.countListings(catalog, config.region).active,
      };
      console.log(
        `region ${config.region}: master=${master.length} current=${currentNsuids.size} ` +
          `saved=${result.saved} active=${summary.regions[config.region].active} skipped=${result.skipped}`
      );
    }
  } finally {
    close(catalog);
  }

  // 2) Current price cache + offer history
  const priceEntries = readJson(path.join(legacyDir, "output/merged_enriched_with_prices.json"));
  if (Array.isArray(priceEntries)) {
    const pricesDbHandle = pricesDb.openPrices(destination);
    try {
      const checkedAt = latestRun;
      const priceRows = pricesDb.replacePrices(pricesDbHandle, priceEntries, checkedAt);
      const offerRows = pricesDb.recordOffers(pricesDbHandle, priceEntries, checkedAt);
      summary.prices = { entries: priceEntries.length, rows: priceRows, offers: offerRows };
      console.log(`prices: entries=${priceEntries.length} rows=${priceRows} offers=${offerRows}`);
    } finally {
      close(pricesDbHandle);
    }
  } else {
    console.warn("skip prices: output/merged_enriched_with_prices.json missing");
  }

  // 3) All-time lowest prices + current sale status
  const lowestData = readJson(path.join(legacyDir, "output/lowest_prices.json"));
  if (lowestData && !Array.isArray(lowestData)) {
    const lowestDbHandle = lowestDb.openLowest(destination);
    try {
      const result = lowestDb.saveLowest(lowestDbHandle, lowestData);
      summary.lowest = { games: Object.keys(lowestData).length, ...result };
      console.log(
        `lowest: games=${summary.lowest.games} lowest_rows=${result.lowestRows} current_sales=${result.saleRows}`
      );
    } finally {
      close(lowestDbHandle);
    }
  } else {
    console.warn("skip lowest: output/lowest_prices.json missing");
  }

  // 4) Permanent merged game metadata archive (games.sqlite)
  const merged = readJson(path.join(legacyDir, "output/merged_enriched.json"));
  if (Array.isArray(merged)) {
    const gamesDbHandle = gamesDb.openGames(destination);
    try {
      const result = gamesDb.archiveMerged(gamesDbHandle, merged, { started: latestRun, legacy: true });
      summary.games = { merged: merged.length, ...result };
      console.log(
        `games: merged=${merged.length} archived=${result.games} identifiers=${result.identifiers} ` +
          `skipped=${result.skipped}`
      );
    } finally {
      close(gamesDbHandle);
    }
  } else {
    console.warn("skip games archive: output/merged_enriched.json missing");
  }

  // 5) Reference datasets: HowLongToBeat + Metacritic
  const hltbRows = readJson(path.join(legacyDir, "hltb.json"));
  if (Array.isArray(hltbRows)) {
    const hltbDb = referenceDb.openHltb(destination);
    try {
      const count = referenceDb.replaceHltb(hltbDb, hltbRows);
      summary.reference.hltb = count;
      console.log(`hltb: rows=${count}`);
    } finally {
      close(hltbDb);
    }
  } else {
    console.warn("skip hltb: hltb.json missing");
  }

  const metacriticFile = path.join(legacyDir, "metacritic_switch.csv");
  if (fs.existsSync(metacriticFile)) {
    const rows = parseMetacriticCsv(fs.readFileSync(metacriticFile, "utf8"));
    const metacriticDb = referenceDb.openMetacritic(destination);
    try {
      const count = referenceDb.replaceMetacritic(metacriticDb, rows);
      summary.reference.metacritic = count;
      console.log(`metacritic: rows=${count}`);
    } finally {
      close(metacriticDb);
    }
  } else {
    console.warn("skip metacritic: metacritic_switch.csv missing");
  }

  // 6) Seed GA4 popularity cache from the last website csvjson.json
  const csvjsonFile = path.join(legacyDir, "csvjson.json");
  const csvRows = readJson(csvjsonFile);
  if (Array.isArray(csvRows)) {
    const counts = {};
    for (const row of csvRows) {
      const slug = String(row.Slug || "").trim();
      const views = Number(row.Popularity);
      if (slug && Number.isFinite(views) && views > 0) counts[slug] = views;
    }
    const fetchedAt = Math.floor(fs.statSync(csvjsonFile).mtimeMs / 1000);
    const popularityConn = popularityDb.openPopularity(destination);
    try {
      const saved = popularityDb.savePopularity(popularityConn, counts, fetchedAt);
      summary.popularity = { slugs: saved };
      console.log(`popularity: slugs=${saved}`);
    } finally {
      close(popularityConn);
    }
  } else {
    console.warn("skip popularity: csvjson.json missing");
  }

  console.log("Migration complete.");
  return summary;
}

function parseArgs(argv) {
  const args = { source: null, folder: ROOT, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") args.force = true;
    else if (arg === "--source") args.source = argv[++i];
    else if (arg.startsWith("--source=")) args.source = arg.slice("--source=".length);
    else if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice("--folder=".length);
  }
  return args;
}

if (require.main === module) {
  try {
    migrate(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { migrate, parseMetacriticCsv, REGION_FILES };
