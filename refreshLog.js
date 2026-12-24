#!/usr/bin/env node
"use strict";
/**
 * Append-only log of executed catalog refreshes, recording which trigger
 * (hourly probe vs scheduled cron) ran which scrapers and price groups.
 *
 * Stored in `catalog.sqlite` (`refresh_log`) so the history travels with the
 * encrypted state snapshot.
 *
 * Usage:
 *   node refreshLog.js add --trigger probe --group all --changed us \
 *     --scrapers fetchUs.js --groups us
 *   node refreshLog.js list [--limit 50] [--trigger probe|scheduled] [--json]
 */

const fs = require("fs");
const path = require("path");
const { ROOT, FILES, close } = require("./db");
const catalogDb = require("./catalogDb");
const { parseArgs } = require("./scrapeUtils");

const GROUP_SCRAPERS = {
  all: ["fetchEu.js", "fetchUs.js", "fetchPh.js", "fetchJp.js", "fetchHk.js"],
  us: ["fetchUs.js"],
  eu: ["fetchEu.js"],
  asia: ["fetchPh.js", "fetchJp.js", "fetchHk.js"],
};

const TRIGGERS = ["probe", "scheduled", "manual"];

function splitList(value) {
  if (!value || value === true) return [];
  return String(value)
    .split(/[,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function normalizeTrigger(value) {
  const trigger = String(value || "scheduled").trim().toLowerCase();
  return TRIGGERS.includes(trigger) ? trigger : "scheduled";
}

/** Record one executed refresh. Defaults scrapers/groups from `group` when omitted. */
function addRefresh({
  folder = ROOT,
  trigger = "scheduled",
  group = "all",
  changed = [],
  scrapers = [],
  priceGroups = [],
  started = new Date().toISOString(),
} = {}) {
  const regionGroup = String(group || "all").trim() || "all";
  const scraperList = scrapers.length ? scrapers : GROUP_SCRAPERS[regionGroup] || [];
  const groupList = priceGroups.length ? priceGroups : [regionGroup];
  const db = catalogDb.openCatalog(folder);
  try {
    return catalogDb.appendRefreshLog(db, {
      started,
      trigger: normalizeTrigger(trigger),
      regionGroup,
      changed: changed.join(","),
      scrapers: scraperList.join(","),
      priceGroups: groupList.join(","),
    });
  } finally {
    close(db);
  }
}

/** Newest-first refresh log from the state folder (empty when no state yet). */
function listRefreshes({ folder = ROOT, limit = 50, trigger = null } = {}) {
  if (!fs.existsSync(path.join(folder, FILES.catalog))) return [];
  const normalized = trigger ? normalizeTrigger(trigger) : null;
  const db = catalogDb.openCatalog(folder);
  try {
    return catalogDb.getRefreshLog(db, { limit, trigger: normalized });
  } finally {
    close(db);
  }
}

function formatRefresh(row) {
  return (
    `${row.started}  ${row.trigger.padEnd(9)}  group=${row.regionGroup}  ` +
    `scrapers=${row.scrapers || "-"}  changed=${row.changed || "-"}  ` +
    `groups=${row.priceGroups || "-"}`
  );
}

function printRefreshes(rows) {
  if (!rows.length) {
    console.log("No refreshes recorded yet.");
    return;
  }
  for (const row of rows) console.log(formatRefresh(row));
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const folder = args.folder ? path.resolve(args.folder) : ROOT;
  const action = args._?.[0] || (args.list ? "list" : args.add ? "add" : null);
  const json = Boolean(args.json);

  if (action === "add") {
    const id = addRefresh({
      folder,
      trigger: args.trigger,
      group: args.group,
      changed: splitList(args.changed),
      scrapers: splitList(args.scrapers),
      priceGroups: splitList(args.groups),
    });
    if (json) console.log(JSON.stringify({ id }));
    else console.log(`refresh logged: id=${id}`);
    return;
  }

  if (action === "list" || action === "show") {
    const rows = listRefreshes({
      folder,
      limit: args.limit ? Number(args.limit) : 50,
      trigger: args.trigger && args.trigger !== true ? String(args.trigger) : null,
    });
    if (json) console.log(JSON.stringify(rows));
    else printRefreshes(rows);
    return;
  }

  console.error(
    "Usage: node refreshLog.js add --trigger probe|scheduled [--group all] [--changed us] " +
      "[--scrapers fetchUs.js] [--groups us]\n" +
      "       node refreshLog.js list [--limit 50] [--trigger probe] [--json]"
  );
  process.exit(1);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`refreshLog failed: ${error?.stack || error}`);
    process.exit(1);
  }
}

module.exports = {
  GROUP_SCRAPERS,
  TRIGGERS,
  splitList,
  normalizeTrigger,
  addRefresh,
  listRefreshes,
  formatRefresh,
  main,
};
