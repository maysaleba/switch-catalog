#!/usr/bin/env node
/**
 * Verify the Switch static export before publishing. No network required.
 */

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, ".switch-catalog");
const { BUCKETS, switchListFiles, hasPriceData, CHUNK_FILE_RE } = require("./exportSwitch");

function readGzipJson(file) {
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8"));
}

function verify({ folder = ROOT, dataDir = path.resolve(__dirname, "output/switch-data") } = {}) {
  const failures = [];
  const report = [];
  const dbFile = path.join(folder, "switch.sqlite");
  if (!fs.existsSync(dbFile)) failures.push(`missing ${dbFile}`);
  let count = 0;
  let onSaleCount = null;
  if (fs.existsSync(dbFile)) {
    const db = new Database(dbFile, { readonly: true, fileMustExist: true });
    try {
      const integrity = db.pragma("integrity_check");
      if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") {
        failures.push("switch.sqlite failed integrity_check");
      }
      if (db.pragma("foreign_key_check").length) failures.push("switch.sqlite foreign_key_check failed");
      const snapshot = db.prepare("SELECT count FROM snapshot").get();
      if (!snapshot || !snapshot.count) failures.push("switch.sqlite missing/empty snapshot");
      else count = snapshot.count;
      const actual = db.prepare("SELECT count(*) AS n FROM games").get().n;
      if (actual !== count) failures.push(`games count ${actual} != snapshot ${count}`);
      onSaleCount = db.prepare("SELECT count(*) AS n FROM games WHERE sale_started IS NOT NULL").get().n;
      report.push(`ok switch.sqlite: ${actual} games (${onSaleCount} on sale)`);
    } finally {
      db.close();
    }
  }

  const required = [
    "catalog.json.gz",
    "catalog-all.json.gz",
    "first.json.gz",
    "home.json.gz",
    "status.json.gz",
    "meta.json.gz",
  ];
  for (const name of required) {
    const file = path.join(dataDir, name);
    if (!fs.existsSync(file)) failures.push(`missing ${name}`);
  }

  const catalogFile = path.join(dataDir, "catalog.json.gz");
  let catalog = [];
  if (fs.existsSync(catalogFile)) {
    catalog = readGzipJson(catalogFile);
    if (!Array.isArray(catalog) || !catalog.length) failures.push("catalog is empty or invalid");
    if (onSaleCount != null && catalog.length !== onSaleCount) {
      failures.push(`catalog ${catalog.length} != on-sale ${onSaleCount}`);
    }
    const offSale = catalog.find(
      (card) => !card?.SaleStarted || card.SaleStarted === "0000-00-00"
    );
    if (offSale) failures.push(`catalog contains off-sale card: ${offSale.Slug}`);
    const slugs = new Set(catalog.map((card) => card.Slug));
    if (slugs.size !== catalog.length) failures.push("catalog has duplicate slugs");
    report.push(`ok catalog.json.gz: ${catalog.length} cards`);
  }

  const allCatalogFile = path.join(dataDir, "catalog-all.json.gz");
  let allCatalog = [];
  if (fs.existsSync(allCatalogFile)) {
    allCatalog = readGzipJson(allCatalogFile);
    if (!Array.isArray(allCatalog) || !allCatalog.length) {
      failures.push("catalog-all is empty or invalid");
      allCatalog = [];
    } else {
      const slugs = new Set(allCatalog.map((card) => card.Slug));
      if (slugs.size !== allCatalog.length) failures.push("catalog-all has duplicate slugs");
      report.push(`ok catalog-all.json.gz: ${allCatalog.length} cards`);
    }
  }

  const firstFile = path.join(dataDir, "first.json.gz");
  if (fs.existsSync(firstFile)) {
    const first = readGzipJson(firstFile);
    if (!Array.isArray(first) || !first.length) failures.push("first.json.gz invalid");
    report.push(`ok first.json.gz: ${first.length} cards`);
  }

  const homeFile = path.join(dataDir, "home.json.gz");
  if (fs.existsSync(homeFile)) {
    const home = readGzipJson(homeFile);
    const lists = [home?.trending, home?.new];
    if (!home || typeof home !== "object" || Array.isArray(home)) failures.push("home.json.gz invalid");
    else if (!Number.isFinite(home.count) || home.count < 0) failures.push("home.json.gz count invalid");
    else if (home.totalAll != null && (!Number.isFinite(home.totalAll) || home.totalAll <= 0)) {
      failures.push("home.json.gz totalAll invalid");
    }
    else if (lists.some((list) => !Array.isArray(list))) failures.push("home.json.gz lists invalid");
    else if (lists.some((list) => list.some((card) => !card?.Slug))) {
      failures.push("home.json.gz card missing Slug");
    } else {
      report.push(
        `ok home.json.gz: ${home.count} titles, ${home.trending.length} trending, ${home.new.length} new`
      );
    }
  }

  const statusFile = path.join(dataDir, "status.json.gz");
  let status = null;
  if (fs.existsSync(statusFile)) {
    status = readGzipJson(statusFile);
    if (!status || typeof status !== "object" || Array.isArray(status)) {
      failures.push("status.json.gz invalid");
    } else {
      report.push(`ok status.json.gz: ${Object.keys(status).length} slugs`);
    }
  }

  const metaFile = path.join(dataDir, "meta.json.gz");
  if (fs.existsSync(metaFile)) {
    const meta = readGzipJson(metaFile);
    if (!meta || typeof meta !== "object" || Array.isArray(meta)
        || !Number.isFinite(meta.total) || !Number.isFinite(meta.switch2Total)
        || !Number.isFinite(meta.chunkSize)) {
      failures.push("meta.json.gz invalid");
    } else {
      report.push(`ok meta.json.gz: ${meta.total} games, ${meta.switch2Total} Switch 2`);
    }
  }

  if (catalog.length && status) {
    const expected = switchListFiles(catalog, status, allCatalog);
    if (fs.existsSync(metaFile)) {
      const meta = readGzipJson(metaFile);
      if (JSON.stringify(meta) !== JSON.stringify(expected.meta)) {
        failures.push("meta.json.gz does not match catalog");
      }
    }
    const actualNames = fs.readdirSync(dataDir)
      .filter((name) => CHUNK_FILE_RE.test(name))
      .sort();
    const expectedNames = [...expected.files.keys()].sort();
    if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames)) {
      failures.push(`chunk files ${actualNames.length} != expected ${expectedNames.length}`);
    } else {
      for (const name of expectedNames) {
        const rows = readGzipJson(path.join(dataDir, name));
        if (JSON.stringify(rows) !== JSON.stringify(expected.files.get(name))) {
          failures.push(`${name} does not match catalog order`);
        }
      }
      report.push(`ok chunks: ${expectedNames.length} files (${expected.meta.total} switch / ${expected.meta.switch2Total} switch-2)`);
    }
  }

  let total = 0;
  let pricedTotal = 0;
  const bucketSlugs = new Set();
  let missingBuckets = 0;
  for (let i = 0; i < BUCKETS; i++) {
    const file = path.join(dataDir, `${i}.json.gz`);
    if (!fs.existsSync(file)) {
      missingBuckets++;
      continue;
    }
    const items = readGzipJson(file);
    if (!Array.isArray(items)) {
      failures.push(`bucket ${i} invalid`);
      continue;
    }
    total += items.length;
    for (const item of items) {
      if (!item?.Slug) failures.push(`bucket ${i} item missing Slug`);
      else if (bucketSlugs.has(item.Slug)) failures.push(`duplicate slug across buckets: ${item.Slug}`);
      else bucketSlugs.add(item.Slug);
      if (hasPriceData(item)) pricedTotal++;
    }
  }
  if (missingBuckets) failures.push(`missing ${missingBuckets} bucket files`);
  if (total !== count) failures.push(`bucket total ${total} != snapshot ${count}`);
  report.push(`ok buckets: ${BUCKETS - missingBuckets}/${BUCKETS} files, ${total} records (${pricedTotal} priced)`);
  for (const card of allCatalog) {
    if (!bucketSlugs.has(card.Slug)) failures.push(`catalog-all card not in buckets: ${card.Slug}`);
    else if (!hasPriceData(card)) failures.push(`catalog-all has unpriced card: ${card.Slug}`);
  }
  if (allCatalog.length && allCatalog.length !== pricedTotal) {
    failures.push(`catalog-all ${allCatalog.length} != priced ${pricedTotal}`);
  }

  return { failures, report, count };
}

function parseArgs(argv) {
  const args = { folder: ROOT, output: path.resolve(__dirname, "output/switch-data") };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice(9);
    else if (arg === "--output") args.output = argv[++i];
    else if (arg.startsWith("--output=")) args.output = arg.slice(9);
  }
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const { failures, report } = verify({
    folder: path.resolve(args.folder),
    dataDir: path.resolve(args.output),
  });
  for (const line of report) console.log(line);
  if (failures.length) {
    for (const failure of failures) console.error(`FAIL ${failure}`);
    process.exit(1);
  }
  console.log("All Switch export checks passed.");
}

module.exports = { verify, readGzipJson };
