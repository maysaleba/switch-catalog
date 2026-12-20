"use strict";

const fs = require("fs");
const path = require("path");

// Mirrors normalizeSlug in switch-games/merge_enriched.js.
function normalizeSlug(value) {
  if (!value) return null;
  const text = String(value)
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/[^/]+/g, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return text || null;
}

// Mirrors getEntryKey from switch-games sync/price scripts.
function entryKey(row) {
  return String(
    row?.urlKey ||
      row?.nsuid_us ||
      row?.nsuid_eu ||
      row?.nsuid_jp ||
      row?.nsuid_hk ||
      row?.nsuid_as ||
      row?.nsuid_kr ||
      ""
  ).trim();
}

// Stable archive key for games.sqlite. Falls back to an NSUID when a slug is absent.
function gameKey(row) {
  const slug = normalizeSlug(row?.urlKey || row?.slug || "");
  if (slug) return slug;
  for (const field of [
    "nsuid_us",
    "nsuid_eu",
    "nsuid_jp",
    "nsuid_hk",
    "nsuid_as",
    "nsuid_ph",
    "nsuid_kr",
    "nsuid",
  ]) {
    const value = row?.[field];
    if (value != null && String(value).trim() !== "") {
      return `nsuid-${String(value).trim().toLowerCase()}`;
    }
  }
  return null;
}

function loadSlugReplacements(filePath) {
  const map = new Map();
  if (!filePath || !fs.existsSync(filePath)) return map;
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const from = trimmed.slice(0, eq).trim();
    const to = trimmed.slice(eq + 1).trim();
    if (from && to) map.set(from, to);
  }
  return map;
}

function applySlugReplacements(slug, replacements) {
  if (!slug) return slug;
  return replacements?.has(slug) ? replacements.get(slug) : slug;
}

function normalizeNsuid(region, raw) {
  if (raw == null) return null;
  let value = String(raw).trim();
  if (!value) return null;
  if (region === "jp" && value.startsWith("D")) value = value.slice(1);
  return value;
}

module.exports = {
  normalizeSlug,
  entryKey,
  gameKey,
  loadSlugReplacements,
  applySlugReplacements,
  normalizeNsuid,
};
