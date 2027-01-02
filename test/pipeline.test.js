"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const zlib = require("zlib");

const { close } = require("../db");
const pricesDb = require("../pricesDb");
const lowestDb = require("../lowestDb");
const referenceDb = require("../referenceDb");
const popularityDb = require("../popularityDb");
const rowBuilder = require("../rowBuilder");
const getPrices = require("../getPrices");
const trackLowest = require("../trackLowest");
const popularity = require("../popularity");
const buildWebsite = require("../buildWebsite");
const exportSwitch = require("../exportSwitch");
const verifySwitch = require("../verifySwitch");
const { createHltbMatcher } = require("../hltbMatcher");

const NOW = new Date("2026-12-19T00:00:00Z");

function price(overrides = {}) {
  return {
    regular: "100",
    regular_currency: "USD",
    sale: "50",
    sale_currency: "USD",
    sale_start: "2026-12-01T00:00:00Z",
    sale_end: "2026-12-31T00:00:00Z",
    ...overrides,
  };
}

test("row builder filters active discounts, excluded countries, and applies formatting", () => {
  const merged = [
    {
      title: "Alpha Game",
      urlKey: "alpha-game-switch",
      platform: "Nintendo Switch",
      url: "/us/store/products/alpha-game-switch/",
      genres: ["Action", "Adventure"],
      publisher: "Pub",
      releaseDate: "2025-01-01T00:00:00.000Z",
      dlcType: "GAME",
      imageSquare: "https://img/alpha.jpg",
      nsuid_us: "70010000000001",
      active_in_base: true,
    },
    {
      title: "Expired Game",
      urlKey: "expired-game-switch",
      platform: "Nintendo Switch",
      active_in_base: true,
    },
    {
      title: "Inactive Game",
      urlKey: "inactive-game-switch",
      platform: "Nintendo Switch",
      active_in_base: false,
    },
  ];
  const priceCache = [
    {
      key: "alpha-game-switch",
      prices: {
        US: price({ regular: "100", sale: "25" }),
        CA: price({ regular: "120", sale_currency: "CAD" }),
        CO: price({ currency: "COP" }),
      },
    },
    {
      key: "expired-game-switch",
      prices: { US: price({ sale_end: "2026-01-01T00:00:00Z" }) },
    },
    {
      key: "inactive-game-switch",
      prices: { US: price() },
    },
  ];
  const matchHltb = createHltbMatcher([
    { game_id: 7, game_name: "Alpha Game", comp_main: 7200, comp_plus: 10800, comp_100: 18000 },
  ]);
  const replacements = new Map();
  const metaMap = rowBuilder.buildMetacriticMap(
    [{ slug: "alpha-game", critic_score: "85" }],
    replacements
  );

  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb,
    metaMap,
    replacements,
    popularityBySlug: { "alpha-game-switch": 12 },
    now: NOW,
  });
  // Every active entry gets a row; only discounted ones are on sale.
  assert.equal(rows.length, 2);
  const row = rows.find((item) => item.Slug === "alpha-game-switch");
  assert.equal(row.onSale, true);
  assert.equal(row.isPreorder, false);
  assert.equal(row.Slug, "alpha-game-switch");
  assert.equal(row.Title, "Alpha Game");
  assert.equal(row.SalePrice, "25");
  assert.equal(row.CanadaPrice, "50");
  assert.equal(row.ColombiaPrice, ""); // ignored country removed
  assert.equal(row.PercentOff, "75%");
  assert.equal(row.Price, "100");
  assert.equal(row.Currency, "USD");
  assert.deepEqual(row.RegularPrices, { US: "100", CA: "120" });
  assert.equal(row.SaleEnds, "2026-12-31");
  assert.equal(row.SaleStarted, "2026-12-01");
  assert.equal(row.MainStory, 2);
  assert.equal(row.MainExtra, 3);
  assert.equal(row.Completionist, 5);
  assert.equal(row.LowestPrice, "/game/7");
  assert.equal(row.SCORE, "85");
  assert.equal(
    row.OpenCriticURL,
    "https://www.metacritic.com/game/alpha-game/critic-reviews/?platform=nintendo-switch"
  );
  assert.equal(row.Popularity, "12");
  assert.equal(row.URL, "https://www.nintendo.com/us/store/products/alpha-game-switch/");
  assert.ok(row.Image.startsWith("https://images.weserv.nl/?url="));
  assert.equal(row.genre, "Action, Adventure");
  assert.equal(row.ESRBRating, "GAME");
  assert.equal(row.NumberofPlayers, "https://shope.ee/5ALD8alAHo");
  assert.equal(row.OpenCriticURL.includes("alpha-game"), true);
  assert.equal(row.description, "");
  assert.deepEqual(row.screenshots, []);

  // The expired game keeps its metadata page with the regular price fields.
  const expired = rows.find((item) => item.Slug === "expired-game-switch");
  assert.ok(expired);
  assert.equal(expired.onSale, false);
  assert.equal(expired.Title, "Expired Game");
  assert.equal(expired.SaleStarted, rowBuilder.NO_SALE_START);
  assert.equal(expired.SaleEnds, "");
  assert.equal(expired.SalePrice, "100");
  assert.equal(expired.PercentOff, "");
  assert.equal(expired.Price, "100");
  assert.equal(expired.Currency, "USD");
  assert.equal(expired.CanadaPrice, "");
  assert.deepEqual(expired.RegularPrices, {});
});

test("row builder keeps the US regular price when only another region is on sale", () => {
  const merged = [
    {
      title: "Regional Sale Game",
      urlKey: "regional-sale-game-switch",
      platform: "Nintendo Switch",
      nsuid_us: "70010000001001",
      nsuid_eu: "70010000001002",
      active_in_base: true,
    },
  ];
  const priceCache = [
    {
      key: "regional-sale-game-switch",
      prices: {
        // US is at its regular price; the EU window (AU/CH/...) is the sale.
        US: price({ regular: "49.99", sale: null, sale_currency: null, sale_start: null, sale_end: null }),
        AU: price({
          regular: "74.95",
          regular_currency: "AUD",
          sale: "29.98",
          sale_currency: "AUD",
        }),
      },
    },
  ];
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb: createHltbMatcher([]),
    metaMap: new Map(),
    replacements: new Map(),
    now: NOW,
  });
  const row = rows.find((item) => item.Slug === "regional-sale-game-switch");
  assert.equal(row.onSale, true);
  // The US field is the card's US price display: regular price here, not "".
  assert.equal(row.SalePrice, "49.99");
  assert.equal(row.Price, "49.99");
  assert.equal(row.AustraliaPrice, "29.98");
  assert.deepEqual(row.RegularPrices, { AU: "74.95" });
  assert.equal(row.PercentOff, "60%");
  assert.equal(row.SaleEnds, "2026-12-31");
});

test("row builder keeps pre-order prices and classifies them as pre-order", () => {
  const merged = [
    {
      title: "Preorder Sale Game",
      urlKey: "preorder-sale-game-switch",
      platform: "Nintendo Switch",
      releaseDate: "2027-01-07T00:00:00.000Z",
      nsuid_us: "70010000129796",
      active_in_base: true,
    },
    {
      title: "Preorder Full Price Game",
      urlKey: "preorder-full-game-switch",
      platform: "Nintendo Switch",
      releaseDate: "2027-02-11T00:00:00.000Z",
      nsuid_us: "70010000129797",
      active_in_base: true,
    },
  ];
  const preorderWindow = {
    sale_start: "2026-12-31T17:00:00Z",
    sale_end: "2027-01-25T07:59:59Z",
    sales_status: "preorder",
  };
  const priceCache = [
    {
      key: "preorder-sale-game-switch",
      prices: {
        US: price({ regular: "4.99", sale: "2.49", ...preorderWindow }),
        CA: price({
          regular: "6.99",
          sale: "3.49",
          sale_currency: "CAD",
          ...preorderWindow,
        }),
      },
    },
    {
      key: "preorder-full-game-switch",
      prices: {
        US: price({
          regular: "59.99",
          sale: null,
          sale_currency: null,
          sale_start: null,
          sale_end: null,
          sales_status: "preorder",
        }),
      },
    },
  ];
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb: createHltbMatcher([]),
    metaMap: new Map(),
    replacements: new Map(),
    now: new Date("2027-01-02T00:00:00Z"),
  });
  const discounted = rows.find((item) => item.Slug === "preorder-sale-game-switch");
  assert.equal(discounted.isPreorder, true);
  assert.equal(discounted.onSale, true);
  assert.equal(discounted.SalePrice, "2.49");
  assert.equal(discounted.CanadaPrice, "3.49");
  assert.equal(discounted.Price, "4.99");
  assert.equal(discounted.PercentOff, "50%");
  assert.equal(discounted.SaleStarted, "2026-12-31");
  assert.equal(discounted.SaleEnds, "2027-01-25");
  assert.deepEqual(discounted.RegularPrices, { US: "4.99", CA: "6.99" });

  // A pre-order without a discount is still classified, priced at regular.
  const fullPrice = rows.find((item) => item.Slug === "preorder-full-game-switch");
  assert.equal(fullPrice.isPreorder, true);
  assert.equal(fullPrice.onSale, false);
  assert.equal(fullPrice.SalePrice, "59.99");
  assert.equal(fullPrice.Price, "59.99");
  assert.equal(fullPrice.SaleStarted, rowBuilder.NO_SALE_START);
});

test("row builder requires latest scraper membership for an active sale", () => {
  const merged = [
    {
      title: "Listed Game",
      urlKey: "listed-game-switch",
      platform: "Nintendo Switch",
      nsuid_us: "70010000000001",
      nsuid_eu: "70010000000051",
      active_in_base: true,
    },
    {
      title: "Dropped Game",
      urlKey: "dropped-game-switch",
      platform: "Nintendo Switch",
      nsuid_us: "70010000000002",
      active_in_base: true,
    },
  ];
  const priceCache = [
    { key: "listed-game-switch", prices: { US: price(), JP: price({ sale_currency: "JPY" }) } },
    { key: "dropped-game-switch", prices: { US: price() } },
  ];
  const membership = {
    us: new Set(["70010000000001"]),
    jp: new Set(),
  };
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb: createHltbMatcher([]),
    metaMap: new Map(),
    replacements: new Map(),
    now: NOW,
    membership,
  });
  const listed = rows.find((r) => r.Slug === "listed-game-switch");
  const dropped = rows.find((r) => r.Slug === "dropped-game-switch");
  assert.equal(listed.onSale, true);
  assert.equal(listed.SalePrice, "50");
  // US membership confirmed the sale; JP is not part of the JP membership.
  assert.equal(listed.SaleEnds, "2026-12-31");
  // Still has a future sale_end date, but the US scraper no longer lists it.
  assert.equal(dropped.onSale, false);
  assert.equal(dropped.SaleStarted, rowBuilder.NO_SALE_START);
  // Off-sale rows carry the regular price instead of the stale discount.
  assert.equal(dropped.SalePrice, "100");
  assert.equal(dropped.Price, "100");
});

test("row builder computes SaleEnds only from membership-confirmed regions", () => {
  const merged = [
    {
      title: "Two Region Game",
      urlKey: "two-region-switch",
      platform: "Nintendo Switch",
      nsuid_us: "70010000000001",
      nsuid_eu: "70010000000051",
      active_in_base: true,
    },
  ];
  const priceCache = [
    {
      key: "two-region-switch",
      prices: {
        US: price({
          regular: "40",
          sale: "20",
          sale_start: "2026-12-10T00:00:00Z",
          sale_end: "2027-01-10T00:00:00Z",
        }),
        CA: price({
          regular: "50",
          sale: "25",
          sale_currency: "CAD",
          sale_start: "2026-12-10T00:00:00Z",
          sale_end: "2027-01-10T00:00:00Z",
        }),
        AU: price({
          regular: "60",
          sale: "15",
          sale_currency: "AUD",
          sale_start: "2026-12-01T00:00:00Z",
          sale_end: "2026-12-20T00:00:00Z",
        }),
      },
    },
  ];
  // EU membership is empty: AU's stale 2026-12-20 end must be ignored.
  const membership = {
    us: new Set(["70010000000001"]),
    eu: new Set(),
  };
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb: createHltbMatcher([]),
    metaMap: new Map(),
    replacements: new Map(),
    now: NOW,
    membership,
  });
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.onSale, true);
  assert.equal(row.SaleEnds, "2027-01-10");
  assert.equal(row.SaleStarted, "2026-12-10");
  assert.equal(row.CanadaPrice, "25");
  // AU is not on sale: regular price instead of the expired sale price.
  assert.equal(row.AustraliaPrice, "60");
});

test("row builder carries the merged description into the row", () => {
  const merged = [
    {
      title: "Described Game",
      urlKey: "described-game-switch",
      platform: "Nintendo Switch",
      description: "  A short store hook.  ",
      active_in_base: true,
    },
  ];
  const rows = rowBuilder.buildRows(
    merged,
    [{ key: "described-game-switch", prices: { US: price() } }],
    { matchHltb: createHltbMatcher([]), metaMap: new Map(), replacements: new Map(), now: NOW }
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].description, "A short store hook.");
});

test("row builder turns screenshot public IDs into Nintendo asset URLs", () => {
  assert.deepEqual(rowBuilder.buildScreenshotUrls({}), []);
  assert.deepEqual(rowBuilder.buildScreenshotUrls({ screenshots: ["", "  "] }), []);
  assert.deepEqual(
    rowBuilder.buildScreenshotUrls({
      screenshots: ["store/software/switch/1/a", "/store/software/switch/1/b", "store/software/switch/1/a"],
    }),
    [
      "https://assets.nintendo.com/image/upload/q_auto/f_auto/dpr_2.0/store/software/switch/1/a",
      "https://assets.nintendo.com/image/upload/q_auto/f_auto/dpr_2.0/store/software/switch/1/b",
    ]
  );
  assert.deepEqual(
    rowBuilder.buildScreenshotUrls({ screenshots: ["https://cdn.example/shot.jpg"] }),
    ["https://cdn.example/shot.jpg"]
  );
});

test("row builder formats SaleEnds and SaleStarted in UTC", () => {
  const merged = [
    {
      title: "Late UTC Game",
      urlKey: "late-utc-switch",
      platform: "Nintendo Switch",
      active_in_base: true,
    },
  ];
  const priceCache = [
    {
      key: "late-utc-switch",
      prices: {
        US: price({
          regular: "100",
          sale: "50",
          sale_start: "2026-12-01T22:59:59Z",
          sale_end: "2027-01-06T22:59:59Z",
        }),
      },
    },
  ];
  const rows = rowBuilder.buildRows(merged, priceCache, {
    matchHltb: createHltbMatcher([]),
    metaMap: new Map(),
    replacements: new Map(),
    now: NOW,
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].SaleEnds, "2027-01-06");
  assert.equal(rows[0].SaleStarted, "2026-12-01");
});

test("row builder picks image order based on NSUID prefix and regular fallback", () => {
  const euFirst = rowBuilder.buildImageUrl({
    nsuid_us: "70010000000001",
    imageSquare_eu: "https://eu.jpg",
    imageSquare: "https://us.jpg",
  });
  assert.ok(euFirst.includes(encodeURIComponent("https://eu.jpg")));
  const usFirst = rowBuilder.buildImageUrl({
    nsuid_us: "70010000000001",
    imageSquare_eu: "",
    imageSquare: "https://us.jpg",
  });
  assert.ok(usFirst.includes(encodeURIComponent("https://us.jpg")));
  const altPrefix = rowBuilder.buildImageUrl({
    nsuid_us: "70090000000001",
    imageSquare_eu: "https://eu.jpg",
    imageSquare: "https://us.jpg",
  });
  assert.ok(altPrefix.includes(encodeURIComponent("https://us.jpg")));
  assert.deepEqual(
    rowBuilder.pickRegular({ JP: { regular: "500", regular_currency: "JPY" } }),
    { code: "JP", currency: "JPY", value: "500" }
  );
});

test("row builder applies slug replacement and -s rule for metacritic matching", () => {
  const replacements = new Map([["old-slug-switch", "new-slug-switch"]]);
  const metaMap = rowBuilder.buildMetacriticMap(
    [{ slug: "new-slug", critic_score: "77" }],
    replacements
  );
  const merged = [
    {
      title: "Replaced",
      urlKey: "old-slug-switch",
      platform: "Nintendo Switch",
      active_in_base: true,
    },
  ];
  const rows = rowBuilder.buildRows(
    merged,
    [{ key: "old-slug-switch", prices: { US: price() } }],
    { matchHltb: createHltbMatcher([]), metaMap, replacements, now: NOW }
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].Slug, "old-slug-switch");
  assert.equal(rows[0].SCORE, "77");
});

test("getPrices pure helpers reuse active sales and batch by region group", () => {
  const now = NOW.getTime();
  assert.equal(getPrices.saleStillActive({ prices: { US: price() } }, "US", now), true);
  assert.equal(
    getPrices.saleStillActive({ prices: { US: price({ sale_end: "2026-01-01T00:00:00Z" }) } }, "US", now),
    false
  );
  const merged = getPrices.mergePriceMaps(
    { US: price({ sale: "50" }) },
    { US: price({ sale: "40" }), JP: price({ sale_currency: "JPY" }) },
    now
  );
  assert.equal(merged.US.sale, "40");
  assert.ok(merged.JP);

  const entries = [
    {
      key: "a-switch",
      urlKey: "a-switch",
      active_in_base: true,
      nsuid_us: "1",
      nsuid_eu: "2",
      nsuid_as: "3",
      nsuid_jp: "D4",
      nsuid_kr: "5",
      nsuid_hk: "6",
      supportLanguage_jp: "en",
      supportLanguage_hk: "ja",
      prices: { US: price({ sale_end: "2026-12-31T00:00:00Z" }) },
    },
    {
      key: "inactive-switch",
      active_in_base: false,
      nsuid_us: "9",
      prices: {},
    },
  ];
  const { countryToIds, countryToIdToIndexes } = getPrices.buildCountryBatches(entries, {
    groupArg: "all",
    now,
  });
  assert.deepEqual(countryToIds.US ?? [], []); // known active sale skipped
  assert.deepEqual(countryToIds.MX, ["1"]);
  assert.deepEqual(countryToIds.JP, ["D4"]);
  assert.deepEqual(countryToIds.HK ?? [], []); // no English -> skipped
  assert.deepEqual(countryToIdToIndexes.MX["1"], [0]);
  assert.deepEqual(countryToIds.PH, ["3"]);

  const usOnly = getPrices.buildCountryBatches(entries, { groupArg: "us", now });
  assert.deepEqual(Object.keys(usOnly.countryToIds).sort(), ["AR", "BR", "CA", "MX"]);

  const apiRow = {
    title_id: "1",
    regular_price: { raw_value: "10", currency: "USD" },
    discount_price: {
      raw_value: "5",
      currency: "USD",
      start_datetime: "2026-12-01T00:00:00Z",
      end_datetime: "2026-12-31T00:00:00Z",
    },
  };
  assert.deepEqual(getPrices.formatPriceRow(apiRow), {
    regular: "10",
    regular_currency: "USD",
    sale: "5",
    sale_currency: "USD",
    sale_start: "2026-12-01T00:00:00Z",
    sale_end: "2026-12-31T00:00:00Z",
    sales_status: null,
  });

  // Non-onsale responses carry a placeholder 0 regular price; never store it.
  for (const status of ["not_found", "sales_termination", "unreleased"]) {
    assert.deepEqual(
      getPrices.formatPriceRow({
        title_id: "2",
        sales_status: status,
        regular_price: { raw_value: "0", currency: "PHP" },
      }),
      {
        regular: null,
        regular_currency: null,
        sale: null,
        sale_currency: null,
        sale_start: null,
        sale_end: null,
        sales_status: status,
      }
    );
  }
  // Pre-order responses carry real regular/discount prices before release and
  // keep them, tagged with the preorder status for website classification.
  assert.deepEqual(
    getPrices.formatPriceRow({
      title_id: "70010000129796",
      sales_status: "preorder",
      regular_price: { raw_value: "4.99", currency: "USD" },
      discount_price: {
        raw_value: "2.49",
        currency: "USD",
        start_datetime: "2026-12-31T17:00:00Z",
        end_datetime: "2027-01-25T07:59:59Z",
      },
    }),
    {
      regular: "4.99",
      regular_currency: "USD",
      sale: "2.49",
      sale_currency: "USD",
      sale_start: "2026-12-31T17:00:00Z",
      sale_end: "2027-01-25T07:59:59Z",
      sales_status: "preorder",
    }
  );
  // A genuine free title is sold ("onsale") at 0 and keeps its zero price.
  assert.equal(
    getPrices.formatPriceRow({
      title_id: "3",
      sales_status: "onsale",
      regular_price: { raw_value: "0", currency: "USD" },
    }).regular,
    "0"
  );
  const applied = getPrices.mergeBack(entries, "MX", [apiRow], { MX: { "1": [0] } });
  assert.equal(applied, 1);
  assert.equal(entries[0].prices.MX.sale, "5");

  const cache = getPrices.toPriceCache(entries);
  assert.equal(cache.length, 1);
  assert.equal(cache[0].key, "a-switch");
});

test("price cache drops rows whose regional NSUID was remapped by the merge", () => {
  const staleEu = price({
    regular: "94.58",
    regular_currency: "AUD",
    sale: "56.74",
    sale_currency: "AUD",
    sale_end: "2027-01-05T12:59:59Z",
  });
  const previous = [
    {
      key: "pack-switch",
      prices: {
        US: price({ regular: "2.59", regular_currency: "USD", sale: null, sale_currency: null, sale_start: null, sale_end: null }),
        AU: staleEu,
      },
    },
  ];
  const entries = [
    {
      key: "pack-switch",
      urlKey: "pack-switch",
      active_in_base: true,
      nsuid_us: "70050000057695",
      nsuid_eu: "70050000057696",
      prices: {},
    },
  ];
  // Cached AU price came from the old EU NSUID (a different edition); the
  // remapped slug must drop it and refetch the pack's own EU NSUID.
  const remapped = new Map([["pack-switch", { US: "70050000057695", AU: "70010000098625" }]]);
  assert.equal(getPrices.hydratePreviousPrices(entries, previous, remapped), 1);
  assert.equal(entries[0].prices.US.regular, "2.59");
  assert.equal(entries[0].prices.AU, undefined);
  const now = Date.parse("2026-12-20T00:00:00Z");
  const batches = getPrices.buildCountryBatches(entries, { groupArg: "eu", now });
  assert.deepEqual(batches.countryToIds.AU, ["70050000057696"]);
  getPrices.mergeBack(
    entries,
    "AU",
    [{ title_id: "70050000057696", sales_status: "onsale", regular_price: { raw_value: "3.63", currency: "AUD" } }],
    { AU: { 70050000057696: [0] } }
  );
  assert.deepEqual(
    getPrices.toPriceSources(entries).get("pack-switch"),
    { US: "70050000057695", AU: "70050000057696" }
  );

  const unchanged = [{ ...entries[0], prices: {} }];
  const same = new Map([["pack-switch", { US: "70050000057695", AU: "70050000057696" }]]);
  getPrices.hydratePreviousPrices(unchanged, previous, same);
  assert.equal(unchanged[0].prices.AU.sale, "56.74");
});

test("pre-order cache rows are re-checked while their status is time-sensitive", () => {
  const now = Date.parse("2027-01-02T00:00:00Z");
  const preorder = {
    key: "preorder-switch",
    urlKey: "preorder-switch",
    active_in_base: true,
    nsuid_us: "70010000129796",
    prices: {
      US: price({
        regular: "4.99",
        sale: "2.49",
        sale_start: "2026-12-31T17:00:00Z",
        sale_end: "2027-01-25T07:59:59Z",
        sales_status: "preorder",
      }),
    },
  };
  assert.equal(getPrices.isPreorderPrice(preorder.prices.US), true);
  // Re-checked even though the pre-order discount window is still active.
  const { countryToIds } = getPrices.buildCountryBatches([preorder], { groupArg: "us", now });
  assert.ok(countryToIds.US?.includes("70010000129796"));

  // Legacy rows whose pre-order prices were discarded as nulls also get fetched.
  const wiped = {
    key: "wiped-preorder-switch",
    urlKey: "wiped-preorder-switch",
    active_in_base: true,
    nsuid_us: "70010000129797",
    prices: { US: { regular: null, sale: null, sales_status: "preorder" } },
  };
  const wipedBatches = getPrices.buildCountryBatches([wiped], { groupArg: "us", now });
  assert.ok(wipedBatches.countryToIds.US?.includes("70010000129797"));
});

test("unverified zero-price cache rows are re-checked once", () => {
  const now = Date.parse("2026-06-01T00:00:00Z");
  const entry = (us) => ({
    key: "zero-switch",
    urlKey: "zero-switch",
    active_in_base: true,
    nsuid_us: "1",
    prices: { US: us },
  });
  const legacy = entry({ regular: "0", regular_currency: "USD", sale: null });
  assert.equal(getPrices.isUnverifiedZeroPrice(legacy, "US"), true);
  const { countryToIds } = getPrices.buildCountryBatches([legacy], { groupArg: "us", now });
  assert.deepEqual(countryToIds.US, ["1"]);

  const confirmed = entry({
    regular: "0",
    regular_currency: "USD",
    sale: null,
    sales_status: "onsale",
  });
  assert.equal(getPrices.isUnverifiedZeroPrice(confirmed, "US"), false);
  const { countryToIds: skipped } = getPrices.buildCountryBatches([confirmed], { groupArg: "us", now });
  assert.deepEqual(skipped.US ?? [], []);
});

test("getPrices run writes cache and offers using an injected fetcher", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-prices-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const entriesPath = path.join(root, "merged.json");
  fs.writeFileSync(
    entriesPath,
    JSON.stringify([
      {
        title: "Game",
        urlKey: "game-switch",
        active_in_base: true,
        nsuid_us: "70010000000001",
        prices: {},
      },
    ])
  );
  const calls = [];
  const result = await getPrices.run({
    folder,
    groupArg: "us",
    entriesPath,
    now: NOW.getTime(),
    observedAt: NOW.toISOString(),
    fetchCountry: async (country, ids) => {
      calls.push({ country, ids });
      return {
        country,
        prices: ids.map((id) => ({
          title_id: id,
          regular_price: { raw_value: "10", currency: "USD" },
          discount_price: {
            raw_value: "5",
            currency: "USD",
            start_datetime: "2026-12-01T00:00:00Z",
            end_datetime: "2026-12-31T00:00:00Z",
          },
        })),
      };
    },
  });
  assert.deepEqual(
    calls.map((c) => c.country).sort(),
    ["AR", "BR", "CA", "MX", "US"]
  );
  assert.equal(result.cacheEntries, 1);
  assert.ok(result.offers >= 5);
  const db = pricesDb.openPrices(folder);
  try {
    assert.equal(pricesDb.loadPrices(db)[0].prices.US.sale, "5");
    assert.equal(pricesDb.loadPriceSources(db).get("game-switch").US, "70010000000001");
    assert.ok(pricesDb.countOffers(db) >= 5);
  } finally {
    close(db);
  }
});

test("trackLowest computes new low, match, not low, and excluded country rules", () => {
  const rates = {
    php: 58,
    usd: 1,
    ars: 1000,
    jpy: 150,
    aud: 1.5,
    cop: 4000,
  };
  const entries = [
    {
      key: "game-switch",
      prices: {
        US: price({ regular: "100", sale: "30" }),
        JP: price({ regular: "5000", sale: "4000", sale_currency: "JPY", regular_currency: "JPY" }),
        CO: price({ regular: "100000", sale: "50000", sale_currency: "COP", regular_currency: "COP" }),
      },
    },
  ];
  const existing = {
    "game-switch": {
      US: { price: 40, currency: "USD", date: "2026-01-01" },
      JP: { price: 4000, currency: "JPY", date: "2026-01-01" },
      CO: { price: 60000, currency: "COP", date: "2026-01-01" },
    },
  };
  const { lowest, statusFeed, stats } = trackLowest.computeLowest({
    entries,
    lowest: existing,
    rates,
    now: NOW.getTime(),
    today: "2026-12-19",
  });
  assert.equal(lowest["game-switch"].US.currentSale.status, "not_low");
  assert.equal(lowest["game-switch"].JP.currentSale.status, "matches_low");
  assert.equal(lowest["game-switch"].CO.currentSale.status, "not_low"); // excluded never new_low
  assert.equal(lowest["game-switch"].CO.price, 50000);
  assert.equal(statusFeed["game-switch"].US, "not_low");
  assert.equal(stats.aboveLow, 2);
  assert.equal(stats.matched, 1);

  // A cheaper US sale becomes new_low.
  const cheaper = trackLowest.computeLowest({
    entries: [{ key: "game-switch", prices: { US: price({ regular: "100", sale: "20" }) } }],
    lowest: existing,
    rates,
    now: NOW.getTime(),
    today: "2026-12-20",
  });
  assert.equal(cheaper.lowest["game-switch"].US.currentSale.status, "new_low");
  assert.equal(cheaper.stats.lowered, 1);

  // Stale currentSale on unobserved countries is cleared.
  const stale = structuredClone(lowest);
  stale["game-switch"].JP.currentSale = { ...stale["game-switch"].JP.currentSale };
  const refreshed = trackLowest.computeLowest({
    entries: [{ key: "game-switch", prices: { US: price() } }],
    lowest: stale,
    rates,
    now: NOW.getTime(),
    today: "2026-12-20",
  });
  assert.equal(refreshed.lowest["game-switch"].JP.currentSale, undefined);
});

test("popularity helpers extract slug per page URL", () => {
  assert.equal(popularity.extractSlug("https://maysaleba.github.io/switch/alpha-game-switch/"), "alpha-game-switch");
  const map = popularity.slugViewsFromResponse({
    rows: [
      { dimensionValues: [{ value: "https://site/games/a-switch" }], metricValues: [{ value: "12" }] },
      { dimensionValues: [{ value: "https://site/games/b-switch" }], metricValues: [{ value: "3" }] },
    ],
  });
  assert.equal(map.get("a-switch"), "12");
  assert.equal(map.get("b-switch"), "3");
});

test("buildWebsite + export + verify round-trip on synthetic state", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-build-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const entriesPath = path.join(root, "merged_enriched.json");
  const dataDir = path.join(root, "switch-data");

  fs.writeFileSync(
    entriesPath,
    JSON.stringify([
      {
        title: "Alpha Game",
        urlKey: "alpha-game-switch",
        platform: "Nintendo Switch",
        url: "/alpha-game",
        genres: ["Action"],
        publisher: "Pub",
        releaseDate: "2025-01-01T00:00:00.000Z",
        imageSquare: "https://img/a.jpg",
        description: "A short store hook.",
        screenshots: ["store/software/switch/70010000000001/shot-a"],
        nsuid_us: "70010000000001",
        active_in_base: true,
      },
      {
        title: "Beta Game",
        urlKey: "beta-game-switch",
        platform: "Nintendo Switch",
        url: "/beta-game",
        genres: ["Puzzle"],
        publisher: "Pub",
        releaseDate: "2025-02-01T00:00:00.000Z",
        imageSquare: "https://img/b.jpg",
        nsuid_us: "70010000000002",
        active_in_base: true,
      },
      {
        title: "Gamma Game",
        urlKey: "gamma-game-switch",
        platform: "Nintendo Switch",
        url: "/gamma-game",
        genres: ["Racing"],
        publisher: "Pub",
        releaseDate: "2025-03-01T00:00:00.000Z",
        imageSquare: "https://img/c.jpg",
        description: "Archived game without a current discount.",
        nsuid_us: "70010000000003",
        active_in_base: true,
      },
      {
        title: "Delta Game",
        urlKey: "delta-game-switch",
        platform: "Nintendo Switch",
        url: "/delta-game",
        genres: ["Action"],
        publisher: "Pub",
        releaseDate: "2025-04-01T00:00:00.000Z",
        imageSquare: "https://img/d.jpg",
        nsuid_us: "70010000000004",
        active_in_base: true,
      },
    ])
  );

  let conn = pricesDb.openPrices(folder);
  pricesDb.replacePrices(
    conn,
    [
      { key: "alpha-game-switch", prices: { US: price(), PH: price({ sale: "100", sale_currency: "PHP", regular_currency: "PHP" }) } },
      { key: "beta-game-switch", prices: { US: price() } },
      // Off-sale game with a cached regular price: listable, never on sale.
      {
        key: "delta-game-switch",
        prices: { US: price({ sale: "", sale_currency: "", sale_start: "", sale_end: "" }) },
      },
    ],
    NOW.toISOString()
  );
  close(conn);

  conn = lowestDb.openLowest(folder);
  lowestDb.saveLowest(conn, {
    "alpha-game-switch": {
      US: {
        price: 50,
        currency: "USD",
        date: "2026-12-01",
        currentSale: {
          price: 50,
          currency: "USD",
          status: "matches_low",
          statusRule: "global_php_v5",
          historicPrice: 50,
          saleStart: "2026-12-01T00:00:00Z",
          saleEnd: "2026-12-31T00:00:00Z",
        },
      },
    },
  });
  close(conn);

  conn = referenceDb.openHltb(folder);
  referenceDb.replaceHltb(conn, [
    { game_id: 7, game_name: "Alpha Game", comp_main: 7200, comp_plus: 0, comp_100: 0 },
  ]);
  close(conn);

  conn = referenceDb.openMetacritic(folder);
  referenceDb.replaceMetacritic(conn, [{ id: "1", title: "Alpha", slug: "alpha-game", critic_score: "80" }]);
  close(conn);

  conn = popularityDb.openPopularity(folder);
  popularityDb.savePopularity(conn, { "alpha-game-switch": 9 }, Math.floor(NOW.getTime() / 1000));
  close(conn);

  const built = buildWebsite.build({ folder, entriesPath, now: NOW });
  assert.equal(built.count, 4);
  const exported = exportSwitch.exportData(built.output, dataDir);
  assert.equal(exported.count, 4);
  assert.equal(exported.onSaleCount, 2);
  assert.equal(exported.unpricedCount, 1);
  const verified = verifySwitch.verify({ folder, dataDir });
  assert.deepEqual(verified.failures, []);

  const catalog = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "catalog.json.gz"))).toString("utf8")
  );
  const alpha = catalog.find((row) => row.Slug === "alpha-game-switch");
  assert.equal(alpha.SalePrice, "50");
  assert.equal(alpha.MainStory, 2);
  assert.equal(alpha.SCORE, "80");
  assert.equal(alpha.Popularity, "9");
  // Screenshots and descriptions stay in detail buckets, never in the list files.
  assert.equal(alpha.screenshots, undefined);
  assert.equal(alpha.description, undefined);
  const bucketFiles = fs.readdirSync(dataDir).filter((name) => /^\d+\.json\.gz$/.test(name));
  const bucketItems = bucketFiles.flatMap((name) =>
    JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dataDir, name))).toString("utf8"))
  );
  assert.equal(bucketItems.length, 4);
  const alphaBucket = bucketItems.find((row) => row.Slug === "alpha-game-switch");
  assert.deepEqual(alphaBucket.screenshots, [
    "https://assets.nintendo.com/image/upload/q_auto/f_auto/dpr_2.0/store/software/switch/70010000000001/shot-a",
  ]);
  assert.equal(alphaBucket.description, "A short store hook.");
  assert.equal(alphaBucket.onSale, true);
  assert.equal(bucketItems.find((row) => row.Slug === "beta-game-switch").description, "");
  assert.deepEqual(bucketItems.find((row) => row.Slug === "beta-game-switch").screenshots, []);
  // Off-sale games stay out of the deal catalog but priced ones ship in
  // catalog-all.json.gz so website search can find them. Games with no price
  // data anywhere (delisted titles) stay out of both and only live in buckets.
  assert.equal(catalog.some((row) => row.Slug === "gamma-game-switch"), false);
  assert.equal(catalog.some((row) => row.Slug === "delta-game-switch"), false);
  const allCatalog = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "catalog-all.json.gz"))).toString("utf8")
  );
  assert.equal(allCatalog.length, 3);
  const deltaList = allCatalog.find((row) => row.Slug === "delta-game-switch");
  assert.ok(deltaList);
  assert.equal(deltaList.SaleStarted, rowBuilder.NO_SALE_START);
  assert.equal(deltaList.SalePrice, "100");
  assert.equal(deltaList.Price, "100");
  assert.equal(deltaList.onSale, undefined);
  assert.equal(deltaList.screenshots, undefined);
  assert.equal(deltaList.description, undefined);
  assert.equal(allCatalog.some((row) => row.Slug === "gamma-game-switch"), false);
  const gammaBucket = bucketItems.find((row) => row.Slug === "gamma-game-switch");
  assert.ok(gammaBucket);
  assert.equal(gammaBucket.onSale, false);
  assert.equal(gammaBucket.SaleStarted, rowBuilder.NO_SALE_START);
  assert.equal(gammaBucket.SaleEnds, "");
  assert.equal(gammaBucket.SalePrice, "");
  assert.equal(gammaBucket.Price, "");
  assert.equal(gammaBucket.description, "Archived game without a current discount.");
  assert.deepEqual(gammaBucket.screenshots, []);
  // Unpriced cards have no region numeric price at all.
  assert.equal(exportSwitch.hasPriceData(gammaBucket), false);
  assert.equal(exportSwitch.hasPriceData(deltaList), true);
  assert.equal(exportSwitch.hasPriceData({ SalePrice: "0" }), true);
  const status = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "status.json.gz"))).toString("utf8")
  );
  assert.equal(status["alpha-game-switch"].US, "matches_low");
  assert.deepEqual(Object.keys(status), ["alpha-game-switch"]);
  assert.equal(status["gamma-game-switch"], undefined);

  const meta = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "meta.json.gz"))).toString("utf8")
  );
  assert.equal(meta.total, 2);
  assert.equal(meta.switch2Total, 0);
  assert.equal(meta.allTotal, 3);
  assert.equal(meta.switch2AllTotal, 0);
  assert.equal(meta.allChunkCount, 1);
  assert.equal(meta.switch2AllChunkCount, 0);
  assert.equal(meta.chunkSize, exportSwitch.CHUNK_SIZE);
  const popularChunk = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "popular-0.json.gz"))).toString("utf8")
  );
  assert.equal(popularChunk.length, 2);
  assert.equal(popularChunk.find((row) => row.Slug === "alpha-game-switch").LowStatuses.US, "matches_low");
  // All-games popular chunk holds the on-sale and priced off-sale cards.
  const allChunk = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "popular-all-0.json.gz"))).toString("utf8")
  );
  assert.equal(allChunk.length, 3);
  assert.ok(allChunk.find((row) => row.Slug === "delta-game-switch"));
  assert.equal(allChunk.some((row) => row.Slug === "gamma-game-switch"), false);
  assert.equal(fs.existsSync(path.join(dataDir, "popular-all-1.json.gz")), false);
  assert.equal(fs.existsSync(path.join(dataDir, "switch2-popular-0.json.gz")), false);

  const home = JSON.parse(
    zlib.gunzipSync(fs.readFileSync(path.join(dataDir, "home.json.gz"))).toString("utf8")
  );
  assert.equal(home.count, 2);
  // All priced cards (on sale + off sale) match the /switch All games total.
  assert.equal(home.totalAll, 3);
  // Trending includes off-sale priced games (delta) as well as on-sale deals.
  assert.deepEqual(
    home.trending.map((row) => row.Slug).sort(),
    ["alpha-game-switch", "beta-game-switch", "delta-game-switch"]
  );
  // New list keeps scored titles only, newest sale first.
  assert.deepEqual(home.new.map((row) => row.Slug), ["alpha-game-switch"]);
});

test("Switch home summary includes the latest released games for both platforms", () => {
  const cards = [
    { Title: "Older Switch", Slug: "older-switch", platform: "Nintendo Switch", ReleaseDate: "2025-01-01", Popularity: 10 },
    { Title: "Latest Switch", Slug: "latest-switch", platform: "Nintendo Switch", ReleaseDate: "2026-01-01", Popularity: 20 },
    { Title: "Recent Switch DLC", Slug: "recent-switch-dlc", platform: "Nintendo Switch", ReleaseDate: "2026-03-01", ESRBRating: "DLC", Popularity: 40 },
    { Title: "Recent Switch Collection", Slug: "recent-switch-bundle", platform: "Nintendo Switch", ReleaseDate: "2026-04-01", ESRBRating: "ROM Bundle", Popularity: 50 },
    { Title: "Latest Switch 2", Slug: "latest-switch-2", platform: "Nintendo Switch 2", ReleaseDate: "2026-02-01", Popularity: 30 },
    { Title: "Recent Switch 2 DLC", Slug: "recent-switch-2-dlc", platform: "Nintendo Switch 2", ReleaseDate: "2026-03-02", ESRBRating: "Individual", Popularity: 50 },
    { Title: "Recent Switch 2 Bundle", Slug: "recent-switch-2-bundle", platform: "Nintendo Switch 2", ReleaseDate: "2026-04-02", ESRBRating: "Bundle", Popularity: 60 },
    { Title: "Upcoming Switch 2", Slug: "upcoming-switch-2", platform: "Nintendo Switch 2", ReleaseDate: "2999-01-01", Popularity: 100 },
  ];

  const saleCards = cards.map((card, index) => ({
    ...card,
    SaleStarted: "2026-12-01",
    SCORE: 70 + index,
  }));
  const home = exportSwitch.homeSummary(cards, saleCards, 6);

  assert.deepEqual(home.latestSwitch.map((row) => row.Slug), [
    "recent-switch-bundle", "latest-switch", "older-switch",
  ]);
  assert.deepEqual(home.latestSwitch2.map((row) => row.Slug), [
    "recent-switch-2-bundle", "latest-switch-2",
  ]);
  for (const list of [home.trending, home.new, home.latestSwitch, home.latestSwitch2]) {
    assert.equal(list.some((row) => ["INDIVIDUAL", "DLC"].includes(row.ESRBRating)), false);
  }
  assert.ok(home.trending.some((row) => row.ESRBRating === "ROM Bundle"));
  assert.ok(home.new.some((row) => row.ESRBRating === "Bundle"));
});

test("Switch route chunks separate Switch 1 and Switch 2 while home totals include both", () => {
  const switch1 = {
    Slug: "switch-one-game", platform: "Nintendo Switch", Title: "Switch One",
    SaleStarted: "2026-12-01", Popularity: 10,
  };
  const switch2 = {
    Slug: "switch-two-game", platform: "Nintendo Switch 2", Title: "Switch Two",
    SaleStarted: "2026-12-01", Popularity: 20,
  };
  const switch1OffSale = {
    Slug: "switch-one-off-sale", platform: "Nintendo Switch", Title: "Switch One Off Sale",
    SaleStarted: "0000-00-00", Popularity: 5,
  };
  const { files, meta } = exportSwitch.switchListFiles(
    [switch1, switch2], {}, [switch1, switch2, switch1OffSale]
  );

  assert.deepEqual(files.get("popular-0.json.gz").map((row) => row.Slug), ["switch-one-game"]);
  assert.deepEqual(files.get("switch2-popular-0.json.gz").map((row) => row.Slug), ["switch-two-game"]);
  assert.deepEqual(
    files.get("popular-all-0.json.gz").map((row) => row.Slug).sort(),
    ["switch-one-game", "switch-one-off-sale"].sort()
  );
  assert.equal(meta.total, 1);
  assert.equal(meta.switch2Total, 1);
  assert.equal(meta.allTotal, 2);
  assert.equal(meta.switch2AllTotal, 1);
  assert.equal(meta.homeTotalAll, 3);
});

test("Switch home section chunks mirror the homepage lists for each section", () => {
  const switch1Base = {
    Slug: "switch1-base", Title: "Switch1 Base", platform: "Nintendo Switch",
    ESRBRating: "GAME", SaleStarted: "2026-12-01", SCORE: "80",
    ReleaseDate: "2020-01-01", Popularity: 50,
  };
  const switch1Dlc = {
    Slug: "switch1-dlc", Title: "Switch1 DLC", platform: "Nintendo Switch",
    ESRBRating: "DLC", SaleStarted: "2026-12-02", SCORE: "90",
    ReleaseDate: "2020-05-01", Popularity: 99,
  };
  const switch2Bundle = {
    Slug: "switch2-bundle", Title: "Switch2 Bundle", platform: "Nintendo Switch 2",
    ESRBRating: "ROM Bundle", SaleStarted: "2026-12-03", SCORE: "",
    ReleaseDate: "2020-03-01", Popularity: 40,
  };
  const switch2OffSale = {
    Slug: "switch2-base-off", Title: "Switch2 Base Off", platform: "Nintendo Switch 2",
    ESRBRating: "GAME", SaleStarted: "0000-00-00", SCORE: "",
    ReleaseDate: "2020-06-01", Popularity: 10,
  };
  const switch2Upcoming = {
    Slug: "switch2-upcoming", Title: "Switch2 Upcoming", platform: "Nintendo Switch 2",
    ESRBRating: "GAME", SaleStarted: "0000-00-00", SCORE: "",
    ReleaseDate: "2999-01-01", Popularity: 100,
  };
  const onSale = [switch1Base, switch1Dlc, switch2Bundle];
  const all = [...onSale, switch2OffSale, switch2Upcoming];
  const { files, meta } = exportSwitch.switchListFiles(onSale, {}, all);

  // Combined trending spans Switch 1 + Switch 2, keeps off-sale priced games
  // and bundles, and drops DLC markers.
  assert.deepEqual(
    files.get("home-trending-0.json.gz").map((row) => row.Slug),
    ["switch2-upcoming", "switch1-base", "switch2-bundle", "switch2-base-off"]
  );
  assert.deepEqual(
    files.get("home-new-discounts-0.json.gz").map((row) => row.Slug),
    ["switch1-base"]
  );
  assert.deepEqual(
    files.get("home-latest-switch-0.json.gz").map((row) => row.Slug),
    ["switch1-base"]
  );
  assert.deepEqual(
    files.get("home-latest-switch2-0.json.gz").map((row) => row.Slug),
    ["switch2-base-off", "switch2-bundle"]
  );
  assert.equal(meta.homeTrendingTotal, 4);
  assert.equal(meta.homeNewDiscountsTotal, 1);
  assert.equal(meta.homeLatestSwitchTotal, 1);
  assert.equal(meta.homeLatestSwitch2Total, 2);
  for (const name of [
    "home-trending-0.json.gz", "home-new-discounts-0.json.gz",
    "home-latest-switch-0.json.gz", "home-latest-switch2-0.json.gz",
  ]) {
    assert.equal(exportSwitch.CHUNK_FILE_RE.test(name), true);
  }
});
