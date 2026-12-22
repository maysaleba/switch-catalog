"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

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
  assert.equal(second.active_in_base, false);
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

// ---------------- US ----------------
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
