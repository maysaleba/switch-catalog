"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const ph = require("../fetchPh");
const eu = require("../fetchEu");
const us = require("../fetchUs");
const jp = require("../fetchJp");
const hk = require("../fetchHk");

// ---------------- PH ----------------
test("PH sale_flg identifies current sale listings", () => {
  assert.equal(ph.isOnSale({ sale_flg: "1" }), true);
  assert.equal(ph.isOnSale({ sale_flg: 1 }), true);
  assert.equal(ph.isOnSale({ sale_flg: "0" }), false);
  assert.equal(ph.isOnSale({}), false);
});

test("PH catalog mapping stores sale flag, identifiers, and platform", () => {
  const item = ph.mapItem({
    nsuid: "70010000000001",
    title: "Example Game",
    lang: ["en"],
    sale_flg: "1",
    icode: "AAAAA",
    iurl: "abc",
  });
  assert.equal(item.ph_on_sale, true);
  assert.equal(item.sale_flg, "1");
  assert.equal(item.active_in_base, true);
  assert.equal(item.nsuid_as, "70010000000001");
  assert.equal(item.productCode_as, "HACPAAAAA");
  assert.equal(item.urlKey, "example-game-switch");
  assert.equal(item.imageSquare, "https://img-eshop.cdn.nintendo.net/i/abc.jpg");
});

test("PH catalog mapping retains non-sale items inactive and detects Switch 2", () => {
  const item = ph.mapItem({
    nsuid: "70010000000002",
    title: "Another Game",
    lang: ["en"],
    sale_flg: "0",
    hard: ["BEE"],
    icode: "BBBBB",
  });
  assert.ok(item);
  assert.equal(item.ph_on_sale, false);
  assert.equal(item.active_in_base, false);
  assert.equal(item.platform, "Nintendo Switch 2");
  assert.equal(item.productCode_as, "BEEPBBBBB");
  assert.equal(item.urlKey, "another-game-switch-2");
});

test("PH catalog filters non-English language metadata unless requested", () => {
  const base = { nsuid: "70010000000003", title: "日本語", lang: ["ja"], sale_flg: "1" };
  assert.equal(ph.mapItem(base), null);
  assert.ok(ph.mapItem(base, { includeAllLanguages: true }));
});

test("PH merge keeps prior fields, tracks membership, and drops cached PH prices", () => {
  const prior = [
    {
      nsuid_as: "1",
      title: "Old Title",
      imageSquare: "kept",
      prices: { PH: { regular: "10" } },
      ph_price_checked_at: "2025-01-01",
      first_seen_at: "2025-01-01T00:00:00.000Z",
      last_seen_at: "2025-01-01T00:00:00.000Z",
    },
  ];
  const fetched = new Map([
    ["1", { nsuid_as: "1", title: "New Title", ph_on_sale: true, active_in_base: true }],
    ["2", { nsuid_as: "2", title: "Fresh Inactive", ph_on_sale: false, active_in_base: false }],
  ]);
  const now = "2026-01-01T00:00:00.000Z";
  const { master, currentNsuids } = ph.mergePhRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids].sort(), ["1", "2"]);
  const first = master.find((row) => row.nsuid_as === "1");
  assert.equal(first.title, "New Title");
  assert.equal(first.imageSquare, "kept");
  assert.equal(first.active_in_base, true);
  assert.equal(first.last_seen_at, now);
  assert.equal(first.first_seen_at, "2025-01-01T00:00:00.000Z");
  assert.equal(first.prices, undefined);
  assert.equal(first.ph_price_checked_at, undefined);
  const second = master.find((row) => row.nsuid_as === "2");
  assert.equal(second.active_in_base, true);
});

// ---------------- EU ----------------
test("EU key prefers 7001 NSUIDs for games", () => {
  assert.equal(
    eu.euKey({ type: "GAME", nsuid_txt: ["70090000000001", "70010000000002"] }),
    "70010000000002"
  );
  assert.equal(eu.euKey({ type: "DLC", nsuid_txt: ["70090000000001"] }), "70090000000001");
});

test("EU mapping builds slug, platform key, and fields", () => {
  const row = eu.mapDoc({
    title: "Game™: Café",
    nsuid_txt: ["70010000000001"],
    type: "GAME",
    system_names_txt: ["Nintendo Switch 2"],
    pretty_game_categories_txt: ["Action"],
    dates_released_dts: ["2025-01-01T00:00:00Z"],
    image_url_sq_s: "https://img/sq.jpg",
    image_url: "img-key",
    publisher: "Pub",
    players_to: "2",
    product_code_txt: ["HACPAAAAA"],
    product_catalog_description_s: "  A\n  short  hook  ",
  });
  assert.equal(row.nsuid_eu, "70010000000001");
  assert.equal(row.platform, "Nintendo Switch 2");
  assert.equal(row.urlKey, "game-cafe-switch-2");
  assert.equal(row.productCode_eu, "HACPAAAAA");
  assert.deepEqual(row.genres, ["Action"]);
  assert.equal(row.description, "A short hook");
});

test("EU description falls back to excerpt and never returns null", () => {
  assert.equal(eu.euDescription({ excerpt: "  Only excerpt " }), "Only excerpt");
  assert.equal(eu.euDescription({ product_catalog_description_s: "Full", excerpt: "Short" }), "Full");
  assert.equal(eu.euDescription({}), "");
  assert.equal(eu.euDescription(null), "");
});

test("EU merge is non-destructive and tracks fresh membership", () => {
  const prior = [
    {
      nsuid_eu: "1",
      title: "Prior Title",
      publisher: "Prior Pub",
      productCode_eu: "HACPAAAAA",
      description: "Prior description",
      first_seen_at: "2025-01-01T00:00:00.000Z",
      last_seen_at: "2025-01-01T00:00:00.000Z",
      last_checked_at: "2025-01-01T00:00:00.000Z",
    },
  ];
  const fetched = [
    { nsuid_eu: "1", title: "", publisher: "Fresh Pub", urlKey: "fresh-switch", productCode_eu: "", description: "Fresh description" },
    { nsuid_eu: "2", title: "New", urlKey: "new-switch", platform: "Nintendo Switch", description: "New description" },
  ];
  const now = "2026-01-01T00:00:00.000Z";
  const { master, currentNsuids } = eu.mergeEuRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids].sort(), ["1", "2"]);
  const first = master.find((row) => row.nsuid_eu === "1");
  assert.equal(first.title, "Prior Title");
  assert.equal(first.publisher, "Fresh Pub");
  assert.equal(first.productCode_eu, "HACPAAAAA");
  assert.equal(first.description, "Fresh description");
  assert.equal(master.find((row) => row.nsuid_eu === "2").description, "New description");
  assert.equal(first.first_seen_at, "2025-01-01T00:00:00.000Z");
  assert.equal(first.last_seen_at, now);
  assert.equal(first.last_checked_at, now);
});

test("EU merge keeps unfetched rows active on a partial newest-pages run", () => {
  const prior = [
    { nsuid_eu: "1", title: "Known", active_in_base: true, last_seen_at: "2025-01-01T00:00:00.000Z" },
    { nsuid_eu: "2", title: "Inactive", active_in_base: false },
  ];
  const fetched = [{ nsuid_eu: "3", title: "New", urlKey: "new-switch" }];
  const now = "2026-01-01T00:00:00.000Z";

  // A full catalog scan is authoritative: rows it no longer sees go inactive.
  const full = eu.mergeEuRows(prior, fetched, now);
  assert.equal(full.master.find((row) => row.nsuid_eu === "1").active_in_base, false);

  // A newest-pages scan only re-sees the top of the listing.
  const partial = eu.mergeEuRows(prior, fetched, now, { partial: true });
  assert.equal(partial.master.find((row) => row.nsuid_eu === "1").active_in_base, true);
  assert.equal(partial.master.find((row) => row.nsuid_eu === "2").active_in_base, false);
  assert.equal(partial.master.find((row) => row.nsuid_eu === "3").active_in_base, true);
});

test("EU newest-titles query sorts by release date across the full catalog", () => {
  const params = eu.euQueryParams({ newest: true });
  assert.equal(params.sort, eu.EU_SORT_NEWEST);
  assert.match(params.sort, /dates_released_dts desc$/);
  assert.equal(params.fq, eu.EU_CATALOG_FQ);
  assert.ok(!params.fq.includes("price_has_discount_b"));
  const sale = eu.euQueryParams({});
  assert.equal(sale.fq, eu.EU_SALE_FQ);
  assert.equal(sale.sort, "sorting_title asc");
});

// ---------------- US ----------------
test("US newest-titles mode reads the release-date replica index", () => {
  assert.equal(us.US_RELEASE_INDEX, "store_game_en_us_release_des");
  // The replica is unfiltered by deals, so the delta mode keeps the catalog filter.
  assert.ok(!us.US_ALL_FILTERS.includes("topLevelFilters"));
  assert.equal(us.US_NEW_MAX_PAGES * 200, 1000);
});

test("US sale sweep splits any prefix that exceeds Algolia's 1,000-hit cap", () => {
  // Fits in one response: keep the prefix and move on.
  assert.deepEqual(us.nextUsSalePrefixes("W", 800, { chars: ["A", "B"] }), []);
  // Truncated: query the one-character extensions instead of accepting 1,000 hits.
  assert.deepEqual(us.nextUsSalePrefixes("W", 2786, { chars: ["A", "B"] }), ["WA", "WB"]);
  // Deep enough: stop splitting so the sweep always terminates.
  assert.deepEqual(us.nextUsSalePrefixes("WHA", 1500, { maxDepth: 3, chars: ["A"] }), []);
  assert.equal(us.US_SALE_HITS_PER_PAGE, 1000);
  assert.ok(us.US_SALE_FILTERS.includes('topLevelFilters:"Deals"'));
});

test("US product code normalization rejects prose and accepts HAC/BEE codes", () => {
  assert.equal(us.normalizeProductCode("hacpbnba"), null);
  assert.equal(us.normalizeProductCode("HACPB9NBA"), "HACPB9NBA");
  assert.equal(us.normalizeProductCode("HACK-G-U-LAST-RECODE-SWITCH"), null);
  assert.equal(us.normalizeProductCode("BEEPAAHPA"), "BEEPAAHPA");
});

test("US product code extraction reads explicit SKU fields only", () => {
  const metaHtml = '<html><head><meta itemprop="sku" content="HACPB9NBA"></head></html>';
  assert.equal(us.extractProductCodeFromHtml(metaHtml), "HACPB9NBA");
  const scriptHtml =
    '<script type="application/json">{"product":{"productCode":"HACPAAAAA"}}</script>';
  assert.equal(us.extractProductCodeFromHtml(scriptHtml), "HACPAAAAA");
  const proseHtml = "<p>Buy HACPB9NBA today</p>";
  assert.equal(us.extractProductCodeFromHtml(proseHtml), null);
});

test("US merge preserves prior code, sentinel empty string, and tracks membership", () => {
  const prior = [
    { nsuid_us: "1", title: "One", productCode_us: "HACPB9NBA" },
    { nsuid_us: "2", title: "Two", productCode_us: "" },
  ];
  const fetched = [
    { nsuid_us: "1", title: "One Fresh" },
    { nsuid_us: "2", title: "Two Fresh" },
    { nsuid_us: "3", title: "Three", url: "/three", urlKey: "three-switch" },
  ];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = us.mergeUsRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids].sort(), ["1", "2", "3"]);
  assert.equal(working.find((row) => row.nsuid_us === "1").productCode_us, "HACPB9NBA");
  assert.equal(working.find((row) => row.nsuid_us === "2").productCode_us, "");
  assert.equal(working.find((row) => row.nsuid_us === "3").productCode_us, undefined);
  assert.equal(working.find((row) => row.nsuid_us === "3").active_in_base, true);
});

test("US merge keeps prior active_in_base sticky like the legacy append-only base", () => {
  const prior = [
    { nsuid_us: "1", title: "Still Active", active_in_base: true },
    { nsuid_us: "2", title: "Inactive Prior", active_in_base: false },
  ];
  const fetched = [{ nsuid_us: "3", title: "Fresh" }];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = us.mergeUsRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids], ["3"]);
  assert.equal(working.find((row) => row.nsuid_us === "1").active_in_base, true);
  assert.equal(working.find((row) => row.nsuid_us === "2").active_in_base, false);
  assert.equal(working.find((row) => row.nsuid_us === "3").active_in_base, true);
});

test("US gallery screenshots keep image public IDs and drop videos", () => {
  const shots = us.galleryScreenshots({
    productGallery: [
      { publicId: "store/software/switch/1/a", resourceType: "image" },
      { publicId: "/store/software/switch/1/video", resourceType: "video" },
      { publicId: "store/software/switch/1/a", resourceType: "image" },
      { publicId: "/store/software/switch/1/b", resourceType: "image" },
    ],
  });
  assert.deepEqual(shots, ["store/software/switch/1/a", "store/software/switch/1/b"]);
  assert.deepEqual(us.galleryScreenshots({}), []);
});

test("US merge refreshes screenshots and keeps the prior gallery when empty", () => {
  const prior = [
    { nsuid_us: "1", title: "One", screenshots: ["old/a"] },
    { nsuid_us: "2", title: "Two", screenshots: ["old/b"] },
  ];
  const fetched = [
    { nsuid_us: "1", title: "One Fresh", screenshots: ["new/a"] },
    { nsuid_us: "2", title: "Two Fresh", screenshots: [] },
    { nsuid_us: "3", title: "Three", screenshots: [] },
  ];
  const now = "2026-01-01T00:00:00.000Z";
  const { working } = us.mergeUsRows(prior, fetched, now);
  assert.deepEqual(working.find((row) => row.nsuid_us === "1").screenshots, ["new/a"]);
  assert.deepEqual(working.find((row) => row.nsuid_us === "2").screenshots, ["old/b"]);
  assert.equal(working.find((row) => row.nsuid_us === "3").screenshots, undefined);
});

test("US generic url keys are filtered", () => {
  assert.equal(us.isGenericUrlKey("switch", ""), true);
  assert.equal(us.isGenericUrlKey("abc", "https://www.nintendo.com/us/store/products/switch/"), true);
  assert.equal(us.isGenericUrlKey("zelda-echoes-switch", "/us/store/products/zelda-echoes-switch/"), false);
});

// ---------------- JP ----------------
test("JP product mapping and pagination metadata", () => {
  const row = jp.mapApiProduct({
    variationMasterId: "D70010000000001",
    name: "JP Game",
    productClassCode: "BEE",
    displayTags: [{ displayName: "Action" }],
    imageUrl: { squareHeroBanner: "https://store-jp.nintendo.com/img/a.jpg" },
    manufacturerName: "Pub",
    releaseDate: "2025-01-01",
    softType: "TITLE",
  });
  assert.equal(row.nsuid_jp, "D70010000000001");
  assert.equal(row.platform, "Nintendo Switch 2");
  assert.deepEqual(row.genres, ["Action"]);
  assert.equal(row.imageKey, "img/a.jpg");

  const meta = jp.extractPageMeta(
    { productSearch: { pageNumber: 0 }, pagingInfo: { currentPage: 1, maxPage: 145, totalCount: 100 } },
    1
  );
  assert.equal(meta.lastPageNum, 146);
  assert.equal(meta.totalCount, 100);
});

test("JP HTML extraction finds group code, English support, and platform label", () => {
  const html = `<html><body><script type="application/json">${JSON.stringify({
    product: {
      c_groupCode: "HAC_P_AB123",
      c_labelPlatform: "BEE",
      c_original_specification: { supportLanguages: ["ja", "en_US"] },
    },
  })}</script></body></html>`;
  const extracted = jp.extractJPFromHtml(html);
  assert.equal(extracted.productCode, "HACPAB123");
  assert.equal(extracted.english, true);
  assert.equal(extracted.platform, "Nintendo Switch 2");
});

test("JP merge keeps prior metadata and records fresh membership", () => {
  const prior = [
    {
      nsuid_jp: "D1",
      title: "Old",
      productCode_jp: "HACPAAAAA",
      platform: "Nintendo Switch",
      supportLanguage: "en",
    },
  ];
  const fetched = [{ nsuid_jp: "D1", title: "New", platform: "Nintendo Switch", productCode_jp: null }];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = jp.mergeJpRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids], ["D1"]);
  assert.equal(working[0].title, "New");
  assert.equal(working[0].productCode_jp, "HACPAAAAA");
  assert.equal(working[0].supportLanguage, "en");
  assert.equal(working[0].active_in_base, true);
  assert.equal(working[0].last_seen_at, now);
});

test("JP metadata candidates cover active rows missing a product code regardless of sale state", () => {
  const rows = [
    { nsuid_jp: "D1", active_in_base: true, productCode_jp: "HACPAAAAA", jp_on_sale: false },
    { nsuid_jp: "D2", active_in_base: true, jp_on_sale: false },
    { nsuid_jp: "D3", active_in_base: true, productCode_jp: "", jp_on_sale: true },
    { nsuid_jp: "D4", active_in_base: false },
    { nsuid_jp: "70010000000005", active_in_base: true },
  ];
  const ids = jp.jpMetadataCandidates(rows).map((r) => r.nsuid_jp || r.nsuid);
  assert.deepEqual(ids.sort(), ["D2", "D3"]);
});

test("JP merge keeps prior active_in_base sticky like the legacy append-only base", () => {
  const prior = [
    { nsuid_jp: "D1", title: "Still Active", active_in_base: true },
    { nsuid_jp: "D2", title: "Inactive Prior", active_in_base: false },
  ];
  const fetched = [{ nsuid_jp: "D3", title: "Fresh" }];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = jp.mergeJpRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids], ["D3"]);
  assert.equal(working.find((row) => row.nsuid_jp === "D1").active_in_base, true);
  assert.equal(working.find((row) => row.nsuid_jp === "D2").active_in_base, false);
  assert.equal(working.find((row) => row.nsuid_jp === "D3").active_in_base, true);
});

// ---------------- HK ----------------
test("HK NSUID extraction and schema mapping", () => {
  assert.equal(hk.extractNsuid("//ec.nintendo.com/HK/zh/titles/70010000012345"), "70010000012345");
  assert.equal(hk.extractNsuid("https://store.nintendo.com.hk/70010000054321"), "70010000054321");
  const row = hk.mapItemToSchema({ title: "HK Game!", nsuid: "70010000012345", url: "https://x" });
  assert.equal(row.urlKey, "hk-game-switch");
  assert.equal(row.platform, "");
});

test("HK enrichment extractors read SKU, platform, and language", () => {
  const html = `
    <meta itemprop="sku" content="HACPA1234">
    <div class="product-attribute label_platform_attr">
      <div class="product-attribute-val">Nintendo Switch 2</div>
    </div>
    <div class="product-attribute label_supported_languages_attr">
      <div class="product-attribute-val">Japanese, English, Traditional Chinese</div>
    </div>`;
  assert.equal(hk.extractProductCodeFromHtml(html), "HACPA1234");
  assert.equal(hk.extractPlatformFromHtml(html), "Nintendo Switch 2");
  const lang = hk.extractSupportedLanguagesText(html);
  assert.equal(hk.textHasEnglishLanguageHK(lang), true);
});

test("HK merge preserves sentinels and enriched fields", () => {
  const prior = [
    {
      nsuid_hk: "1",
      title: "One",
      productCode_hk: "",
      supportLanguage: "",
      platform: "Nintendo Switch",
    },
    { nsuid_hk: "2", title: "Two", productCode_hk: "HACPA1234", platform: "Nintendo Switch" },
  ];
  const fetched = [
    hk.mapItemToSchema({ title: "One Fresh", nsuid: "1", url: "https://one" }),
    hk.mapItemToSchema({ title: "Two Fresh", nsuid: "2", url: "https://two" }),
  ];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = hk.mergeHkRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids].sort(), ["1", "2"]);
  const one = working.find((row) => row.nsuid_hk === "1");
  assert.equal(one.title, "One Fresh");
  assert.equal(one.productCode_hk, "");
  assert.equal(one.supportLanguage, "");
  assert.equal(one.active_in_base, true);
  const two = working.find((row) => row.nsuid_hk === "2");
  assert.equal(two.productCode_hk, "HACPA1234");
});

test("HK merge keeps prior active_in_base sticky like the legacy append-only base", () => {
  const prior = [
    { nsuid_hk: "1", title: "Still Active", active_in_base: true },
    { nsuid_hk: "2", title: "Inactive Prior", active_in_base: false },
  ];
  const fetched = [hk.mapItemToSchema({ title: "Fresh", nsuid: "3", url: "https://three" })];
  const now = "2026-01-01T00:00:00.000Z";
  const { working, currentNsuids } = hk.mergeHkRows(prior, fetched, now);
  assert.deepEqual([...currentNsuids], ["3"]);
  assert.equal(working.find((row) => row.nsuid_hk === "1").active_in_base, true);
  assert.equal(working.find((row) => row.nsuid_hk === "2").active_in_base, false);
  assert.equal(working.find((row) => row.nsuid_hk === "3").active_in_base, true);
});

// ---------------- Backfill modes and explicit on-sale flags ----------------
test("EU mapping carries explicit discount flag", () => {
  const onSale = eu.mapDoc({ nsuid_txt: ["70010000000001"], title: "A", price_has_discount_b: true });
  const regular = eu.mapDoc({ nsuid_txt: ["70010000000002"], title: "B", price_has_discount_b: false });
  assert.equal(onSale.eu_on_sale, true);
  assert.equal(regular.eu_on_sale, false);
});

test("US hit mapping carries explicit discount flag", () => {
  assert.equal(us.usHitOnSale({ price: { discounted: true } }), true);
  assert.equal(us.usHitOnSale({ price: { discounted: false } }), false);
  assert.equal(us.usHitOnSale({ deals: ["On sale"] }), true);
  assert.equal(us.usHitOnSale({ topLevelFilters: ["Deals"] }), true);
  assert.equal(us.usHitOnSale({}), false);
  const row = us.mapUsHit({ nsuid: "1", title: "X", price: { discounted: false } });
  assert.equal(row.us_on_sale, false);
});

test("US hit mapping falls back to gameGenreLabels and normalizes aliases", () => {
  const row = us.mapUsHit({
    nsuid: "70010000002617",
    title: "White Box Quiz",
    price: { discounted: false },
    gameGenreLabels: ["Action", "Role playing", "Action", "", "Shooting"],
  });
  assert.deepEqual(row.genres, ["Action", "Role-playing", "Shooter"]);
  // Legacy genres win when the index still returns them.
  const legacy = us.mapUsHit({
    nsuid: "70010000002618",
    title: "Legacy",
    genres: ["Adventure", "Puzzle"],
    gameGenreLabels: ["Action"],
  });
  assert.deepEqual(legacy.genres, ["Adventure", "Puzzle"]);
});

test("US genre backfill derives Algolia object IDs from NSUIDs", () => {
  assert.equal(us.algoliaObjectIdFromNsuid("70010000002617"), "7100002617");
  assert.equal(us.algoliaObjectIdFromNsuid("70010000118643"), "7100118643");
  assert.equal(us.algoliaObjectIdFromNsuid("70050000070161"), "7500070161");
  assert.equal(us.algoliaObjectIdFromNsuid("1234"), null);
});

test("US genre backfill fills empty genres from Algolia gameGenreLabels", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-genres-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const started = "2026-01-01T00:00:00.000Z";
  const db = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      {
        nsuid_us: "70010000002617",
        title: "Empty Game",
        platform: "Nintendo Switch",
        genres: [],
        active_in_base: true,
      },
      {
        nsuid_us: "70050000045520",
        title: "DLC Row",
        platform: "Nintendo Switch",
        genres: [],
        active_in_base: true,
      },
      {
        nsuid_us: "70010000000025",
        title: "Has Genres",
        platform: "Nintendo Switch",
        genres: ["Adventure"],
        active_in_base: true,
      },
    ],
    {
      started,
      currentNsuids: new Set(["70010000002617", "70050000045520", "70010000000025"]),
    }
  );
  close(db);

  const requested = [];
  const findObjects = async (ids) => {
    requested.push(...ids);
    return [
      { objectID: "7100002617", nsuid: "70010000002617", gameGenreLabels: ["Puzzle"] },
      { objectID: "7500045520", nsuid: "70050000045520", gameGenreLabels: [] },
    ];
  };
  const summary = await us.backfillGenres({ folder, findObjects, log: () => {} });
  assert.deepEqual(requested, ["7100002617", "7500045520"]);
  assert.equal(summary.missing, 2);
  assert.equal(summary.filled, 1);

  const readDb = catalogDb.openCatalog(folder);
  try {
    assert.deepEqual(catalogDb.getListing(readDb, "us", "70010000002617").genres, ["Puzzle"]);
    assert.deepEqual(catalogDb.getListing(readDb, "us", "70050000045520").genres, []);
    assert.deepEqual(catalogDb.getListing(readDb, "us", "70010000000025").genres, ["Adventure"]);
  } finally {
    close(readDb);
  }
});

test("PH all-catalog mapping activates non-sale rows while keeping sale flag", () => {
  const item = ph.mapItem(
    { nsuid: "70010000000003", title: "Regular Game", lang: ["en"], sale_flg: "0" },
    { all: true }
  );
  assert.equal(item.active_in_base, true);
  assert.equal(item.ph_on_sale, false);
});

test("JP newest-titles query uses the new-arrival sort without the isSale filter", () => {
  const newest = new URL(jp.buildApiUrl(1, { all: true, srule: "new-arrival" }));
  assert.equal(newest.searchParams.get("c_srule"), "new-arrival");
  assert.equal(newest.searchParams.get("c_prefn1"), null);
  const sale = new URL(jp.buildApiUrl(1, {}));
  assert.equal(sale.searchParams.get("c_srule"), "most-popular");
  assert.equal(sale.searchParams.get("c_prefn1"), "isSale");
});

test("JP all-catalog mapping leaves on-sale unknown; merge marks new rows not on sale and preserves prior status", () => {
  const sale = jp.mapApiProduct({ variationMasterId: "D1", name: "Sale" });
  const all = jp.mapApiProduct({ variationMasterId: "D2", name: "Regular" }, { all: true });
  assert.equal(sale.jp_on_sale, true);
  assert.equal(all.jp_on_sale, null);

  const prior = [
    { nsuid_jp: "D1", title: "Was On Sale", jp_on_sale: true, active_in_base: true },
  ];
  const fetched = [
    { nsuid_jp: "D1", title: "Was On Sale", jp_on_sale: null },
    { nsuid_jp: "D2", title: "New Regular", jp_on_sale: null },
  ];
  const { working } = jp.mergeJpRows(prior, fetched, "2026-01-01T00:00:00.000Z");
  assert.equal(working.find((r) => r.nsuid_jp === "D1").jp_on_sale, true);
  assert.equal(working.find((r) => r.nsuid_jp === "D2").jp_on_sale, false);
  // Explicit not-on-sale new row must not be treated as discounted.
  assert.equal(catalogDb.resolveOnSale(working.find((r) => r.nsuid_jp === "D2"), true), false);
});

test("catalog on-sale resolution prefers explicit discount flags over active_in_base", () => {
  assert.equal(catalogDb.resolveOnSale({ eu_on_sale: false }, true), false);
  assert.equal(catalogDb.resolveOnSale({ us_on_sale: false }, true), false);
  assert.equal(catalogDb.resolveOnSale({ eu_on_sale: true }, false), true);
  assert.equal(catalogDb.resolveOnSale({ ph_on_sale: false }, true), false);
  assert.equal(catalogDb.resolveOnSale({ jp_on_sale: false }, true), false);
  // Legacy rows without an explicit flag still fall back to active_in_base.
  assert.equal(catalogDb.resolveOnSale({}, true), true);
  assert.equal(catalogDb.resolveOnSale({}, false), false);
});

test("getPrices --only-missing skips countries with an existing regular price", () => {
  const getPrices = require("../getPrices");
  const entries = [
    {
      nsuid_us: "70010000000001",
      active_in_base: true,
      prices: { US: { regular: "59.99", sale: null, sale_end: null } },
    },
    {
      nsuid_us: "70010000000002",
      active_in_base: true,
      prices: { US: { regular: null, sale: null, sale_end: null } },
    },
  ];
  const result = getPrices.buildCountryBatches(entries, {
    groupArg: "us",
    onlyMissing: true,
  });
  assert.equal(result.skippedExisting, 1);
  assert.deepEqual(result.countryToIds.US, ["70010000000002"]);
  // Explicit scope overrides the skip so a sale delta can still refresh.
  const scoped = getPrices.buildCountryBatches(entries, {
    groupArg: "us",
    onlyMissing: true,
    scope: { nsuids: ["70010000000001"] },
  });
  assert.equal(scoped.skippedExisting, 0);
  assert.deepEqual(scoped.countryToIds.US, ["70010000000001"]);
});

test("getPrices is cache-first by default and refreshes on-sale or with --refresh-all", () => {
  const getPrices = require("../getPrices");
  const entries = [
    {
      nsuid_us: "70010000000001",
      active_in_base: true,
      prices: { US: { regular: "59.99", sale: null, sale_end: null } },
    },
    {
      nsuid_us: "70010000000002",
      active_in_base: true,
      prices: { US: { regular: null, sale: null, sale_end: null } },
    },
    { nsuid_us: "70010000000003", active_in_base: true, prices: {} },
  ];
  // Default: cached rows (including null-regular ones) are skipped; the
  // uncached title is still fetched.
  const cached = getPrices.buildCountryBatches(entries, { groupArg: "us" });
  assert.equal(cached.skippedExisting, 2);
  assert.deepEqual(cached.countryToIds.US, ["70010000000003"]);

  // A title the latest scraper marked on sale is refreshed even when cached.
  const onSale = getPrices.buildCountryBatches(entries, {
    groupArg: "us",
    membership: { us: new Set(["70010000000001"]) },
  });
  assert.deepEqual(onSale.countryToIds.US.sort(), ["70010000000001", "70010000000003"]);

  // --refresh-all ignores the cache and fetches everything.
  const refreshAll = getPrices.buildCountryBatches(entries, {
    groupArg: "us",
    refreshAll: true,
  });
  assert.equal(refreshAll.skippedExisting, 0);
  assert.equal(refreshAll.countryToIds.US.length, 3);

  // A cached row with neither a regular nor a sale price already answered
  // "no price here", so it is skipped even when the title is on sale.
  const emptyRow = [
    {
      nsuid_us: "70010000000004",
      active_in_base: true,
      prices: { US: { regular: null, sale: null, sale_end: null } },
    },
  ];
  const emptyOnSale = getPrices.buildCountryBatches(emptyRow, {
    groupArg: "us",
    membership: { us: new Set(["70010000000004"]) },
  });
  assert.equal(emptyOnSale.skippedExisting, 1);
  assert.equal(emptyOnSale.countryToIds.US, undefined);
  // --refresh-all still re-checks it.
  const emptyRefresh = getPrices.buildCountryBatches(emptyRow, {
    groupArg: "us",
    refreshAll: true,
  });
  assert.deepEqual(emptyRefresh.countryToIds.US, ["70010000000004"]);
});
