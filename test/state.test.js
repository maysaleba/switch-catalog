"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const gamesDb = require("../gamesDb");
const pricesDb = require("../pricesDb");
const lowestDb = require("../lowestDb");
const referenceDb = require("../referenceDb");
const popularityDb = require("../popularityDb");
const state = require("../catalogState");

function tempFolder(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-state-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function seedDatabases(folder, { withPopularity = true } = {}) {
  const catalog = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(catalog, "us", [{ nsuid_us: "1", title: "Game", active_in_base: true }], {
    started: "2026-01-01T00:00:00.000Z",
  });
  close(catalog);

  const games = gamesDb.openGames(folder);
  gamesDb.archiveMerged(games, [{ urlKey: "game-switch", title: "Game", active_in_base: true }], {
    started: "2026-01-01T00:00:00.000Z",
  });
  close(games);

  const prices = pricesDb.openPrices(folder);
  pricesDb.replacePrices(prices, [{ key: "game-switch", prices: { US: { regular: "10", regular_currency: "USD" } } }], "2026-01-01T00:00:00.000Z");
  close(prices);

  const lowest = lowestDb.openLowest(folder);
  lowestDb.saveLowest(lowest, { "game-switch": { US: { price: 10, currency: "USD", date: "2026-01-01" } } });
  close(lowest);

  const hltb = referenceDb.openHltb(folder);
  referenceDb.replaceHltb(hltb, [{ game_id: 1, game_name: "Game", comp_main: 3600 }]);
  close(hltb);

  const meta = referenceDb.openMetacritic(folder);
  referenceDb.replaceMetacritic(meta, [{ id: "1", title: "Game", slug: "game", critic_score: "80" }]);
  close(meta);

  if (withPopularity) {
    const popularity = popularityDb.openPopularity(folder);
    popularityDb.savePopularity(popularity, { "game-switch": 5 }, 1000);
    close(popularity);
  }
}

test("encrypted snapshot round-trips all databases without overwrite", (t) => {
  const root = tempFolder(t);
  const source = path.join(root, "source");
  const target = path.join(root, "restore");
  const snapshot = path.join(root, "state.enc");
  const key = crypto.randomBytes(32);
  seedDatabases(source);

  const result = state.save(source, snapshot, key);
  assert.ok(result.files.includes("popularity.sqlite"));
  state.restore(target, snapshot, key);

  const expected = [
    "catalog.sqlite",
    "games.sqlite",
    "prices.sqlite",
    "lowest.sqlite",
    "hltb.sqlite",
    "metacritic.sqlite",
    "popularity.sqlite",
  ];
  for (const name of expected) {
    assert.deepEqual(
      fs.readFileSync(path.join(source, name)),
      fs.readFileSync(path.join(target, name)),
      `${name} differs after restore`
    );
  }

  assert.throws(() => state.restore(target, snapshot, key), /clean directory/);
});

test("restore rejects damaged backups and wrong keys", (t) => {
  const root = tempFolder(t);
  const source = path.join(root, "source");
  const snapshot = path.join(root, "state.enc");
  const key = crypto.randomBytes(32);
  seedDatabases(source, { withPopularity: false });
  state.save(source, snapshot, key);

  const raw = fs.readFileSync(snapshot);
  const tampered = path.join(root, "tampered.enc");
  const bytes = Buffer.from(raw);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(tampered, bytes);

  const target = path.join(root, "restore-damaged");
  assert.throws(() => state.restore(target, tampered, key), /Invalid state key or damaged backup/);
  if (fs.existsSync(target)) {
    assert.deepEqual(fs.readdirSync(target).filter((name) => name.endsWith(".sqlite")), []);
  }

  const wrongKey = crypto.randomBytes(32);
  assert.throws(() => state.restore(path.join(root, "restore-wrong"), snapshot, wrongKey), /Invalid state key/);
});

test("backup without popularity restores the required set", (t) => {
  const root = tempFolder(t);
  const source = path.join(root, "source");
  const target = path.join(root, "restore");
  const snapshot = path.join(root, "state.enc");
  const key = crypto.randomBytes(32);
  seedDatabases(source, { withPopularity: false });

  const result = state.save(source, snapshot, key);
  assert.deepEqual(result.files.sort(), Object.keys(state.REQUIRED_TABLES).sort());
  const restored = state.restore(target, snapshot, key);
  assert.deepEqual(restored.sort(), Object.keys(state.REQUIRED_TABLES).sort());
});

test("save refuses overwrite and open writers", (t) => {
  const root = tempFolder(t);
  const source = path.join(root, "source");
  const snapshot = path.join(root, "state.enc");
  const key = crypto.randomBytes(32);
  seedDatabases(source);
  state.save(source, snapshot, key);
  assert.throws(() => state.save(source, snapshot, key), /Refusing to overwrite/);

  fs.writeFileSync(path.join(source, "catalog.sqlite-journal"), "x");
  assert.throws(() => state.save(source, path.join(root, "second.enc"), key), /Close SQLite writers/);
});

test("key parsing requires 32 bytes", () => {
  const key = crypto.randomBytes(32);
  assert.equal(state.parseKey(key.toString("base64")).length, 32);
  assert.throws(() => state.parseKey("not-base64!!"), /32 bytes/);
  assert.throws(() => state.parseKey(""), /32-byte key/);
});
