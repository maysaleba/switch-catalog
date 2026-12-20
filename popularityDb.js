"use strict";

const fs = require("fs");
const { open, close, dbPath } = require("./db");
const { POPULARITY } = require("./schema");

const DEFAULT_MAX_AGE_SECONDS = 86400;

function openPopularity(folder) {
  return open("popularity", POPULARITY, folder);
}

function toCountEntries(counts) {
  if (counts instanceof Map) return Array.from(counts.entries());
  return Object.entries(counts || {});
}

function savePopularity(db, counts, fetchedAt = Math.floor(Date.now() / 1000)) {
  const insert = db.prepare("INSERT INTO views(slug, page_views) VALUES (?,?)");
  const run = db.transaction(() => {
    db.prepare("DELETE FROM views").run();
    let rows = 0;
    for (const [slug, raw] of toCountEntries(counts)) {
      const key = String(slug || "").trim();
      const views = Number(raw);
      if (!key || !Number.isFinite(views)) continue;
      insert.run(key, Math.trunc(views));
      rows += 1;
    }
    db.prepare("INSERT OR REPLACE INTO report(id, fetched_at) VALUES (1, ?)").run(Math.trunc(fetchedAt));
    return rows;
  });
  return run();
}

function loadPopularity(db, {
  maxAgeSeconds = DEFAULT_MAX_AGE_SECONDS,
  nowSeconds = Math.floor(Date.now() / 1000),
} = {}) {
  const report = db.prepare("SELECT fetched_at FROM report WHERE id=1").get();
  if (!report || nowSeconds - report.fetched_at > maxAgeSeconds) return {};
  const out = {};
  for (const row of db.prepare("SELECT slug, page_views FROM views WHERE page_views > 0").all()) {
    out[row.slug] = row.page_views;
  }
  return out;
}

function loadPopularityFromFolder(folder, options) {
  const file = dbPath("popularity", folder);
  if (!fs.existsSync(file)) return {};
  const db = open("popularity", "", folder, { readonly: true });
  try {
    return loadPopularity(db, options);
  } finally {
    close(db);
  }
}

module.exports = {
  openPopularity,
  savePopularity,
  loadPopularity,
  loadPopularityFromFolder,
};
