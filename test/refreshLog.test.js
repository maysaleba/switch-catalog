"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { close } = require("../db");
const catalogDb = require("../catalogDb");
const refreshLog = require("../refreshLog");

function tempFolder() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "switch-catalog-refresh-"));
}

test("refresh log stores trigger metadata and reads newest first", (t) => {
  const folder = tempFolder();
  const db = catalogDb.openCatalog(folder);
  t.after(() => {
    close(db);
    fs.rmSync(folder, { recursive: true, force: true });
  });

  catalogDb.appendRefreshLog(db, {
    started: "2026-01-01T00:00:00.000Z",
    trigger: "scheduled",
    regionGroup: "us",
    changed: "",
    scrapers: "fetchUs.js",
    priceGroups: "us",
  });
  catalogDb.appendRefreshLog(db, {
    started: "2026-01-01T01:00:00.000Z",
    trigger: "probe",
    regionGroup: "all",
    changed: "eu",
    scrapers: "fetchEu.js",
    priceGroups: "eu",
  });

  const all = catalogDb.getRefreshLog(db);
  assert.equal(all.length, 2);
  assert.deepEqual(all.map((row) => row.trigger), ["probe", "scheduled"]);
  assert.equal(all[0].changed, "eu");
  assert.equal(all[0].regionGroup, "all");
  assert.equal(all[1].scrapers, "fetchUs.js");
  assert.equal(all[1].priceGroups, "us");

  const probeOnly = catalogDb.getRefreshLog(db, { trigger: "probe", limit: 5 });
  assert.equal(probeOnly.length, 1);
  assert.equal(probeOnly[0].trigger, "probe");
});

test("addRefresh derives scrapers and price groups from the region group", (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));

  const id = refreshLog.addRefresh({
    folder,
    trigger: "Scheduled",
    group: "asia",
    started: "2026-01-02T00:00:00.000Z",
  });
  assert.ok(id > 0);

  const rows = refreshLog.listRefreshes({ folder });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trigger, "scheduled");
  assert.equal(rows[0].regionGroup, "asia");
  assert.equal(rows[0].scrapers, "fetchPh.js,fetchJp.js,fetchHk.js");
  assert.equal(rows[0].priceGroups, "asia");
  assert.equal(rows[0].changed, "");
});

test("addRefresh keeps explicit probe scrapers and price groups", (t) => {
  const folder = tempFolder();
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));

  refreshLog.addRefresh({
    folder,
    trigger: "probe",
    group: "all",
    changed: ["jp", "as"],
    scrapers: ["fetchPh.js", "fetchJp.js"],
    priceGroups: ["asia"],
    started: "2026-01-03T00:00:00.000Z",
  });

  const rows = refreshLog.listRefreshes({ folder, trigger: "probe" });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trigger, "probe");
  assert.equal(rows[0].changed, "jp,as");
  assert.equal(rows[0].scrapers, "fetchPh.js,fetchJp.js");
  assert.equal(rows[0].priceGroups, "asia");
});

test("listRefreshes returns empty when no state folder exists", () => {
  const folder = path.join(os.tmpdir(), `switch-catalog-missing-${Date.now()}`);
  assert.deepEqual(refreshLog.listRefreshes({ folder }), []);
});

test("helpers normalize triggers and split lists", () => {
  assert.equal(refreshLog.normalizeTrigger("Probe"), "probe");
  assert.equal(refreshLog.normalizeTrigger("nonsense"), "scheduled");
  assert.equal(refreshLog.normalizeTrigger(undefined), "scheduled");
  assert.deepEqual(refreshLog.splitList("us, eu ,"), ["us", "eu"]);
  assert.deepEqual(refreshLog.splitList("fetchUs.js fetchEu.js"), ["fetchUs.js", "fetchEu.js"]);
  assert.deepEqual(refreshLog.splitList(""), []);
  assert.deepEqual(refreshLog.splitList(true), []);
});
