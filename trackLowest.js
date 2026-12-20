#!/usr/bin/env node
/**
 * Track all-time lowest prices and current sale statuses in lowest.sqlite.
 * Port of switch-games/track_lowest.js (status rule global_php_v5).
 */

const fs = require("fs");
const path = require("path");
const { ROOT, close } = require("./db");
const pricesDb = require("./pricesDb");
const lowestDb = require("./lowestDb");

const FX_URL = "https://cdn.jsdelivr.net/npm/@fawazahmed0/currency-api@latest/v1/currencies/usd.json";
const NEW_LOW_EXCLUDED_COUNTRIES = new Set(["CO", "MY", "PE", "NZ", "SG", "ZA", "TH"]);

function activeSaleFor(price, now) {
  const sale = Number(price?.sale);
  if (price?.sale == null || price.sale === "" || !Number.isFinite(sale)) return null;
  const start = price.sale_start || null;
  const end = price.sale_end || null;
  const startTime = start ? Date.parse(start) : null;
  const endTime = end ? Date.parse(end) : NaN;
  if (start && (!Number.isFinite(startTime) || startTime > now)) return null;
  if (!Number.isFinite(endTime) || endTime <= now) return null;
  return { sale, start, end };
}

async function fetchUsdRates(fetchImpl = fetch) {
  const response = await fetchImpl(FX_URL, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Exchange-rate request failed: HTTP ${response.status}`);
  const data = await response.json();
  const rates = data?.usd;
  if (!rates || !Number.isFinite(Number(rates.php)) || Number(rates.php) <= 0) {
    throw new Error("Exchange-rate response has no valid USD→PHP rate");
  }
  return { rates, date: data.date || "unknown" };
}

function makePhpConverter(rates) {
  const phpPerUsd = Number(rates.php);
  return (amount, currency) => {
    const unitsPerUsd = Number(rates[String(currency || "").toLowerCase()]);
    if (!Number.isFinite(amount) || !Number.isFinite(unitsPerUsd) || unitsPerUsd <= 0) return null;
    return (amount / unitsPerUsd) * phpPerUsd;
  };
}

function convertRankPriceToPhp(amount, currency, country, rates, toPhp) {
  if (country !== "AR" || currency !== "ARS") return toPhp(amount, currency);
  const ars = Number(amount);
  const phpPerARS = Number(rates.php) / Number(rates.ars);
  if (!Number.isFinite(ars) || ars <= 0 || !Number.isFinite(phpPerARS) || phpPerARS <= 0) return null;
  const basePhp = ars * phpPerARS;
  const regionalityTax = basePhp * 1.21 * ((1500 - 12100 * phpPerARS) / (12100 * phpPerARS));
  const argentinaVat = basePhp * 0.21;
  return basePhp + argentinaVat + regionalityTax;
}

function findGlobalCheapestPhp(lowest, entries, toPhp, rates, now) {
  const result = {};
  for (const [key, countries] of Object.entries(lowest)) {
    let minimum = Infinity;
    for (const [country, record] of Object.entries(countries || {})) {
      if (NEW_LOW_EXCLUDED_COUNTRIES.has(country)) continue;
      const converted = convertRankPriceToPhp(Number(record?.price), record?.currency, country, rates, toPhp);
      if (converted == null) continue;
      minimum = Math.min(minimum, converted);
    }
    if (Number.isFinite(minimum)) result[key] = minimum;
  }
  for (const { key, prices } of entries) {
    if (!key) continue;
    for (const [country, price] of Object.entries(prices || {})) {
      if (NEW_LOW_EXCLUDED_COUNTRIES.has(country)) continue;
      const activeSale = activeSaleFor(price, now);
      if (!activeSale) continue;
      const currency = price.sale_currency || price.regular_currency;
      const converted = convertRankPriceToPhp(activeSale.sale, currency, country, rates, toPhp);
      if (converted == null) continue;
      result[key] = Math.min(result[key] ?? Infinity, converted);
    }
  }
  return result;
}

/**
 * Pure lowest-price update. Mutates nothing in inputs; returns new lowest map
 * and status feed.
 */
function computeLowest({ entries, lowest: existing, rates, now, today }) {
  const lowest = structuredClone(existing || {});
  const toPhp = makePhpConverter(rates);
  const globalCheapestPhp = findGlobalCheapestPhp(lowest, entries, toPhp, rates, now);
  const observedSales = new Set();
  let added = 0;
  let lowered = 0;
  let matched = 0;
  let aboveLow = 0;
  let unknown = 0;
  let currencyMismatch = 0;

  for (const { key, prices } of entries) {
    if (!key) continue;
    for (const [country, price] of Object.entries(prices || {})) {
      const sale = Number(price?.sale);
      if (price?.sale == null || price.sale === "" || !Number.isFinite(sale)) continue;
      const currency = price.sale_currency || price.regular_currency;
      const activeSale = activeSaleFor(price, now);
      lowest[key] = lowest[key] || {};
      let record = lowest[key][country];
      const hadComparableLow = Boolean(
        record && record.currency === currency && Number.isFinite(Number(record.price))
      );
      const sameSale =
        activeSale &&
        record?.currentSale &&
        record.currentSale.saleStart === activeSale.start &&
        Number(record.currentSale.price) === activeSale.sale &&
        record.currentSale.currency === currency;
      const historicReferencePrice =
        sameSale && record.currentSale.statusRule === "global_php_v5"
          ? record.currentSale.historicPrice
          : hadComparableLow
            ? Number(record.price)
            : null;
      let status = null;

      if (!record) {
        record = lowest[key][country] = { price: sale, currency, date: today };
        added++;
      }

      if (activeSale) {
        const isNewLowExcluded = NEW_LOW_EXCLUDED_COUNTRIES.has(country);
        const salePhp = isNewLowExcluded
          ? null
          : convertRankPriceToPhp(sale, currency, country, rates, toPhp);
        const cheapestPhp = globalCheapestPhp[key];
        if (isNewLowExcluded) {
          if (record.currency !== currency || historicReferencePrice == null) {
            status = "unknown";
            if (record.currency !== currency) currencyMismatch++;
            else unknown++;
          } else if (sale === Number(historicReferencePrice)) {
            status = "matches_low";
            matched++;
          } else {
            status = "not_low";
            aboveLow++;
          }
        } else if (salePhp == null || cheapestPhp == null) {
          status = "unknown";
          unknown++;
        } else if (salePhp > cheapestPhp + 0.01) {
          status = "not_low";
          aboveLow++;
        } else if (record.currency !== currency || historicReferencePrice == null) {
          status = "unknown";
          if (record.currency !== currency) currencyMismatch++;
          else unknown++;
        } else if (sale < Number(historicReferencePrice)) {
          status = "new_low";
          lowered++;
        } else if (sale === Number(historicReferencePrice)) {
          status = "matches_low";
          matched++;
        } else {
          status = "not_low";
          aboveLow++;
        }
      }

      if (activeSale && record.currency === currency && sale < Number(record.price)) {
        record.price = sale;
        record.currency = currency;
        record.date = today;
      }
      if (!activeSale) continue;
      record.currentSale = {
        price: activeSale.sale,
        currency,
        status: status || "unknown",
        statusRule: "global_php_v5",
        historicPrice: historicReferencePrice,
        saleStart: activeSale.start,
        saleEnd: activeSale.end,
      };
      observedSales.add(`${key}\u0000${country}`);
    }
  }

  for (const [key, countries] of Object.entries(lowest)) {
    for (const [country, record] of Object.entries(countries || {})) {
      if (record?.currentSale && !observedSales.has(`${key}\u0000${country}`)) {
        delete record.currentSale;
      }
    }
  }

  const statusFeed = {};
  for (const [key, countries] of Object.entries(lowest)) {
    for (const [country, record] of Object.entries(countries || {})) {
      if (record?.currentSale?.status) {
        if (!statusFeed[key]) statusFeed[key] = {};
        statusFeed[key][country] = record.currentSale.status;
      }
    }
  }

  return {
    lowest,
    statusFeed,
    stats: { added, lowered, matched, aboveLow, unknown, currencyMismatch },
  };
}

async function run({
  folder = ROOT,
  pricesFolder = folder,
  statusPath = path.resolve(__dirname, "output/current_sale_status.json"),
  now = Date.now(),
  today = new Date(now).toISOString().slice(0, 10),
  rates = null,
  rateDate = null,
  fetchRates = fetchUsdRates,
} = {}) {
  const pricesConn = pricesDb.openPrices(pricesFolder);
  let entries;
  try {
    entries = pricesDb.loadPrices(pricesConn);
  } finally {
    close(pricesConn);
  }
  const lowestConn = lowestDb.openLowest(folder);
  try {
    const existing = lowestDb.loadLowest(lowestConn);
    let effectiveRates = rates;
    let effectiveDate = rateDate;
    if (!effectiveRates) {
      const rateData = await fetchRates();
      effectiveRates = rateData.rates;
      effectiveDate = rateData.date;
    }
    const { lowest, statusFeed, stats } = computeLowest({
      entries,
      lowest: existing,
      rates: effectiveRates,
      now,
      today,
    });
    const saved = lowestDb.saveLowest(lowestConn, lowest);
    if (statusPath) {
      fs.mkdirSync(path.dirname(statusPath), { recursive: true });
      fs.writeFileSync(statusPath, JSON.stringify(statusFeed), "utf8");
    }
    console.log(
      `lowest_prices: +${stats.added} new, ${stats.lowered} global new lows, ${stats.currencyMismatch} currency mismatches skipped`
    );
    console.log(
      `Sale comparison: ${stats.lowered} new lows, ${stats.matched} matches, ${stats.aboveLow} not lows, ${stats.unknown} unknown`
    );
    console.log(`Global minimum countries determined using USD→PHP rates dated ${effectiveDate}`);
    console.log(`Wrote ${Object.keys(statusFeed).length} games to ${statusPath}`);
    return { ...saved, ...stats, statusGames: Object.keys(statusFeed).length };
  } finally {
    close(lowestConn);
  }
}

function parseArgs(argv) {
  const args = { folder: ROOT, status: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") args.folder = argv[++i];
    else if (arg.startsWith("--folder=")) args.folder = arg.slice(9);
    else if (arg === "--status") args.status = argv[++i];
    else if (arg.startsWith("--status=")) args.status = arg.slice(9);
  }
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  run({
    folder: path.resolve(args.folder),
    statusPath: path.resolve(args.status || path.resolve(__dirname, "output/current_sale_status.json")),
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  FX_URL,
  NEW_LOW_EXCLUDED_COUNTRIES,
  activeSaleFor,
  fetchUsdRates,
  makePhpConverter,
  convertRankPriceToPhp,
  findGlobalCheapestPhp,
  computeLowest,
  run,
};
