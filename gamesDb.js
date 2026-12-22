"use strict";

const { open } = require("./db");
const { GAMES } = require("./schema");
const { gameKey, normalizeSlug, normalizeNsuid } = require("./slug");

const REGION_IDENTIFIER_FIELDS = [
  ["us", "nsuid_us", "productCode_us"],
  ["eu", "nsuid_eu", "productCode_eu"],
  ["jp", "nsuid_jp", "productCode_jp"],
  ["hk", "nsuid_hk", "productCode_hk"],
  ["as", "nsuid_as", "productCode_as"],
  ["kr", "nsuid_kr", "productCode_kr"],
];

const NON_METADATA_FIELDS = new Set([
  "urlKey",
  "slug",
  "title",
  "platform",
  "url",
  "genres",
  "releaseDate",
  "publisher",
  "dlcType",
  "playerCount",
  "first_seen_at",
  "last_seen_at",
  "last_checked_at",
  "active_in_base",
  "ph_on_sale",
  "sale_flg",
  "__matchedRegions",
  "__activeRegions",
  "__rowId",
  "__nomatch_debug",
  "prices",
  // Refreshed with region listing fetches; not durable game metadata.
  "screenshots",
  "description",
]);

function openGames(folder) {
  return open("games", GAMES, folder);
}

function emptyToNull(value) {
  if (value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed === "" ? null : trimmed;
  }
  return value;
}

function isEmptyValue(value) {
  if (value == null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

function extractParts(row) {
  const core = {
    slug: normalizeSlug(row.urlKey || row.slug || ""),
    title: emptyToNull(row.title),
    platform: emptyToNull(row.platform),
    url: emptyToNull(row.url),
    genres: Array.isArray(row.genres) ? row.genres.filter((item) => !isEmptyValue(item)) : [],
    release_date: emptyToNull(row.releaseDate),
    publisher: emptyToNull(row.publisher),
    dlc_type: emptyToNull(row.dlcType),
    player_count: emptyToNull(row.playerCount),
  };
  const images = {};
  const metadata = {};
  for (const [key, value] of Object.entries(row || {})) {
    if (key.startsWith("image")) {
      if (!isEmptyValue(value)) images[key] = value;
      continue;
    }
    if (NON_METADATA_FIELDS.has(key)) continue;
    metadata[key] = value;
  }
  return { core, images, metadata };
}

function identifierPairs(row) {
  const pairs = [];
  for (const [region, nsuidField, codeField] of REGION_IDENTIFIER_FIELDS) {
    let raw = row?.[nsuidField];
    if (region === "as") raw = raw ?? row?.nsuid_ph;
    const nsuid = normalizeNsuid(region, raw);
    if (!nsuid) continue;
    let code = row?.[codeField];
    if (region === "as") code = code ?? row?.productCode_ph;
    const productCode = code != null && String(code).trim() !== "" ? String(code).trim().toUpperCase() : null;
    pairs.push({ region, nsuid, product_code: productCode });
  }
  return pairs;
}

function mergeObject(oldObj, newObj) {
  const out = { ...(oldObj || {}) };
  for (const [key, value] of Object.entries(newObj || {})) {
    if (!isEmptyValue(value)) out[key] = value;
    else if (!(key in out)) out[key] = value;
  }
  return out;
}

function minTimestamp(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta <= tb ? a : b;
  return a <= b ? a : b;
}

function maxTimestamp(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta >= tb ? a : b;
  return a >= b ? a : b;
}

const UPSERT_GAME = `
INSERT INTO games(
  game_key, slug, title, platform, url, genres, release_date, publisher,
  dlc_type, player_count, images, metadata, first_seen, last_seen, in_latest_run
) VALUES (
  @game_key, @slug, @title, @platform, @url, @genres, @release_date, @publisher,
  @dlc_type, @player_count, @images, @metadata, @first_seen, @last_seen, @in_latest_run
)
ON CONFLICT(game_key) DO UPDATE SET
  slug = excluded.slug,
  title = excluded.title,
  platform = excluded.platform,
  url = excluded.url,
  genres = excluded.genres,
  release_date = excluded.release_date,
  publisher = excluded.publisher,
  dlc_type = excluded.dlc_type,
  player_count = excluded.player_count,
  images = excluded.images,
  metadata = excluded.metadata,
  first_seen = excluded.first_seen,
  last_seen = excluded.last_seen,
  in_latest_run = excluded.in_latest_run
`;

const UPSERT_IDENTIFIER = `
INSERT INTO identifiers(region, nsuid, product_code, game_key) VALUES (?,?,?,?)
ON CONFLICT(region, nsuid) DO UPDATE SET
  product_code = excluded.product_code,
  game_key = excluded.game_key
`;

/**
 * Archive one merge snapshot into games.sqlite.
 * Duplicate slugs prefer active rows; ties keep the later row (matching the
 * downstream slug map that keeps the last entry).
 */
function archiveMerged(db, rows, { started, legacy = false } = {}) {
  if (!started) throw new Error("started timestamp is required");
  const groups = new Map();
  let skipped = 0;

  for (const row of rows || []) {
    const key = gameKey(row);
    if (!key) {
      skipped += 1;
      continue;
    }
    let group = groups.get(key);
    if (!group) {
      group = { key, row: null, score: -1, identifiers: [], firstSeen: null, lastSeen: null };
      groups.set(key, group);
    }
    const active = row.active_in_base === true ? 1 : 0;
    if (active >= group.score) {
      group.score = active;
      group.row = row;
    }
    group.identifiers.push(...identifierPairs(row));
    group.firstSeen = minTimestamp(group.firstSeen, row.first_seen_at || null);
    group.lastSeen = maxTimestamp(group.lastSeen, row.last_seen_at || null);
  }

  const run = db.transaction(() => {
    db.prepare("UPDATE games SET in_latest_run = 0").run();
    const selectOld = db.prepare("SELECT * FROM games WHERE game_key=?");
    const upsertGame = db.prepare(UPSERT_GAME);
    const upsertIdentifier = db.prepare(UPSERT_IDENTIFIER);
    let archived = 0;
    let identifiers = 0;

    for (const group of groups.values()) {
      const row = group.row;
      const old = selectOld.get(group.key);
      const parts = extractParts(row);
      const oldGenres = old ? JSON.parse(old.genres) : [];
      const oldImages = old ? JSON.parse(old.images) : {};
      const oldMetadata = old ? JSON.parse(old.metadata) : {};

      const title = parts.core.title || old?.title || parts.core.slug || group.key;
      const candidateFirst = legacy ? (group.firstSeen || started) : started;
      const candidateLast = legacy ? (group.lastSeen || started) : started;
      const firstSeen = old ? minTimestamp(old.first_seen, candidateFirst) : candidateFirst;
      const lastSeen = old ? maxTimestamp(old.last_seen, candidateLast) : candidateLast;

      upsertGame.run({
        game_key: group.key,
        slug: parts.core.slug || old?.slug || null,
        title,
        platform: parts.core.platform || old?.platform || null,
        url: parts.core.url || old?.url || null,
        genres: JSON.stringify(parts.core.genres.length ? parts.core.genres : oldGenres),
        release_date: parts.core.release_date || old?.release_date || null,
        publisher: parts.core.publisher || old?.publisher || null,
        dlc_type: parts.core.dlc_type || old?.dlc_type || null,
        player_count: parts.core.player_count || old?.player_count || null,
        images: JSON.stringify(mergeObject(oldImages, parts.images)),
        metadata: JSON.stringify(mergeObject(oldMetadata, parts.metadata)),
        first_seen: firstSeen,
        last_seen: lastSeen,
        in_latest_run: 1,
      });
      archived += 1;

      const seenPairs = new Set();
      for (const pair of group.identifiers) {
        const identity = `${pair.region}\u0000${pair.nsuid}`;
        if (seenPairs.has(identity)) {
          if (pair.product_code) {
            upsertIdentifier.run(pair.region, pair.nsuid, pair.product_code, group.key);
          }
          continue;
        }
        seenPairs.add(identity);
        upsertIdentifier.run(pair.region, pair.nsuid, pair.product_code, group.key);
        identifiers += 1;
      }
    }

    return { games: archived, identifiers, skipped, keys: groups.size };
  });

  return run();
}

function parseGameRow(row) {
  if (!row) return null;
  return {
    ...row,
    genres: JSON.parse(row.genres),
    images: JSON.parse(row.images),
    metadata: JSON.parse(row.metadata),
    in_latest_run: row.in_latest_run === 1,
  };
}

function getGame(db, key) {
  return parseGameRow(db.prepare("SELECT * FROM games WHERE game_key=?").get(key));
}

function findGameByIdentifier(db, region, nsuid) {
  const row = db
    .prepare(
      `SELECT g.* FROM identifiers i JOIN games g USING(game_key)
       WHERE i.region=? AND i.nsuid=?`
    )
    .get(region, normalizeNsuid(region, nsuid));
  return parseGameRow(row);
}

function countGames(db) {
  const row = db
    .prepare("SELECT count(*) AS total, sum(in_latest_run) AS latest FROM games")
    .get();
  return { total: row.total, latest: row.latest || 0 };
}

module.exports = {
  openGames,
  archiveMerged,
  getGame,
  findGameByIdentifier,
  countGames,
  identifierPairs,
};
