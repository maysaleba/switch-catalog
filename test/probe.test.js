"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const probe = require("../probeTotals");

function tempFolder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-probe-"));
}

test("EU probe signal is the discounted numFound", () => {
  assert.equal(probe.parseEuTotal({ response: { numFound: 7371, docs: [] } }), 7371);
  assert.equal(probe.parseEuTotal({ response: { numFound: 0 } }), 0);
  assert.equal(probe.parseEuTotal({}), null);
  assert.ok(probe.EU_SALE_FQ.includes("price_has_discount_b:true"));
  assert.ok(!probe.EU_SALE_FQ.includes("price_has_discount_b:*"));
});

test("US probe signal is Algolia nbHits", () => {
  assert.equal(probe.parseUsTotal({ nbHits: 9985, nbPages: 100 }), 9985);
  assert.equal(probe.parseUsTotal({ nbPages: 0 }), null);
  assert.ok(probe.US_FILTERS.includes('topLevelFilters:"Deals"'));
});

test("JP probe signal is pagingInfo.totalCount", () => {
  assert.equal(probe.parseJpTotal({ pagingInfo: { totalCount: 6407, maxPage: 40 } }), 6407);
  assert.equal(probe.parseJpTotal({ pagingInfo: {} }), null);
  assert.equal(probe.parseJpTotal(null), null);
});

test("PH probe signal is the sale_flg facet, not result.total", () => {
  const arrayFacet = {
    result: {
      total: 9187,
      facet_fields: { sale_flg: ["1", 1555] },
    },
  };
  assert.equal(probe.parsePhSaleTotal(arrayFacet), 1555);
  const objectFacet = {
    result: { total: 9187, facet_fields: { sale_flg: { "1": 1556 } } },
  };
  assert.equal(probe.parsePhSaleTotal(objectFacet), 1556);
  assert.equal(probe.parsePhSaleTotal({ result: { total: 9187, facet_fields: {} } }), null);
  assert.equal(
    probe.parsePhSaleTotal({ result: { total: 9187, facet_fields: { sale_flg: ["0", 10] } } }),
    null
  );
});

test("diffTotals reports changes, new baselines, skips, and failures separately", () => {
  const previous = {
    eu: { count: 7300 },
    us: { count: 9985 },
    as: { count: 1550 },
  };
  const results = [
    { region: "eu", count: 7371, source: "eu" },
    { region: "us", count: 9985, source: "us" },
    { region: "as", count: null, error: "boom" },
    { region: "jp", count: 6407, source: "jp" },
    { region: "hk", count: null, reason: "no count" },
  ];
  const diff = probe.diffTotals(previous, results);
  assert.deepEqual(diff.changed, [
    { region: "eu", from: 7300, to: 7371, delta: 71 },
    { region: "jp", from: null, to: 6407, delta: null },
  ]);
  assert.deepEqual(diff.unchanged, [{ region: "us", count: 9985 }]);
  assert.deepEqual(diff.failed, [{ region: "as", error: "boom" }]);
  assert.deepEqual(diff.skipped, [{ region: "hk", reason: "no count" }]);
});

test("probe totals round-trip through catalog.sqlite and ignore unavailable rows", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  t.after(() => {
    close(db);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  assert.deepEqual(catalogDb.getProbeTotals(db), {});

  const saved = catalogDb.saveProbeTotals(
    db,
    [
      { region: "eu", count: 7371, source: "eu:test" },
      { region: "us", count: 9985, source: "us:test" },
      { region: "as", count: null, error: "boom" },
      { region: "hk", count: null, reason: "no count" },
    ],
    "2026-12-25T00:00:00.000Z"
  );
  assert.equal(saved, 2);
  assert.deepEqual(catalogDb.getProbeTotals(db), {
    eu: { count: 7371, source: "eu:test", checkedAt: "2026-12-25T00:00:00.000Z" },
    us: { count: 9985, source: "us:test", checkedAt: "2026-12-25T00:00:00.000Z" },
  });

  catalogDb.saveProbeTotals(
    db,
    [{ region: "eu", count: 7400, source: "eu:test" }],
    "2026-12-26T00:00:00.000Z"
  );
  assert.equal(catalogDb.getProbeTotals(db).eu.count, 7400);
  assert.equal(catalogDb.getProbeTotals(db).us.count, 9985);
});

test("probe history records only real count transitions and reads newest first", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  t.after(() => {
    close(db);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  // First baseline has no previous value -> not a transition.
  let saved = catalogDb.appendProbeHistory(
    db,
    [{ region: "us", count: 9985, previous: null, source: "us:test" }],
    "2026-01-01T00:00:00.000Z"
  );
  assert.equal(saved, 0);

  // Same count -> not a transition.
  saved = catalogDb.appendProbeHistory(
    db,
    [{ region: "us", count: 9985, previous: 9985, source: "us:test" }],
    "2026-01-01T01:00:00.000Z"
  );
  assert.equal(saved, 0);

  saved = catalogDb.appendProbeHistory(
    db,
    [
      { region: "us", count: 10010, previous: 9985, source: "us:test" },
      { region: "eu", count: 7371, previous: 7300, source: "eu:test" },
    ],
    "2026-01-01T02:00:00.000Z"
  );
  assert.equal(saved, 2);

  catalogDb.appendProbeHistory(
    db,
    [{ region: "us", count: 9950, previous: 10010, source: "us:test" }],
    "2026-01-01T03:00:00.000Z"
  );

  const all = catalogDb.getProbeHistory(db);
  assert.equal(all.length, 3);
  assert.deepEqual(all.map((r) => r.region), ["us", "us", "eu"]);
  assert.deepEqual(all[0], {
    region: "us",
    count: 9950,
    previous: 10010,
    delta: -60,
    source: "us:test",
    checkedAt: "2026-01-01T03:00:00.000Z",
  });

  const usOnly = catalogDb.getProbeHistory(db, { region: "us", limit: 1 });
  assert.equal(usOnly.length, 1);
  assert.equal(usOnly[0].count, 9950);
});

test("changedHistoryEntries maps changed diffs and drops new baselines", () => {
  const results = [
    { region: "us", count: 10010, source: "us:algolia#nbHits" },
    { region: "jp", count: 6407, source: "jp:pagingInfo.totalCount" },
  ];
  const diff = probe.diffTotals(
    { us: { count: 9985 } },
    results
  );
  const entries = probe.changedHistoryEntries(results, diff);
  assert.deepEqual(entries, [
    {
      region: "us",
      count: 10010,
      previous: 9985,
      source: "us:algolia#nbHits",
    },
  ]);
});

test("catalog probes use full-catalog filters and totals", () => {
  assert.ok(probe.EU_CATALOG_FQ.includes("nsuid_txt:*"));
  assert.ok(!probe.EU_CATALOG_FQ.includes("price_has_discount_b"));
  assert.ok(!probe.US_ALL_FILTERS.includes("topLevelFilters"));
  assert.ok(!probe.JP_LISTING_PAGE_ALL.includes("isSale"));
  assert.ok(probe.JP_LISTING_PAGE.includes("isSale=true"));
  assert.equal(probe.parsePhCatalogTotal({ result: { total: 9188 } }), 9188);
  assert.equal(probe.parsePhCatalogTotal({ result: {} }), null);
});

test("catalog totals round-trip through catalog.sqlite separately from sale totals", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  t.after(() => {
    close(db);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  catalogDb.saveProbeTotals(
    db,
    [{ region: "eu", count: 7371, source: "eu:sale" }],
    "2026-12-25T00:00:00.000Z"
  );
  const saved = catalogDb.saveCatalogTotals(
    db,
    [
      { region: "eu", count: 31866, source: "eu:fq_all" },
      { region: "us", count: 35683, source: "us:algolia_all" },
      { region: "hk", count: null, reason: "no count" },
    ],
    "2026-12-25T00:00:00.000Z"
  );
  assert.equal(saved, 2);
  // Sale baseline must remain untouched by catalog writes.
  assert.equal(catalogDb.getProbeTotals(db).eu.count, 7371);
  assert.equal(catalogDb.getProbeTotals(db).us, undefined);
  assert.equal(catalogDb.getCatalogTotals(db).eu.count, 31866);
  assert.equal(catalogDb.getCatalogTotals(db).us.count, 35683);

  catalogDb.appendCatalogHistory(
    db,
    [{ region: "eu", count: 31870, previous: 31866, source: "eu:fq_all" }],
    "2026-12-26T00:00:00.000Z"
  );
  const history = catalogDb.getCatalogHistory(db);
  assert.equal(history.length, 1);
  assert.equal(history[0].delta, 4);
  // Sale history stays empty.
  assert.deepEqual(catalogDb.getProbeHistory(db), []);
});

test("parseOnly splits the --only list on commas and whitespace", () => {
  assert.deepEqual(probe.parseOnly("EU, us ,as"), ["eu", "us", "as"]);
  // The workflow used to pass its space-separated region list verbatim.
  assert.deepEqual(probe.parseOnly("eu us as jp"), ["eu", "us", "as", "jp"]);
  assert.deepEqual(probe.parseOnly("eu,us as"), ["eu", "us", "as"]);
  assert.equal(probe.parseOnly(""), null);
  assert.equal(probe.parseOnly(true), null);
});

test("JP probe reads pagingInfo.totalCount straight out of the listing HTML", () => {
  // Shape of the state the store embeds in /list/software (note the empty
  // `pageURL` object before totalCount, which breaks a naive {...} match).
  const html =
    '<script>{"state":{"data":{"apiProductSearch":{},"pagingInfo":{"pageSize":18,' +
    '"pageURL":{},"currentPage":0,"totalCount":16442,"maxPage":913,"rangeBegin":0,' +
    '"rangeEnd":4,"isEmpty":false},"productSearch":{"pageNumber":0,"count":16442}}}}</script>';
  assert.equal(probe.parseJpListingTotal(html), 16442);
  assert.equal(probe.parseJpListingTotal("<html><body>no state</body></html>"), null);
  assert.equal(probe.parseJpListingTotal(""), null);
  assert.equal(
    probe.parseJpListingTotal('{"pagingInfo":{"pageSize":18,"currentPage":0,"totalCount":0}}'),
    0
  );
});

test("probeRegion reports HK as unavailable and unknown regions as skipped", async () => {
  const hk = await probe.probeRegion("hk");
  assert.equal(hk.count, null);
  assert.match(hk.reason, /HK/);
  const unknown = await probe.probeRegion("xx");
  assert.equal(unknown.count, null);
});
