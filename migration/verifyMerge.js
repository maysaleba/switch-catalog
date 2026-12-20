"use strict";

/**
 * Compare the merge output produced from SQLite with the legacy
 * switch-games merged_enriched.json (order, keys, and values).
 */

const fs = require("fs");
const path = require("path");
const { isDeepStrictEqual } = require("util");

function parseArgs(argv) {
  const args = {
    legacy: path.resolve(__dirname, "../../switch-games/output/merged_enriched.json"),
    fresh: path.resolve(__dirname, "../output/merged_enriched.json"),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--legacy") args.legacy = path.resolve(argv[++i]);
    else if (arg.startsWith("--legacy=")) args.legacy = path.resolve(arg.slice(9));
    else if (arg === "--fresh") args.fresh = path.resolve(argv[++i]);
    else if (arg.startsWith("--fresh=")) args.fresh = path.resolve(arg.slice(8));
  }
  return args;
}

function verify({ legacy, fresh }) {
  const legacyRows = JSON.parse(fs.readFileSync(legacy, "utf8"));
  const freshRows = JSON.parse(fs.readFileSync(fresh, "utf8"));
  const report = [];
  let failures = 0;

  if (legacyRows.length !== freshRows.length) {
    failures++;
    report.push(`FAIL count: legacy=${legacyRows.length} fresh=${freshRows.length}`);
  } else {
    report.push(`ok count: ${freshRows.length}`);
  }

  let orderMismatches = 0;
  let valueMismatches = 0;
  let keySetMismatches = 0;
  let firstDiff = null;
  const length = Math.max(legacyRows.length, freshRows.length);

  for (let i = 0; i < length; i++) {
    const a = legacyRows[i];
    const b = freshRows[i];
    if (!a || !b) {
      orderMismatches++;
      continue;
    }
    const keyOf = (row) => row.urlKey || row.nsuid_us || row.nsuid_eu || row.nsuid_jp || null;
    if (keyOf(a) !== keyOf(b)) {
      orderMismatches++;
      if (!firstDiff) firstDiff = { index: i, order: [keyOf(a), keyOf(b)] };
      continue;
    }
    if (!isDeepStrictEqual(a, b)) {
      valueMismatches++;
      if (Object.keys(a).sort().join(",") !== Object.keys(b).sort().join(",")) {
        keySetMismatches++;
      }
      if (!firstDiff) {
        const diff = [];
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const key of keys) {
          if (!isDeepStrictEqual(a[key], b[key])) diff.push({ key, legacy: a[key], fresh: b[key] });
        }
        firstDiff = { index: i, key: keyOf(a), diff: diff.slice(0, 12) };
      }
    }
  }

  if (orderMismatches) failures++;
  if (valueMismatches) failures++;
  report.push(
    `${orderMismatches ? "FAIL" : "ok"} order mismatches: ${orderMismatches}`
  );
  report.push(
    `${valueMismatches ? "FAIL" : "ok"} value mismatches: ${valueMismatches} (key-set: ${keySetMismatches})`
  );

  return { failures, report, firstDiff };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const { failures, report, firstDiff } = verify(args);
  for (const line of report) console.log(line);
  if (firstDiff) console.log(JSON.stringify(firstDiff, null, 2));
  console.log(failures ? `FAILED: ${failures} check(s)` : "Merge output matches legacy exactly.");
  process.exit(failures ? 1 : 0);
}

module.exports = { verify };
