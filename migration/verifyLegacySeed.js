"use strict";

/**
 * Verify the seeded SQLite state against the legacy switch-games JSON files.
 * Exits non-zero when any region master, price cache entry, or lowest record
 * differs from its legacy source.
 */

const fs = require("fs");
const path = require("path");
const { isDeepStrictEqual } = require("util");

const { ROOT, close } = require("../db");
const catalogDb = require("../catalogDb");
const gamesDb = require("../gamesDb");
const pricesDb = require("../pricesDb");
const lowestDb = require("../lowestDb");
const referenceDb = require("../referenceDb");
const { gameKey } = require("../slug");
const { parseMetacriticCsv, REGION_FILES } = require("./seedFromLegacy");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function parseArgs(argv) {
  const args = { source: path.resolve(__dirname, "../../switch-games"), folder: ROOT };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--source") args.source = argv[++i];
    else if (arg.startsWith("--source=")) args.source = arg.slice("--source=".length);
    else if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice("--folder=".length);
  }
  return args;
}

function verify({ source, folder = ROOT } = {}) {
  const legacy = path.resolve(source);
  const state = path.resolve(folder);
  let failures = 0;
  const report = [];

  // Region masters
  const catalog = catalogDb.openCatalog(state);
  try {
    for (const config of REGION_FILES) {
      const file = path.join(legacy, config.master);
      if (!fs.existsSync(file)) continue;
      const legacyRows = readJson(file);
      const dbRows = catalogDb.getRegionRecords(catalog, config.region);
      const byId = new Map(dbRows.map((row) => [catalogDb.nsuidOf(config.region, row), row]));
      let mismatches = 0;
      for (const row of legacyRows) {
        if (!isDeepStrictEqual(byId.get(catalogDb.nsuidOf(config.region, row)), row)) mismatches += 1;
      }
      const ok = legacyRows.length === dbRows.length && mismatches === 0;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} region ${config.region}: legacy=${legacyRows.length} db=${dbRows.length} mismatches=${mismatches}`);
    }
  } finally {
    close(catalog);
  }

  // Price cache
  const priceFile = path.join(legacy, "output/merged_enriched_with_prices.json");
  if (fs.existsSync(priceFile)) {
    const legacyEntries = readJson(priceFile);
    const db = pricesDb.openPrices(state);
    try {
      const dbMap = new Map(pricesDb.loadPrices(db).map((entry) => [entry.key, entry.prices]));
      let mismatches = 0;
      for (const entry of legacyEntries) {
        if (!isDeepStrictEqual(dbMap.get(entry.key), entry.prices)) mismatches += 1;
      }
      const ok = legacyEntries.length === dbMap.size && mismatches === 0;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} prices: legacy=${legacyEntries.length} db=${dbMap.size} mismatches=${mismatches}`);
    } finally {
      close(db);
    }
  }

  // Lowest prices + current sales
  const lowestFile = path.join(legacy, "output/lowest_prices.json");
  if (fs.existsSync(lowestFile)) {
    const legacyLowest = readJson(lowestFile);
    const db = lowestDb.openLowest(state);
    try {
      const dbLowest = lowestDb.loadLowest(db);
      let mismatches = 0;
      for (const key of Object.keys(legacyLowest)) {
        if (!isDeepStrictEqual(dbLowest[key], legacyLowest[key])) mismatches += 1;
      }
      const ok = Object.keys(legacyLowest).length === Object.keys(dbLowest).length && mismatches === 0;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} lowest: legacy=${Object.keys(legacyLowest).length} db=${Object.keys(dbLowest).length} mismatches=${mismatches}`);
    } finally {
      close(db);
    }
  }

  // Games archive coverage
  const mergedFile = path.join(legacy, "output/merged_enriched.json");
  if (fs.existsSync(mergedFile)) {
    const merged = readJson(mergedFile);
    const keys = new Set(merged.map(gameKey).filter(Boolean));
    const db = gamesDb.openGames(state);
    try {
      const counts = gamesDb.countGames(db);
      const missing = [...keys].filter((key) => !gamesDb.getGame(db, key));
      const ok = missing.length === 0 && counts.total === keys.size;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} games: mergedKeys=${keys.size} archived=${counts.total} latest=${counts.latest} missing=${missing.length}`);
    } finally {
      close(db);
    }
  }

  // Reference datasets
  const hltbFile = path.join(legacy, "hltb.json");
  if (fs.existsSync(hltbFile)) {
    const rows = readJson(hltbFile);
    const db = referenceDb.openHltb(state);
    try {
      const count = referenceDb.countHltb(db);
      const ok = count === rows.length;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} hltb: legacy=${rows.length} db=${count}`);
    } finally {
      close(db);
    }
  }
  const metacriticFile = path.join(legacy, "metacritic_switch.csv");
  if (fs.existsSync(metacriticFile)) {
    const rows = parseMetacriticCsv(fs.readFileSync(metacriticFile, "utf8"));
    const db = referenceDb.openMetacritic(state);
    try {
      const count = referenceDb.countMetacritic(db);
      const ok = count === rows.length;
      if (!ok) failures += 1;
      report.push(`${ok ? "ok" : "FAIL"} metacritic: legacy=${rows.length} db=${count}`);
    } finally {
      close(db);
    }
  }

  return { failures, report };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const { failures, report } = verify(args);
  for (const line of report) console.log(line);
  console.log(failures ? `FAILED: ${failures} check(s)` : "All legacy seed checks passed.");
  process.exit(failures ? 1 : 0);
}

module.exports = { verify };
