"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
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
const { migrate } = require("../migration/seedFromLegacy");

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function buildLegacyTree(root) {
  const dataDir = path.join(root, "data");
  const outputDir = path.join(root, "output");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(outputDir, { recursive: true });

  writeJson(path.join(dataDir, "us_games_enriched.json"), [
    {
      title: "Game A",
      nsuid_us: "70010000000001",
      url: "/game-a",
      urlKey: "game-a-switch",
      platform: "Nintendo Switch",
      genres: ["Action"],
      productCode_us: "HACPAAAAA",
      active_in_base: true,
      first_seen_at: "2025-01-01T00:00:00.000Z",
      last_seen_at: "2026-01-01T00:00:00.000Z",
      last_checked_at: "2026-01-01T00:00:00.000Z",
    },
    {
      title: "Game B",
      nsuid_us: "70010000000002",
      urlKey: "game-b-switch",
      platform: "Nintendo Switch",
      active_in_base: false,
      first_seen_at: "2025-02-01T00:00:00.000Z",
      last_seen_at: "2025-02-01T00:00:00.000Z",
      last_checked_at: "2025-02-01T00:00:00.000Z",
    },
  ]);
  writeJson(path.join(dataDir, "us_games_enriched_current.json"), [
    {
      title: "Game A",
      nsuid_us: "70010000000001",
      urlKey: "game-a-switch",
      platform: "Nintendo Switch",
      active_in_base: true,
      last_seen_at: "2026-01-01T00:00:00.000Z",
    },
  ]);
  writeJson(path.join(dataDir, "ph_games_enriched.json"), [
    {
      title: "Game PH",
      nsuid_as: "70010000000099",
      urlKey: "game-ph-switch",
      platform: "Nintendo Switch",
      productCode_as: "HACPZZZZZ",
      ph_on_sale: true,
      sale_flg: "1",
      active_in_base: true,
      first_seen_at: "2025-03-01T00:00:00.000Z",
      last_seen_at: "2026-01-01T00:00:00.000Z",
      last_checked_at: "2026-01-01T00:00:00.000Z",
    },
  ]);
  writeJson(path.join(dataDir, "ph_games_enriched_current.json"), [
    {
      title: "Game PH",
      nsuid_as: "70010000000099",
      urlKey: "game-ph-switch",
      platform: "Nintendo Switch",
      ph_on_sale: true,
      sale_flg: "1",
      active_in_base: true,
    },
  ]);

  writeJson(path.join(outputDir, "merged_enriched.json"), [
    {
      title: "Game A",
      urlKey: "game-a-switch",
      platform: "Nintendo Switch",
      publisher: "Publisher A",
      genres: ["Action"],
      imageSquare: "https://img/a.jpg",
      nsuid_us: "70010000000001",
      productCode_us: "HACPAAAAA",
      active_in_base: true,
      first_seen_at: "2025-01-01T00:00:00.000Z",
      last_seen_at: "2026-01-01T00:00:00.000Z",
    },
    {
      title: "Game A",
      urlKey: "game-a-switch",
      platform: "Nintendo Switch",
      active_in_base: false,
      first_seen_at: "2025-06-01T00:00:00.000Z",
      last_seen_at: "2025-06-01T00:00:00.000Z",
    },
    {
      title: "Game PH",
      urlKey: "game-ph-switch",
      platform: "Nintendo Switch",
      nsuid_as: "70010000000099",
      active_in_base: true,
      first_seen_at: "2025-03-01T00:00:00.000Z",
      last_seen_at: "2026-01-01T00:00:00.000Z",
    },
  ]);

  writeJson(path.join(outputDir, "merged_enriched_with_prices.json"), [
    {
      key: "game-a-switch",
      prices: {
        US: {
          regular: "10",
          regular_currency: "USD",
          sale: "5",
          sale_currency: "USD",
          sale_start: "2026-01-01T00:00:00Z",
          sale_end: "2026-01-10T00:00:00Z",
        },
      },
    },
  ]);

  writeJson(path.join(outputDir, "lowest_prices.json"), {
    "game-a-switch": {
      US: {
        price: 5,
        currency: "USD",
        date: "2026-01-01",
        currentSale: {
          price: 5,
          currency: "USD",
          status: "matches_low",
          statusRule: "global_php_v5",
          historicPrice: 5,
          saleStart: "2026-01-01T00:00:00Z",
          saleEnd: "2026-01-10T00:00:00Z",
        },
      },
    },
  });

  writeJson(path.join(root, "hltb.json"), [
    { game_id: 42, game_name: "Game A", comp_main: 3600, comp_plus: 7200, comp_100: 10800 },
  ]);

  fs.writeFileSync(
    path.join(root, "metacritic_switch.csv"),
    [
      "ID,Title,Slug,Release Date,Rating,Critic Score,Genre",
      '1,"Game A, Deluxe",game-a,1/1/2026,E,80,Action',
    ].join("\n")
  );

  const csvjsonFile = path.join(root, "csvjson.json");
  writeJson(csvjsonFile, [
    { Slug: "game-a-switch", Popularity: "7" },
    { Slug: "game-b-switch", Popularity: "" },
  ]);
  const old = Date.now() / 1000 - 60;
  fs.utimesSync(csvjsonFile, old, old);
}

test("migrates legacy switch-games files into SQLite state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-migrate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "legacy");
  const folder = path.join(root, "state");
  buildLegacyTree(source);

  const summary = migrate({ source, folder, now: new Date("2026-02-01T00:00:00.000Z") });
  assert.equal(summary.regions.us.master, 2);
  assert.equal(summary.regions.us.current, 1);
  assert.equal(summary.regions.as.master, 1);

  const catalog = catalogDb.openCatalog(folder);
  const usRecords = catalogDb.getRegionRecords(catalog, "us");
  assert.equal(usRecords.length, 2);
  assert.equal(usRecords[0].title, "Game A");
  assert.equal(usRecords[0].active_in_base, true);
  assert.equal(usRecords[1].active_in_base, false);
  assert.equal(catalogDb.getRegionRecords(catalog, "us", { currentOnly: true }).length, 1);
  const ph = catalogDb.getRegionRecords(catalog, "as");
  assert.equal(ph.length, 1);
  assert.equal(ph[0].active_in_base, true);
  close(catalog);

  const games = gamesDb.openGames(folder);
  assert.equal(gamesDb.countGames(games).total, 2);
  const archived = gamesDb.getGame(games, "game-a-switch");
  assert.equal(archived.title, "Game A");
  assert.equal(archived.publisher, "Publisher A");
  assert.equal(archived.first_seen, "2025-01-01T00:00:00.000Z");
  assert.equal(archived.last_seen, "2026-01-01T00:00:00.000Z");
  assert.equal(gamesDb.findGameByIdentifier(games, "us", "70010000000001").game_key, "game-a-switch");
  close(games);

  const prices = pricesDb.openPrices(folder);
  assert.deepEqual(pricesDb.loadPrices(prices), [
    {
      key: "game-a-switch",
      prices: {
        US: {
          regular: "10",
          regular_currency: "USD",
          sale: "5",
          sale_currency: "USD",
          sale_start: "2026-01-01T00:00:00Z",
          sale_end: "2026-01-10T00:00:00Z",
        },
      },
    },
  ]);
  assert.equal(pricesDb.countOffers(prices), 1);
  close(prices);

  const lowest = lowestDb.openLowest(folder);
  assert.equal(lowestDb.loadLowest(lowest)["game-a-switch"].US.currentSale.status, "matches_low");
  close(lowest);

  const hltb = referenceDb.openHltb(folder);
  assert.equal(referenceDb.countHltb(hltb), 1);
  assert.equal(referenceDb.loadHltb(hltb)[0].comp_100, 10800);
  close(hltb);

  const meta = referenceDb.openMetacritic(folder);
  assert.equal(referenceDb.countMetacritic(meta), 1);
  assert.equal(referenceDb.loadMetacritic(meta)[0].title, "Game A, Deluxe");
  close(meta);

  const popularity = popularityDb.openPopularity(folder);
  assert.deepEqual(
    popularityDb.loadPopularity(popularity, { nowSeconds: Math.floor(Date.now() / 1000) + 5 }),
    { "game-a-switch": 7 }
  );
  close(popularity);

  assert.throws(() => migrate({ source, folder }), /already contains databases/);
  migrate({ source, folder, force: true, now: new Date("2026-02-01T00:00:00.000Z") });
});
