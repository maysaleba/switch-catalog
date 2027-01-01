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

function tempFolder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-db-"));
}

function cleanup(t, folder, ...dbs) {
  t.after(() => {
    for (const db of dbs) close(db);
    fs.rmSync(folder, { recursive: true, force: true });
  });
}

test("catalog stores master rows in order and current membership", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  cleanup(t, folder, db);
  const rows = [
    { nsuid_us: "900", title: "Second Ordinal", platform: "Nintendo Switch", urlKey: "second-switch", active_in_base: true, first_seen_at: "2025-01-01T00:00:00.000Z", last_seen_at: "2026-01-02T00:00:00.000Z" },
    { nsuid_us: "100", title: "First Ordinal", platform: "Nintendo Switch", urlKey: "first-switch", active_in_base: false, first_seen_at: "2025-01-01T00:00:00.000Z", last_seen_at: "2025-06-01T00:00:00.000Z" },
  ];
  const result = catalogDb.saveRegionSnapshot(db, "us", rows, {
    started: "2026-01-02T00:00:00.000Z",
    currentNsuids: new Set(["900"]),
  });
  assert.equal(result.saved, 2);
  assert.equal(result.freshSaved, 1);

  const all = catalogDb.getRegionRecords(db, "us");
  assert.deepEqual(all.map((r) => r.title), ["Second Ordinal", "First Ordinal"]);
  assert.equal(all[0].active_in_base, true);
  assert.equal(all[1].active_in_base, false);
  assert.equal(all[0].first_seen_at, "2025-01-01T00:00:00.000Z");

  const current = catalogDb.getRegionRecords(db, "us", { currentOnly: true });
  assert.deepEqual(current.map((r) => r.nsuid_us), ["900"]);

  catalogDb.saveCheckpoint(db, "us", { runId: result.runId, started: "2026-01-02T00:00:00.000Z", state: { offset: 100 } });
  assert.deepEqual(catalogDb.getCheckpoint(db, "us").state, { offset: 100 });
  catalogDb.clearCheckpoint(db, "us");
  assert.equal(catalogDb.getCheckpoint(db, "us"), null);
});

test("partial runs keep the previous run as the membership baseline", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  cleanup(t, folder, db);
  const started = "2026-01-02T00:00:00.000Z";
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      { nsuid_us: "1", title: "On Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "2", title: "Second Sale", active_in_base: true, us_on_sale: true },
    ],
    { started, currentNsuids: new Set(["1", "2"]) }
  );
  assert.deepEqual([...catalogDb.getLatestMembership(db).us].sort(), ["1", "2"]);

  // Newest-pages delta run: only the new title was fetched. It must not become
  // the membership baseline (that would drop 1 and 2 out of the sale gate).
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      { nsuid_us: "1", title: "On Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "2", title: "Second Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "3", title: "Brand New", active_in_base: true, us_on_sale: false },
    ],
    { started: "2026-01-03T00:00:00.000Z", currentNsuids: new Set(["3"]), partial: true }
  );
  assert.deepEqual([...catalogDb.getLatestMembership(db).us].sort(), ["1", "2"]);
  // The newest full run still drives currentOnly views.
  assert.deepEqual(
    catalogDb.getRegionRecords(db, "us", { currentOnly: true }).map((row) => row.nsuid_us).sort(),
    ["1", "2"]
  );
});

test("partial runs keep the rows they re-fetch in the membership", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  cleanup(t, folder, db);
  const started = "2026-01-02T00:00:00.000Z";
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      { nsuid_us: "1", title: "On Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "2", title: "Second Sale", active_in_base: true, us_on_sale: true },
    ],
    { started, currentNsuids: new Set(["1", "2"]) }
  );

  // Newest-pages delta run: the newest pages also return titles the previous
  // full run already listed, so those rows move to the partial run id. They
  // were re-checked as on sale and must stay in the gate.
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      { nsuid_us: "1", title: "On Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "2", title: "Second Sale", active_in_base: true, us_on_sale: true },
      { nsuid_us: "3", title: "Ended Sale", active_in_base: true, us_on_sale: false },
    ],
    { started: "2026-01-03T00:00:00.000Z", currentNsuids: new Set(["1", "3"]), partial: true }
  );
  assert.deepEqual([...catalogDb.getLatestMembership(db).us].sort(), ["1", "2"]);
});

test("games archive prefers active duplicate, tracks identifiers, and fills gaps", (t) => {
  const folder = tempFolder();
  const db = gamesDb.openGames(folder);
  cleanup(t, folder, db);

  const activeRow = {
    urlKey: "game-a-switch",
    title: "Game A",
    platform: "Nintendo Switch",
    url: "/game-a",
    genres: ["Action"],
    publisher: "Publisher A",
    imageSquare: "https://img/a.jpg",
    nsuid_us: "70010000000001",
    productCode_us: "hacpaaaa",
    active_in_base: true,
    first_seen_at: "2025-05-01T00:00:00.000Z",
    last_seen_at: "2026-01-01T00:00:00.000Z",
  };
  const inactiveDuplicate = {
    urlKey: "game-a-switch",
    title: "Game A",
    platform: "Nintendo Switch",
    active_in_base: false,
    first_seen_at: "2025-01-01T00:00:00.000Z",
    last_seen_at: "2025-02-01T00:00:00.000Z",
  };
  const first = gamesDb.archiveMerged(db, [activeRow, inactiveDuplicate], {
    started: "2026-01-01T00:00:00.000Z",
    legacy: true,
  });
  assert.equal(first.games, 1);
  assert.equal(first.identifiers, 1);

  const saved = gamesDb.getGame(db, "game-a-switch");
  assert.equal(saved.title, "Game A");
  assert.equal(saved.publisher, "Publisher A");
  assert.equal(saved.first_seen, "2025-01-01T00:00:00.000Z");
  assert.equal(saved.last_seen, "2026-01-01T00:00:00.000Z");
  assert.equal(saved.in_latest_run, true);
  assert.deepEqual(saved.genres, ["Action"]);
  assert.equal(saved.metadata.productCode_us, "hacpaaaa");
  assert.equal(gamesDb.findGameByIdentifier(db, "us", "70010000000001").game_key, "game-a-switch");

  // A later run with missing metadata keeps old values and drops latest membership.
  gamesDb.archiveMerged(db, [{ urlKey: "game-b-switch", title: "Game B", platform: "Nintendo Switch", active_in_base: true }], {
    started: "2026-02-01T00:00:00.000Z",
  });
  assert.equal(gamesDb.getGame(db, "game-a-switch").in_latest_run, false);
  assert.equal(gamesDb.getGame(db, "game-b-switch").in_latest_run, true);

  gamesDb.archiveMerged(db, [{ urlKey: "game-a-switch", title: "Game A", platform: "Nintendo Switch", active_in_base: true }], {
    started: "2026-03-01T00:00:00.000Z",
  });
  const refilled = gamesDb.getGame(db, "game-a-switch");
  assert.equal(refilled.publisher, "Publisher A");
  assert.equal(refilled.url, "/game-a");
  assert.equal(refilled.last_seen, "2026-03-01T00:00:00.000Z");
  assert.deepEqual(refilled.genres, ["Action"]);
});

test("prices cache replaces snapshot and offers keep history", (t) => {
  const folder = tempFolder();
  const db = pricesDb.openPrices(folder);
  cleanup(t, folder, db);
  const first = [{ key: "a-switch", prices: { US: { regular: "10", regular_currency: "USD", sale: "5", sale_currency: "USD", sale_start: "2026-01-01T00:00:00Z", sale_end: "2026-01-02T00:00:00Z" } } }];
  assert.equal(pricesDb.replacePrices(db, first, "2026-01-01T00:00:00.000Z"), 1);
  assert.equal(pricesDb.recordOffers(db, first, "2026-01-01T00:00:00.000Z"), 1);
  assert.deepEqual(pricesDb.loadPrices(db), first);

  pricesDb.replacePrices(db, [{ key: "b-switch", prices: { JP: { regular: "1000", regular_currency: "JPY" } } }], "2026-01-02T00:00:00.000Z");
  assert.deepEqual(pricesDb.loadPrices(db), [
    {
      key: "b-switch",
      prices: {
        JP: {
          regular: "1000",
          regular_currency: "JPY",
          sale: null,
          sale_currency: null,
          sale_start: null,
          sale_end: null,
        },
      },
    },
  ]);
  assert.equal(pricesDb.countOffers(db), 1);

  pricesDb.recordOffers(db, first, "2026-01-03T00:00:00.000Z");
  assert.equal(pricesDb.countOffers(db), 1);
  const offer = db.prepare("SELECT * FROM offers").get();
  assert.equal(offer.first_seen, "2026-01-01T00:00:00.000Z");
  assert.equal(offer.last_seen, "2026-01-03T00:00:00.000Z");
});

test("lowest prices and current sales round-trip", (t) => {
  const folder = tempFolder();
  const db = lowestDb.openLowest(folder);
  cleanup(t, folder, db);
  const data = {
    "a-switch": {
      US: {
        price: 5,
        currency: "USD",
        date: "2026-01-02",
        currentSale: {
          price: 4,
          currency: "USD",
          status: "new_low",
          statusRule: "global_php_v5",
          historicPrice: 5,
          saleStart: "2026-01-01T00:00:00Z",
          saleEnd: "2026-01-10T00:00:00Z",
        },
      },
      JP: { price: 500, currency: "JPY", date: "2026-01-02" },
    },
  };
  const counts = lowestDb.saveLowest(db, data);
  assert.deepEqual(counts, { lowestRows: 2, saleRows: 1 });
  assert.deepEqual(lowestDb.loadLowest(db), data);
  assert.deepEqual(lowestDb.loadCurrentSales(db), [{ key: "a-switch", country: "US", status: "new_low" }]);
  assert.deepEqual(lowestDb.countLowest(db), { lowest: 2, games: 1, current_sales: 1 });
});

test("reference datasets round-trip", (t) => {
  const folder = tempFolder();
  const hltb = referenceDb.openHltb(folder);
  const meta = referenceDb.openMetacritic(folder);
  cleanup(t, folder, hltb, meta);
  assert.equal(referenceDb.replaceHltb(hltb, [{ game_id: 19, game_name: "Game", comp_main: 3600, comp_plus: 7200, comp_100: 10800 }]), 1);
  assert.deepEqual(referenceDb.loadHltb(hltb), [{ game_id: "19", game_name: "Game", comp_main: 3600, comp_plus: 7200, comp_100: 10800 }]);

  assert.equal(referenceDb.replaceMetacritic(meta, [{ id: "1", title: "Game", slug: "game", release_date: "1/1/2026", rating: "E", critic_score: "80", genre: "Action" }]), 1);
  assert.equal(referenceDb.loadMetacritic(meta)[0].critic_score, "80");
});

test("popularity cache respects age and only returns positive views", (t) => {
  const folder = tempFolder();
  const db = popularityDb.openPopularity(folder);
  cleanup(t, folder, db);
  popularityDb.savePopularity(db, { "a-switch": 12, "b-switch": 0 }, 1000);
  assert.deepEqual(popularityDb.loadPopularity(db, { nowSeconds: 1100 }), { "a-switch": 12 });
  assert.deepEqual(popularityDb.loadPopularity(db, { nowSeconds: 1000 + 90000 }), {});
  assert.deepEqual(popularityDb.loadPopularityFromFolder(folder, { nowSeconds: 1100 }), { "a-switch": 12 });
});
