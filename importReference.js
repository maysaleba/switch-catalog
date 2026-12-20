#!/usr/bin/env node
/**
 * Import HowLongToBeat and Metacritic reference datasets into SQLite.
 * Run after replacing hltb.json or metacritic_switch.csv.
 */

const fs = require("fs");
const path = require("path");
const { ROOT, close } = require("./db");
const referenceDb = require("./referenceDb");
const { parseMetacriticCsv } = require("./migration/seedFromLegacy");

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function run({
  folder = ROOT,
  hltbPath = path.resolve(__dirname, "../switch-games/hltb.json"),
  metacriticPath = path.resolve(__dirname, "../switch-games/metacritic_switch.csv"),
  log = console.log,
} = {}) {
  const result = {};
  if (hltbPath && fs.existsSync(hltbPath)) {
    const rows = readJson(hltbPath);
    if (!Array.isArray(rows)) throw new Error(`Expected array in ${hltbPath}`);
    const db = referenceDb.openHltb(folder);
    try {
      result.hltb = referenceDb.replaceHltb(db, rows);
      log(`hltb: imported ${result.hltb} rows`);
    } finally {
      close(db);
    }
  } else {
    log(`skip hltb: ${hltbPath} not found`);
  }

  if (metacriticPath && fs.existsSync(metacriticPath)) {
    const rows = parseMetacriticCsv(fs.readFileSync(metacriticPath, "utf8"));
    const db = referenceDb.openMetacritic(folder);
    try {
      result.metacritic = referenceDb.replaceMetacritic(db, rows);
      log(`metacritic: imported ${result.metacritic} rows`);
    } finally {
      close(db);
    }
  } else {
    log(`skip metacritic: ${metacriticPath} not found`);
  }

  return result;
}

function parseArgs(argv) {
  const args = {
    folder: ROOT,
    hltb: path.resolve(__dirname, "../switch-games/hltb.json"),
    metacritic: path.resolve(__dirname, "../switch-games/metacritic_switch.csv"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice(9);
    else if (arg === "--hltb") args.hltb = argv[++i];
    else if (arg.startsWith("--hltb=")) args.hltb = arg.slice(7);
    else if (arg === "--metacritic") args.metacritic = argv[++i];
    else if (arg.startsWith("--metacritic=")) args.metacritic = arg.slice(13);
  }
  return args;
}

if (require.main === module) {
  try {
    const args = parseArgs(process.argv.slice(2));
    run({
      folder: path.resolve(args.folder),
      hltbPath: path.resolve(args.hltb),
      metacriticPath: path.resolve(args.metacritic),
    });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { run };
