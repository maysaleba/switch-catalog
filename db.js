"use strict";

const fs = require("fs");
const path = require("path");
const Database = require("better-sqlite3");

const ROOT = path.resolve(__dirname, ".switch-catalog");

const FILES = {
  catalog: "catalog.sqlite",
  games: "games.sqlite",
  prices: "prices.sqlite",
  lowest: "lowest.sqlite",
  hltb: "hltb.sqlite",
  metacritic: "metacritic.sqlite",
  popularity: "popularity.sqlite",
  website: "switch.sqlite",
};

function dbPath(name, folder = ROOT) {
  const file = FILES[name];
  if (!file) throw new Error(`Unknown database: ${name}`);
  return path.join(folder, file);
}

function open(name, schema = "", folder = ROOT, { readonly = false } = {}) {
  const file = dbPath(name, folder);
  if (!readonly) fs.mkdirSync(folder, { recursive: true });
  const db = new Database(
    file,
    readonly ? { readonly: true, fileMustExist: true } : {}
  );
  if (!readonly) {
    db.pragma("journal_mode = DELETE");
    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 30000");
    if (schema) db.exec(schema);
  }
  return db;
}

function close(db) {
  if (db && db.open) db.close();
}

// Add a column to a pre-existing table when an older state predates it.
function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some((entry) => entry.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

module.exports = { ROOT, FILES, dbPath, open, close, ensureColumn };
