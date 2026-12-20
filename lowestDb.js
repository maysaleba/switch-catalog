"use strict";

const { open } = require("./db");
const { LOWEST } = require("./schema");

function openLowest(folder) {
  return open("lowest", LOWEST, folder);
}

/** Reconstruct the legacy `{ [key]: { [country]: record } }` shape. */
function loadLowest(db) {
  const lowest = {};
  for (const row of db.prepare("SELECT * FROM lowest ORDER BY key, country").all()) {
    if (!lowest[row.key]) lowest[row.key] = {};
    lowest[row.key][row.country] = {
      price: row.price,
      currency: row.currency,
      date: row.date,
    };
  }
  for (const row of db.prepare("SELECT * FROM current_sales ORDER BY key, country").all()) {
    if (!lowest[row.key]) lowest[row.key] = {};
    if (!lowest[row.key][row.country]) continue;
    lowest[row.key][row.country].currentSale = {
      price: row.price,
      currency: row.currency,
      status: row.status,
      statusRule: row.status_rule,
      historicPrice: row.historic_price,
      saleStart: row.sale_start,
      saleEnd: row.sale_end,
    };
  }
  return lowest;
}

function saveLowest(db, lowestObj) {
  const insertLowest = db.prepare(
    "INSERT INTO lowest(key, country, price, currency, date) VALUES (?,?,?,?,?)"
  );
  const insertSale = db.prepare(
    `INSERT INTO current_sales(
       key, country, price, currency, status, status_rule,
       historic_price, sale_start, sale_end
     ) VALUES (?,?,?,?,?,?,?,?,?)`
  );
  const run = db.transaction(() => {
    db.prepare("DELETE FROM lowest").run();
    db.prepare("DELETE FROM current_sales").run();
    let lowestRows = 0;
    let saleRows = 0;
    for (const [key, countries] of Object.entries(lowestObj || {})) {
      for (const [country, record] of Object.entries(countries || {})) {
        if (!record) continue;
        insertLowest.run(key, country, Number(record.price), String(record.currency), String(record.date));
        lowestRows += 1;
        const current = record.currentSale;
        if (current) {
          insertSale.run(
            key,
            country,
            Number(current.price),
            String(current.currency),
            String(current.status),
            String(current.statusRule || "global_php_v5"),
            current.historicPrice == null ? null : Number(current.historicPrice),
            current.saleStart == null ? null : String(current.saleStart),
            current.saleEnd == null ? null : String(current.saleEnd)
          );
          saleRows += 1;
        }
      }
    }
    return { lowestRows, saleRows };
  });
  return run();
}

function loadCurrentSales(db) {
  return db.prepare("SELECT key, country, status FROM current_sales ORDER BY key, country").all();
}

function countLowest(db) {
  const row = db
    .prepare(
      `SELECT (SELECT count(*) FROM lowest) AS lowest,
              (SELECT count(DISTINCT key) FROM lowest) AS games,
              (SELECT count(*) FROM current_sales) AS current_sales`
    )
    .get();
  return row;
}

module.exports = {
  openLowest,
  loadLowest,
  saveLowest,
  loadCurrentSales,
  countLowest,
};
