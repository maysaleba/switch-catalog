#!/usr/bin/env node
"use strict";
/**
 * Delete cached price rows (and offer observations) for specific slug keys so
 * `getPrices.js` re-fetches them on the next run. Use when a stale cached sale
 * blocks a refetch (getPrices skips rows whose `sale_end` is still in the
 * future).
 *
 * Run: node repairPrices.js --keys slug-a,slug-b [--folder DIR] [--keep-offers]
 */

const path = require("path");
const { ROOT, close } = require("./db");
const pricesDb = require("./pricesDb");
const { parseArgs } = require("./scrapeUtils");

function parseKeys(value) {
  if (!value || value === true) return [];
  return String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function repair({ folder = ROOT, keys = [], offers = true } = {}) {
  if (!keys.length) throw new Error("No keys given (use --keys slug-a,slug-b)");
  const db = pricesDb.openPrices(folder);
  try {
    const delPrices = db.prepare("DELETE FROM prices WHERE key=?");
    const delOffers = db.prepare("DELETE FROM offers WHERE key=?");
    const tx = db.transaction(() => {
      let priceRows = 0;
      let offerRows = 0;
      for (const key of keys) {
        const removed = delPrices.run(key).changes;
        const removedOffers = offers ? delOffers.run(key).changes : 0;
        priceRows += removed;
        offerRows += removedOffers;
        console.log(
          `${key}: removed ${removed} price rows` +
            (offers ? `, ${removedOffers} offer rows` : "")
        );
      }
      return { priceRows, offerRows };
    });
    return tx();
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const keys = parseKeys(args.keys);
    const result = repair({
      folder: args.folder ? path.resolve(args.folder) : ROOT,
      keys,
      offers: !args["keep-offers"],
    });
    console.log(`Repair done: ${result.priceRows} price rows, ${result.offerRows} offer rows removed`);
  } catch (error) {
    console.error(`repairPrices failed: ${error?.stack || error}`);
    process.exit(1);
  }
}

module.exports = { parseKeys, repair };
