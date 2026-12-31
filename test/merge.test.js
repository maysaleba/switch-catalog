"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const gamesDb = require("../gamesDb");
const merge = require("../mergeCatalog");

function baseUs(overrides = {}) {
  return {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_us: "70010000000001",
    productCode_us: "HACPAAAAA",
    active_in_base: true,
    ...overrides,
  };
}

test("merge matches regions by loose urlKey and applies active OR-in", () => {
  const usRow = baseUs({ active_in_base: false });
  const jpRow = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_jp: "D70010000000002",
    productCode_jp: "HACPBBBBB",
    supportLanguage: "en",
    active_in_base: true,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [usRow],
    jp: [jpRow],
    hk: [],
    eu: [],
    as: [],
  });
  assert.equal(games.length, 1);
  const merged = games[0];
  assert.equal(merged.nsuid_us, "70010000000001");
  assert.equal(merged.nsuid_jp, "70010000000002"); // D prefix stripped for JP
  assert.equal(merged.productCode_jp, "HACPBBBBB");
  assert.equal(merged.supportLanguage_jp, "en");
  assert.equal(merged.active_in_base, true);
  assert.equal(summary.ruleCounts.jp.k4, 1);
  assert.equal(summary.activeRaiseCounts.jp, 1);
});

test("merge matches by product code with edition disambiguation", () => {
  const usRow = baseUs({
    title: "Game Deluxe Edition",
    urlKey: "game-deluxe-switch",
    nsuid_us: "70010000000010",
    productCode_us: "HACPZZZZZ",
  });
  const jpRows = [
    {
      title: "Game Standard Edition",
      urlKey: "game-standard-switch",
      platform: "Nintendo Switch",
      nsuid_jp: "D70010000000011",
      productCode_jp: "HACPZZZ01",
      active_in_base: true,
    },
    {
      title: "Game Deluxe Edition",
      urlKey: "other-slug-switch",
      platform: "Nintendo Switch",
      nsuid_jp: "D70010000000012",
      productCode_jp: "HACPZZZ02",
      active_in_base: true,
    },
  ];
  const { games } = merge.mergeCatalogs({ us: [usRow], jp: jpRows, hk: [], eu: [], as: [] });
  assert.equal(games.length, 1);
  assert.equal(games[0].nsuid_jp, "70010000000012");
});

test("merge carries an EU description onto the US-based entry", () => {
  const usRow = baseUs();
  const euRow = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000021",
    description: "Short EU hook",
    active_in_base: true,
  };
  const { games } = merge.mergeCatalogs({ us: [usRow], jp: [], hk: [], eu: [euRow], as: [] });
  assert.equal(games.length, 1);
  assert.equal(games[0].description, "Short EU hook");
});

test("merge fills missing genres from the matched EU listing", () => {
  const usRow = baseUs({ genres: [] });
  const euRow = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000021",
    genres: ["Action", "Puzzle"],
    active_in_base: true,
  };
  const { games } = merge.mergeCatalogs({ us: [usRow], jp: [], hk: [], eu: [euRow], as: [] });
  assert.equal(games.length, 1);
  assert.deepEqual(games[0].genres, ["Action", "Puzzle"]);
});

test("merge keeps US genres and does not use Japanese JP tags", () => {
  const withGenres = baseUs({
    urlKey: "with-genres-switch",
    nsuid_us: "70010000000031",
    productCode_us: "HACPAAAA2",
    genres: ["Adventure"],
  });
  const emptyGenres = baseUs({
    title: "Beta Game",
    urlKey: "beta-game-switch",
    nsuid_us: "70010000000032",
    productCode_us: "HACPAAAA3",
    genres: [],
  });
  const jpRow = {
    title: "Beta Game",
    urlKey: "beta-game-switch",
    platform: "Nintendo Switch",
    nsuid_jp: "D70010000000033",
    productCode_jp: "HACPBBBB3",
    genres: ["アクション", "アドベンチャー"],
    active_in_base: true,
  };
  const euRow = {
    title: "Alpha Game",
    urlKey: "with-genres-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000034",
    productCode_eu: "HACPEU001",
    genres: ["Puzzle"],
    active_in_base: true,
  };
  const { games } = merge.mergeCatalogs({
    us: [withGenres, emptyGenres],
    jp: [jpRow],
    hk: [],
    eu: [euRow],
    as: [],
  });
  assert.deepEqual(games.find((g) => g.urlKey === "with-genres-switch").genres, ["Adventure"]);
  assert.equal((games.find((g) => g.urlKey === "beta-game-switch").genres || []).length, 0);
});

test("merge fills empty genres from a duplicate-slug EU leftover", () => {
  const usRow = baseUs({ genres: [] });
  const euMatched = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70050000000002",
    genres: [],
    active_in_base: true,
  };
  const euDuplicate = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000009999",
    genres: ["Action", "Adventure"],
    active_in_base: true,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [usRow],
    jp: [],
    hk: [],
    eu: [euMatched, euDuplicate],
    as: [],
  });
  assert.equal(summary.euBaseDuplicateSkipped, 1);
  const alpha = games.find((row) => row.urlKey === "alpha-game-switch");
  assert.deepEqual(alpha.genres, ["Action", "Adventure"]);
});

test("merge uses title fallback when url keys differ", () => {
  const usRow = baseUs({
    urlKey: "completely-different-us-slug",
    nsuid_us: "70010000000020",
    productCode_us: "",
  });
  const euRow = {
    title: "Alpha Game",
    urlKey: "another-eu-slug",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000021",
    active_in_base: true,
  };
  const { games } = merge.mergeCatalogs({ us: [usRow], jp: [], hk: [], eu: [euRow], as: [] });
  assert.equal(games[0].nsuid_eu, "70010000000021");
});

test("merge applies the manual EU match for the Switch 2 Edition NSUID", () => {
  const usRow = baseUs({
    title: "FANTASY LIFE i: The Girl Who Steals Time Nintendo Switch™ 2 Edition",
    urlKey: "fantasy-life-i-the-girl-who-steals-time-nintendo-switch-2-edition-switch-2",
    platform: "Nintendo Switch 2",
    nsuid_us: "70010000098624",
    productCode_us: "HACPA8C8A",
    active_in_base: true,
  });
  // EU Solr entry has the Upgrade Pack's title (so a different slug) but the
  // Switch 2 Edition's NSUID.
  const euEdition = {
    title: "FANTASY LIFE i: The Girl Who Steals Time - Nintendo Switch™ 2 Edition Upgrade Pack",
    urlKey: "fantasy-life-i-the-girl-who-steals-time-nintendo-switch-2-edition-upgrade-pack-switch-2",
    platform: "Nintendo Switch 2",
    nsuid_eu: "70010000098625",
    dlcType: "GAME",
    active_in_base: true,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [usRow],
    jp: [],
    hk: [],
    eu: [euEdition],
    as: [],
  });
  assert.equal(summary.euBaseAppended, 0);
  assert.equal(games.length, 1);
  assert.equal(games[0].nsuid_eu, "70010000098625");
  assert.equal(games[0].nsuid_us, "70010000098624");
});

test("merge does not attach single Sword EU/JP/HK rows to the double pack", () => {
  // The double pack reuses the single Sword product code (HACPALZAA) and NSUID
  // prefix (7001) in every region, and only exists in US. Its strict_urlkeys
  // entry keeps the product-code auto-match from pulling in the single-game
  // EU/JP/HK rows.
  const usRow = baseUs({
    title: "Pokémon Sword and Pokémon Shield Double Pack Digital Version",
    urlKey: "pokemon-sword-and-pokemon-shield-double-pack-digital-version-switch",
    nsuid_us: "70010000026262",
    productCode_us: "HACPALZAA",
  });
  const euRow = {
    title: "Pokémon Sword",
    urlKey: "pokemon-sword-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000004488",
    productCode_eu: "HACPALZAA",
    active_in_base: true,
  };
  const hkRow = {
    title: "寶可夢 劍",
    platform: "Nintendo Switch",
    nsuid_hk: "70010000026110",
    productCode_hk: "HACPALZAA",
    active_in_base: true,
  };
  const jpRow = {
    title: "ポケットモンスター ソード",
    urlKey: "D70010000004497",
    platform: "Nintendo Switch",
    nsuid_jp: "D70010000004497",
    productCode_jp: "HACPALZA",
    active_in_base: true,
  };
  const { games } = merge.mergeCatalogs({
    us: [usRow],
    jp: [jpRow],
    hk: [hkRow],
    eu: [euRow],
    as: [],
  });
  const bundle = games.find(
    (row) => row.urlKey === "pokemon-sword-and-pokemon-shield-double-pack-digital-version-switch"
  );
  assert.equal(bundle.nsuid_eu, undefined);
  assert.equal(bundle.nsuid_hk, undefined);
  assert.equal(bundle.nsuid_jp, undefined);
});

test("merge appends EU fallback base rows and matches leftovers into them", () => {
  const euRow = {
    title: "Euro Only",
    urlKey: "euro-only-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000300",
    productCode_eu: "HACPDDDDD",
    active_in_base: true,
  };
  const jpRow = {
    title: "Euro Only",
    urlKey: "euro-only-switch",
    platform: "Nintendo Switch",
    nsuid_jp: "D70010000000301",
    productCode_jp: "HACPDDDD1",
    active_in_base: true,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [baseUs()],
    jp: [jpRow],
    hk: [],
    eu: [euRow],
    as: [],
  });
  assert.equal(games.length, 2);
  assert.equal(summary.euBaseAppended, 1);
  const euro = games.find((row) => row.nsuid_eu === "70010000000300");
  assert.equal(euro.nsuid_jp, "70010000000301");
  assert.equal(euro.active_in_base, true);
});

test("merge skips EU fallback rows that duplicate an existing slug", () => {
  const usRow = baseUs({
    urlKey: "alpha-game-switch",
    nsuid_us: "70050000000001",
    nsuid_eu: "70050000000002",
    productCode_us: "HACPA8C8A",
    active_in_base: true,
  });
  // The EU listing has two rows under the same slug: the correct one (7005...)
  // and a duplicate (e.g. a DLC row claiming the full edition's 7001... NSUID).
  // The duplicate becomes an EU fallback leftover and must not append a second
  // entry or overwrite the matched EU NSUID.
  const euMatched = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70050000000002",
    dlcType: "DLC",
    active_in_base: true,
  };
  const euDuplicate = {
    title: "Alpha Game",
    urlKey: "alpha-game-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000009999",
    dlcType: "GAME",
    active_in_base: true,
  };
  const euOnly = {
    title: "Euro Only",
    urlKey: "euro-only-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000000300",
    active_in_base: true,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [usRow],
    jp: [],
    hk: [],
    eu: [euMatched, euDuplicate, euOnly],
    as: [],
  });
  assert.equal(summary.euBaseAppended, 1);
  assert.equal(summary.euBaseDuplicateSkipped, 1);
  assert.equal(games.filter((row) => row.urlKey === "alpha-game-switch").length, 1);
  const alpha = games.find((row) => row.urlKey === "alpha-game-switch");
  assert.equal(alpha.nsuid_eu, "70050000000002");
  assert.equal(alpha.nsuid_us, "70050000000001");
  assert.ok(games.find((row) => row.urlKey === "euro-only-switch"));
});

test("merge promotes active PH leftovers with Philippines aliases and skips inactive ones", () => {
  const active = {
    title: "PH Only",
    urlKey: "ph-only-switch",
    platform: "Nintendo Switch",
    nsuid_as: "70010000000999",
    productCode_as: "HACPZ9999",
    ph_on_sale: true,
    active_in_base: true,
  };
  const inactive = {
    title: "PH Inactive",
    urlKey: "ph-inactive-switch",
    platform: "Nintendo Switch",
    nsuid_as: "70010000000998",
    ph_on_sale: false,
    active_in_base: false,
  };
  const { games, summary } = merge.mergeCatalogs({
    us: [baseUs()],
    jp: [],
    hk: [],
    eu: [],
    as: [active, inactive],
  });
  assert.equal(games.length, 2);
  const promoted = games.find((row) => row.nsuid_as === "70010000000999");
  assert.equal(promoted.nsuid_ph, "70010000000999");
  assert.equal(promoted.productCode_ph, "HACPZ9999");
  assert.equal(games.find((row) => row.nsuid_as === "70010000000998"), undefined);
  assert.equal(summary.leftovers.asActive, 1);
});

test("merge run persists output, log, and games archive", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-merge-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const outputDir = path.join(root, "output");
  const logDir = path.join(root, "logs");
  const started = "2026-01-01T00:00:00.000Z";

  const db = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(db, "us", [baseUs()], {
    started,
    currentNsuids: new Set(["70010000000001"]),
  });
  catalogDb.saveRegionSnapshot(db, "as", [
    {
      title: "PH Only",
      urlKey: "ph-only-switch",
      platform: "Nintendo Switch",
      nsuid_as: "70010000000999",
      ph_on_sale: true,
      active_in_base: true,
    },
  ], { started, currentNsuids: new Set(["70010000000999"]) });
  close(db);

  const result = merge.run({ folder, outputDir, logDir, started });
  assert.equal(result.games.length, 2);
  assert.ok(fs.existsSync(path.join(outputDir, "merged_enriched.json")));
  assert.ok(fs.existsSync(path.join(logDir, "merge_unmatched.log")));

  const gamesDbConn = gamesDb.openGames(folder);
  try {
    assert.equal(gamesDb.countGames(gamesDbConn).total, 2);
    assert.equal(gamesDb.getGame(gamesDbConn, "ph-only-switch").in_latest_run, true);
  } finally {
    close(gamesDbConn);
  }
});

test("merge FireRed English listing and drop other language variants", () => {
  const usEnglish = {
    title: "(English) Pokémon FireRed Version",
    urlKey: "english-pokemon-firered-version-switch",
    platform: "Nintendo Switch",
    nsuid_us: "70010000118613",
    active_in_base: true,
  };
  const usSpanish = {
    title: "(Spanish) Pokémon FireRed Version",
    urlKey: "spanish-pokemon-firered-version-switch",
    platform: "Nintendo Switch",
    nsuid_us: "70010000118623",
    active_in_base: true,
  };
  const euEnglish = {
    title: "Pokémon FireRed Version",
    urlKey: "pokemon-firered-version-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000118614",
    active_in_base: true,
  };
  const euItalian = {
    title: "Pokémon Versione Rosso Fuoco",
    urlKey: "pokemon-versione-rosso-fuoco-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000118635",
    active_in_base: true,
  };
  const hkEnglish = {
    title: "Pokémon FireRed Version（英文版）",
    urlKey: "pok-mon-firered-version-switch",
    platform: "Nintendo Switch",
    nsuid_hk: "70010000118616",
    active_in_base: true,
  };
  const asEnglish = {
    title: "Pokémon FireRed Version",
    urlKey: "pokemon-firered-version-switch",
    platform: "Nintendo Switch",
    nsuid_as: "70010000118617",
    active_in_base: true,
  };

  const { games } = merge.mergeCatalogs({
    us: [usEnglish, usSpanish],
    jp: [],
    hk: [hkEnglish],
    eu: [euEnglish, euItalian],
    as: [asEnglish],
  });

  assert.equal(games.length, 1);
  assert.equal(games[0].urlKey, "pokemon-firered-version-switch");
  assert.equal(games[0].title, "Pokémon FireRed Version");
  assert.equal(games[0].nsuid_us, "70010000118613");
  assert.equal(games[0].nsuid_eu, "70010000118614");
  assert.equal(games[0].nsuid_hk, "70010000118616");
  assert.equal(games[0].nsuid_as, "70010000118617");
  assert.equal(games[0].url, "/us/store/products/pokemon-firered-version-switch/");
});

test("merge drops the excluded Riders Republic Switch 2 listing", () => {
  const { games } = merge.mergeCatalogs({
    us: [
      {
        title: "Riders Republic",
        urlKey: "riders-republic-switch-2",
        platform: "Nintendo Switch 2",
        nsuid_us: "70010000122503",
        active_in_base: true,
      },
      {
        title: "Other Game",
        urlKey: "other-game-switch",
        platform: "Nintendo Switch",
        nsuid_us: "70010000000001",
        active_in_base: true,
      },
    ],
    jp: [],
    hk: [],
    eu: [],
    as: [],
  });

  assert.deepEqual(games.map((g) => g.urlKey), ["other-game-switch"]);
});

test("merge LeafGreen English listing and drop other language variants", () => {
  const usEnglish = {
    title: "(English) Pokémon LeafGreen Version",
    urlKey: "english-pokemon-leafgreen-version-switch",
    platform: "Nintendo Switch",
    nsuid_us: "70010000118618",
    active_in_base: true,
  };
  const usSpanish = {
    title: "(Spanish) Pokémon LeafGreen Version",
    urlKey: "spanish-pokemon-leafgreen-version-switch",
    platform: "Nintendo Switch",
    nsuid_us: "70010000118625",
    active_in_base: true,
  };
  const euEnglish = {
    title: "Pokémon LeafGreen Version",
    urlKey: "pokemon-leafgreen-version-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000118619",
    active_in_base: true,
  };
  const euItalian = {
    title: "Pokémon Versione Verde Foglia",
    urlKey: "pokemon-versione-verde-foglia-switch",
    platform: "Nintendo Switch",
    nsuid_eu: "70010000118636",
    active_in_base: true,
  };
  const hkEnglish = {
    title: "Pokémon LeafGreen Version（英文版）",
    urlKey: "pok-mon-leafgreen-version-switch",
    platform: "Nintendo Switch",
    nsuid_hk: "70010000118621",
    active_in_base: true,
  };
  const asEnglish = {
    title: "Pokémon LeafGreen Version",
    urlKey: "pokemon-leafgreen-version-switch",
    platform: "Nintendo Switch",
    nsuid_as: "70010000118622",
    active_in_base: true,
  };

  const { games } = merge.mergeCatalogs({
    us: [usEnglish, usSpanish],
    jp: [],
    hk: [hkEnglish],
    eu: [euEnglish, euItalian],
    as: [asEnglish],
  });

  assert.equal(games.length, 1);
  assert.equal(games[0].urlKey, "pokemon-leafgreen-version-switch");
  assert.equal(games[0].title, "Pokémon LeafGreen Version");
  assert.equal(games[0].url, "/us/store/products/pokemon-leafgreen-version-switch/");
  assert.equal(games[0].nsuid_us, "70010000118618");
  assert.equal(games[0].nsuid_eu, "70010000118619");
  assert.equal(games[0].nsuid_hk, "70010000118621");
  assert.equal(games[0].nsuid_as, "70010000118622");
});
