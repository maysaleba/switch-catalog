"use strict";

const { open, ensureColumn } = require("./db");
const { HLTB, METACRITIC } = require("./schema");

function openHltb(folder) {
  const db = open("hltb", HLTB, folder);
  ensureColumn(db, "hltb", "ord", "INTEGER NOT NULL DEFAULT 0");
  return db;
}

function nullIfEmpty(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

function numberOrNull(value) {
  if (value == null) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** Import rows shaped like hltb.json: {game_id, game_name, comp_main, comp_plus, comp_100}. */
function replaceHltb(db, rows) {
  const insert = db.prepare(
    "INSERT INTO hltb(game_id, ord, title, main_seconds, extra_seconds, completionist_seconds) VALUES (?,?,?,?,?,?)"
  );
  const run = db.transaction(() => {
    db.prepare("DELETE FROM hltb").run();
    let count = 0;
    for (const row of rows || []) {
      if (row?.game_id == null) continue;
      const title = row.game_name ?? row.title ?? "";
      insert.run(
        String(row.game_id),
        count,
        String(title),
        numberOrNull(row.comp_main ?? row.main_seconds),
        numberOrNull(row.comp_plus ?? row.extra_seconds),
        numberOrNull(row.comp_100 ?? row.completionist_seconds)
      );
      count += 1;
    }
    return count;
  });
  return run();
}

/** Return rows in the legacy hltb.json shape for the existing matcher. */
function loadHltb(db) {
  return db
    .prepare("SELECT game_id, title, main_seconds, extra_seconds, completionist_seconds FROM hltb ORDER BY ord")
    .all()
    .map((row) => ({
      game_id: row.game_id,
      game_name: row.title,
      comp_main: row.main_seconds,
      comp_plus: row.extra_seconds,
      comp_100: row.completionist_seconds,
    }));
}

function countHltb(db) {
  return db.prepare("SELECT count(*) AS total FROM hltb").get().total;
}

function openMetacritic(folder) {
  const db = open("metacritic", METACRITIC, folder);
  ensureColumn(db, "metacritic", "ord", "INTEGER NOT NULL DEFAULT 0");
  return db;
}

/** rows: array of objects {id,title,slug,release_date,rating,critic_score,genre}. */
function replaceMetacritic(db, rows) {
  const insert = db.prepare(
    "INSERT INTO metacritic(id, ord, title, slug, release_date, rating, critic_score, genre) VALUES (?,?,?,?,?,?,?,?)"
  );
  const run = db.transaction(() => {
    db.prepare("DELETE FROM metacritic").run();
    let count = 0;
    for (const row of rows || []) {
      const slug = nullIfEmpty(row?.slug);
      if (!slug) continue;
      insert.run(
        String(row.id ?? slug),
        count,
        nullIfEmpty(row.title),
        slug,
        nullIfEmpty(row.release_date),
        nullIfEmpty(row.rating),
        nullIfEmpty(row.critic_score),
        nullIfEmpty(row.genre)
      );
      count += 1;
    }
    return count;
  });
  return run();
}

function loadMetacritic(db) {
  return db.prepare("SELECT * FROM metacritic ORDER BY ord").all();
}

function countMetacritic(db) {
  return db.prepare("SELECT count(*) AS total FROM metacritic").get().total;
}

module.exports = {
  openHltb,
  replaceHltb,
  loadHltb,
  countHltb,
  openMetacritic,
  replaceMetacritic,
  loadMetacritic,
  countMetacritic,
};
