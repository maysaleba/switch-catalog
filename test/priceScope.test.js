"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const getPrices = require("../getPrices");
const priceScope = require("../priceScope");

function tempFolder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-scope-"));
}

test("normalizeNsuid strips the JP D prefix", () => {
  assert.equal(priceScope.normalizeNsuid("D70010000000029"), "70010000000029");
  assert.equal(priceScope.normalizeNsuid("70010000000029"), "70010000000029");
  assert.equal(priceScope.normalizeNsuid(" BH_01_HAC_G_A7HLAV2 "), "BH_01_HAC_G_A7HLAV2");
  assert.equal(priceScope.normalizeNsuid(null), "");
});

test("setsFromMembership normalizes and sorts; skips EU", () => {
  const sets = priceScope.setsFromMembership(
    { us: new Set(["2", "1"]), jp: new Set(["D4"]), eu: new Set(["9"]) },
    ["us", "jp", "eu", "hk"]
  );
  assert.deepEqual(sets, { us: ["1", "2"], jp: ["4"], hk: [] });
});

test("fetchEuSaleNsuids paginates the discounted Solr docs", async () => {
  const pages = [];
  const getPage = async (params) => {
    pages.push(params);
    const data =
      params.start === 0
        ? {
            response: {
              numFound: 3,
              docs: [
                { type: "GAME", nsuid_txt: ["70090000000001", "70010000000002"] },
                { type: "DLC", nsuid_txt: ["70090000000003"] },
              ],
            },
          }
        : {
            response: {
              numFound: 3,
              docs: [{ type: "GAME", nsuid_txt: ["70010000000004"] }],
            },
          };
    return { data };
  };
  const ids = await priceScope.fetchEuSaleNsuids({ getPage, pageSize: 2, delayMs: 0 });
  assert.deepEqual(ids, ["70010000000002", "70010000000004", "70090000000003"]);
  assert.equal(pages.length, 2);
  assert.equal(pages[0].fq, priceScope.EU_SALE_FQ);
  assert.ok(pages[0].fl.includes("nsuid_txt"));
});

test("diffAdded returns only newly added NSUIDs per region", () => {
  const before = { us: ["1", "2"], eu: ["50"] };
  const after = { us: ["2", "3"], eu: ["50", "51"] };
  const result = priceScope.diffAdded(before, after, ["us", "eu"]);
  assert.deepEqual(result.added, { us: ["3"], eu: ["51"] });
  assert.deepEqual(result.nsuids, ["3", "51"]);
});

test("readMembership returns latest on-sale membership from catalog.sqlite", (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  assert.deepEqual(priceScope.readMembership(folder), {});

  const db = catalogDb.openCatalog(folder);
  try {
    catalogDb.saveRegionSnapshot(
      db,
      "us",
      [
        { nsuid_us: "100", title: "A", active_in_base: true },
        { nsuid_us: "200", title: "B", active_in_base: true },
      ],
      { started: "2026-01-01T00:00:00.000Z", currentNsuids: new Set(["100"]) }
    );
  } finally {
    close(db);
  }
  const membership = priceScope.readMembership(folder);
  assert.deepEqual([...membership.us], ["100"]);
});

test("lookupAddedTitles resolves titles and handles D-prefixed JP rows", (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const db = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(
    db,
    "jp",
    [
      { nsuid_jp: "D70010000000029", title: "JP Game", active_in_base: true },
      { nsuid_jp: "D70010000000035", title: "Other Game", active_in_base: true },
    ],
    { started: "2026-01-01T00:00:00.000Z", currentNsuids: new Set(["D70010000000029"]) }
  );
  close(db);

  const titles = priceScope.lookupAddedTitles(
    folder,
    { jp: ["70010000000029", "999"] },
    ["jp"]
  );
  assert.equal(titles.jp.get("70010000000029"), "JP Game");
  assert.equal(titles.jp.has("999"), false);
});

test("snapshot and diff against a catalog folder", async (t) => {
  const root = tempFolder();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const beforeFile = path.join(root, "before.json");
  const scopeFile = path.join(root, "scope.json");

  const db = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(
    db,
    "us",
    [
      { nsuid_us: "1", title: "Old", active_in_base: true },
      { nsuid_us: "2", title: "New", active_in_base: true },
    ],
    { started: "2026-01-01T00:00:00.000Z", currentNsuids: new Set(["1"]) }
  );
  close(db);

  await priceScope.snapshot({ folder, regions: ["us"], output: beforeFile });

  const db2 = catalogDb.openCatalog(folder);
  catalogDb.saveRegionSnapshot(
    db2,
    "us",
    [
      { nsuid_us: "1", title: "Old", active_in_base: true },
      { nsuid_us: "2", title: "New", active_in_base: true },
    ],
    { started: "2026-01-02T00:00:00.000Z", currentNsuids: new Set(["1", "2"]) }
  );
  close(db2);

  const result = await priceScope.diff({ folder, regions: ["us"], beforeFile, output: scopeFile });
  assert.deepEqual(result.added, { us: ["2"] });
  assert.deepEqual(result.nsuids, ["2"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(scopeFile, "utf8")).nsuids, ["2"]);
  const titles = priceScope.lookupAddedTitles(folder, result.added, ["us"]);
  assert.equal(titles.us.get("2"), "New");
  assert.equal(titles.us.has("1"), false);
});

test("price scope matches entries by any NSUID and fetches all applicable regions", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  const entries = [
    {
      urlKey: "added-switch",
      active_in_base: true,
      nsuid_us: "1",
      nsuid_eu: "2",
      nsuid_jp: "D4",
      nsuid_hk: "6",
      supportLanguage_jp: "en",
      supportLanguage_hk: "en",
      prices: {},
    },
    {
      urlKey: "other-switch",
      active_in_base: true,
      nsuid_us: "9",
      nsuid_eu: "8",
      prices: {},
    },
  ];
  const scoped = getPrices.buildCountryBatches(entries, {
    groupArg: "all",
    now,
    scope: { nsuids: ["1"] },
  });
  assert.deepEqual(scoped.countryToIds.US, ["1"]);
  assert.deepEqual(scoped.countryToIds.MX, ["1"]);
  assert.deepEqual(scoped.countryToIds.AU, ["2"]);
  assert.deepEqual(scoped.countryToIds.JP, ["D4"]);
  assert.deepEqual(scoped.countryToIds.HK, ["6"]);
  assert.equal(scoped.skippedOutOfScope, 1);

  const jpMatch = getPrices.buildCountryBatches(entries, {
    groupArg: "asia",
    now,
    scope: { nsuids: ["4"] },
  });
  assert.deepEqual(jpMatch.countryToIds.JP, ["D4"]);
  assert.equal(jpMatch.countryToIds.PH, undefined);
});

test("getPrices run with a scoped delta only fetches scoped titles", async (t) => {
  const root = tempFolder();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, "state");
  const entriesPath = path.join(root, "merged.json");
  fs.writeFileSync(
    entriesPath,
    JSON.stringify([
      {
        title: "In Scope",
        urlKey: "in-scope-switch",
        active_in_base: true,
        nsuid_us: "70010000000001",
        prices: {},
      },
      {
        title: "Out Scope",
        urlKey: "out-scope-switch",
        active_in_base: true,
        nsuid_us: "70010000000002",
        prices: {},
      },
    ])
  );
  const calls = [];
  const result = await getPrices.run({
    folder,
    groupArg: "all",
    entriesPath,
    now: Date.parse("2026-12-25T00:00:00Z"),
    observedAt: "2026-12-25T00:00:00.000Z",
    scope: { nsuids: ["70010000000001"] },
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
  assert.ok(calls.length > 0);
  for (const call of calls) assert.deepEqual(call.ids, ["70010000000001"]);
  assert.equal(result.cacheEntries, 1);

  // Empty delta scope: no requests, cache still rewritten.
  const emptyCalls = [];
  await getPrices.run({
    folder,
    groupArg: "all",
    entriesPath,
    now: Date.parse("2026-12-25T00:00:00Z"),
    observedAt: "2026-12-25T01:00:00.000Z",
    scope: { nsuids: [] },
    fetchCountry: async (country, ids) => {
      emptyCalls.push({ country, ids });
      return { country, prices: [] };
    },
  });
  assert.deepEqual(emptyCalls, []);
});

test("EU baseline: remember stores the set and snapshot reads it without a live query", async (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));

  const saved = await priceScope.remember({
    folder,
    regions: ["eu"],
    fetchEu: async () => ["70010000000002", "70010000000001"],
  });
  assert.deepEqual(saved, { eu: ["70010000000002", "70010000000001"] });

  const beforeFile = path.join(folder, "before.json");
  const payload = await priceScope.snapshot({ folder, regions: ["eu"], output: beforeFile });
  assert.deepEqual(payload.sets.eu, ["70010000000001", "70010000000002"]);
  assert.ok(fs.existsSync(beforeFile));

  // Diff with a live after-set that adds one NSUID, then verify the stored set updates.
  const scopeFile = path.join(folder, "scope.json");
  const result = await priceScope.diff({
    folder,
    regions: ["eu"],
    beforeFile,
    output: scopeFile,
    fetchEu: async () => ["70010000000001", "70010000000002", "70010000000003"],
  });
  assert.deepEqual(result.added, { eu: ["70010000000003"] });
  assert.deepEqual(result.nsuids, ["70010000000003"]);

  const db = catalogDb.openCatalog(folder);
  try {
    const stored = catalogDb.getOnSaleSet(db, "eu");
    assert.deepEqual(stored.nsuids, ["70010000000001", "70010000000002", "70010000000003"]);
  } finally {
    close(db);
  }
});

test("EU snapshot fails cleanly when no baseline was remembered", async (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  await assert.rejects(
    () => priceScope.snapshot({ folder, regions: ["eu"] }),
    /No stored EU on-sale set/
  );
});

test("remember is a no-op for membership regions", async (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const result = await priceScope.remember({
    folder,
    regions: ["us", "jp"],
    fetchEu: async () => {
      throw new Error("should not query EU");
    },
  });
  assert.deepEqual(result, {});
});

test("parseRegions splits and lowercases the region list", () => {
  assert.deepEqual(priceScope.parseRegions("US, eu ,jp"), ["us", "eu", "jp"]);
  assert.equal(priceScope.parseRegions(""), null);
  assert.equal(priceScope.parseRegions(true), null);
});
