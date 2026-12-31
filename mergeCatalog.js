#!/usr/bin/env node
/**
 * Merge regional catalogs from catalog.sqlite into a single game list.
 * Verbatim port of switch-games/merge_enriched.js matching rules, reading
 * SQLite instead of JSON and archiving metadata into games.sqlite.
 */

const fs = require("fs");
const path = require("path");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const gamesDb = require("./gamesDb");
const { normalizeSlug } = require("./slug");
const { parseArgs } = require("./scrapeUtils");

const REGIONS = ["jp", "hk", "eu", "as"]; // `as` is populated by the PH scraper
const REGION_CODES_ALL = ["us", "jp", "hk", "eu", "as"];
const ENABLE_TITLE_FALLBACK = true;
const STRICT_URLKEY_FILE = path.resolve(__dirname, "strict_urlkeys.txt");

// Exclude unwanted FireRed and LeafGreen language variants from merging
const EXCLUDED_MERGE_SLUGS = new Set([
  // Delisted in PH: the price API answers sales_status "not_found" with
  // regular_price 0, which otherwise shows the game as free.
  "riders-republic-switch-2",
  "spanish-pokemon-firered-version-switch",
  "french-pokemon-firered-version-switch",
  "pokemon-versione-rosso-fuoco-switch",
  "pokemon-version-rouge-feu-switch",
  "pokemon-edicion-rojo-fuego-switch",
  "pokemon-feuerrote-edition-switch",
  "spanish-pokemon-leafgreen-version-switch",
  "french-pokemon-leafgreen-version-switch",
  "pokemon-versione-verde-foglia-switch",
  "pokemon-version-vert-feuille-switch",
  "pokemon-edicion-verde-hoja-switch",
  "pokemon-blattgrune-edition-switch",
]);

// Explicit cross-region matches for products that don't share automatic match keys.
// Keys are US NSUIDs; values are NSUIDs from the source region.
const MANUAL_MATCHES = {
  jp: {
    "70070000021423": {
      nsuid: "D70070000021437",
      supportLanguage: "en",
    },
  },
  eu: {
    // Nintendo EU's Solr entry for the Switch 2 Edition carries the Upgrade
    // Pack's title, so it builds the pack's slug and never auto-matches the
    // US Switch 2 Edition row (nor the pack row's own EU NSUID). Pin the
    // edition's real EU NSUID to the US base row.
    "70010000098624": {
      nsuid: "70010000098625",
    },
    // FireRed English US and FireRed English EU/AS records are the same title.
    // EU stores the canonical English listing under a different US NSUID family,
    // with no shared product-code/urlKey match.
    "70010000118613": {
      nsuid: "70010000118614",
    },
    "70010000118618": {
      nsuid: "70010000118619",
    },
  },
  hk: {
    "70010000118613": {
      nsuid: "70010000118616",
    },
    "70010000118618": {
      nsuid: "70010000118621",
    },
  },
  as: {
    "70010000118613": {
      nsuid: "70010000118617",
    },
    "70010000118618": {
      nsuid: "70010000118622",
    },
  },
};

// ====== utils ======
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}
function uc(s) {
  return (s ?? "").toString().trim().toUpperCase();
}
function isNonEmpty(s) {
  return s != null && (typeof s !== "string" || s.trim().length > 0);
}
function normalizeGenreList(genres) {
  if (!Array.isArray(genres)) return [];
  return genres
    .filter((item) => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}
function normalizeNsuid(region, nsuidRaw) {
  if (!nsuidRaw) return null;
  let s = String(nsuidRaw).trim();
  if (region === "jp" && s.startsWith("D")) s = s.slice(1);
  return s;
}
function first4DigitsFromNsuid(nsuidRaw, region) {
  const nsuid = normalizeNsuid(region, nsuidRaw);
  if (!nsuid) return null;
  const digits = nsuid.replace(/\D+/g, "");
  return digits.length >= 4 ? digits.slice(0, 4) : null;
}
function pcFirst8(pc) {
  const s = uc(pc);
  return s.length >= 8 ? s.slice(0, 8) : null;
}
function pcPos4to8(pc) {
  const s = uc(pc);
  return s.length >= 8 ? s.slice(3, 8) : null;
}
function getUrlKeyRaw(item) {
  return item?.urlKey ?? item?.slug ?? item?.url_key ?? null;
}
function getUrlKey(item) {
  const raw = getUrlKeyRaw(item);
  if (raw) return normalizeSlug(raw);
  const url = item?.url;
  if (url) {
    const match = String(url).match(/\/([^/?#]+?)(?:\.html)?(?:\?|#|$)/i);
    if (match && match[1]) return normalizeSlug(match[1]);
  }
  return null;
}
function urlKeyLooseFromItem(item) {
  const key = getUrlKey(item);
  return key ? key.replace(/-/g, "") : null;
}
function normalizeTitle(s) {
  if (!s) return null;
  return String(s)
    .toLowerCase()
    .normalize("NFKD")
    .replace(/&/g, " and ")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
function detectEdition(title) {
  const text = String(title || "").toLowerCase();
  const editionMatchers = [
    ["ultimate", [/\bultimate(?:\s+edition)?\b/, /終極版/, /终极版/, /アルティメット/]],
    ["deluxe", [/\bdeluxe(?:\s+edition)?\b/, /豪華版/, /豪华版/, /デラックス/]],
    ["definitive", [/\bdefinitive(?:\s+edition)?\b/, /決定版/, /決定的な版/]],
    ["complete", [/\bcomplete(?:\s+edition)?\b/, /完整版/, /完全版/]],
    ["collector", [/\bcollector(?:'s)?(?:\s+edition)?\b/, /收藏版/, /コレクターズ/]],
    ["gold", [/\bgold(?:\s+edition)?\b/, /黃金版/, /黄金版/]],
    ["premium", [/\bpremium(?:\s+edition)?\b/, /高級版/]],
    ["standard", [/\bstandard(?:\s+edition)?\b/, /標準版/, /标准版/]],
  ];
  const matches = editionMatchers
    .filter(([, patterns]) => patterns.some((pattern) => pattern.test(text)))
    .map(([edition]) => edition);
  return matches.length === 1 ? matches[0] : null;
}
function findUniqueEditionMatch(candidates, baseItem) {
  const baseEdition = detectEdition(baseItem?.title);
  if (!baseEdition) return null;
  const candidateEditions = candidates.map((item) => ({
    item,
    edition: detectEdition(item?.title),
  }));
  if (candidateEditions.some((candidate) => !candidate.edition)) return null;
  const matches = candidateEditions.filter((candidate) => candidate.edition === baseEdition);
  return matches.length === 1 ? matches[0].item : null;
}
function normalizeProductCodeForRegion(pc, region) {
  if (!pc) return null;
  const s = uc(pc);
  if (region === "as" && s.length >= 5) return s.slice(0, 3) + s.slice(4);
  return s;
}
function normalizePlatform(s) {
  if (!s) return null;
  return String(s).trim().toLowerCase();
}
function getPlatform(item) {
  return normalizePlatform(item?.platform);
}
function normalizeProductCodeForAsFallback(pc, region) {
  if (!pc) return null;
  let s = uc(pc);
  if (region === "as" && s.endsWith("A")) s = s.slice(0, -1);
  return s.length >= 5 ? s.slice(0, 3) + s.slice(4) : s;
}
function findAsFallbackMatch(candidates, baseItem, region) {
  const baseF4 = first4DigitsFromNsuid(baseItem.nsuid_as ?? baseItem.nsuid, "as");
  if (!baseF4) return null;
  const baseCode = normalizeProductCodeForAsFallback(baseItem.productCode_as, "as");
  const baseTitle = normalizeTitle(baseItem.title);
  const basePlatform = getPlatform(baseItem);
  for (const candidate of candidates) {
    const candidateNsuid = candidate[`nsuid_${region}`] ?? candidate.nsuid;
    if (first4DigitsFromNsuid(candidateNsuid, region) !== baseF4) continue;
    const candidatePlatform = getPlatform(candidate);
    if (basePlatform && candidatePlatform && basePlatform !== candidatePlatform) continue;
    const candidateCode = normalizeProductCodeForAsFallback(
      candidate[`productCode_${region}`] ?? candidate.productCode,
      region
    );
    if (baseCode && candidateCode && baseCode === candidateCode) {
      return { item: candidate, rule: "as-fallback-product-code" };
    }
    if (baseTitle && baseTitle === normalizeTitle(candidate.title)) {
      return { item: candidate, rule: "as-fallback-title" };
    }
  }
  return null;
}
function supportLangField(region) {
  return `supportLanguage_${region}`;
}
function pickSupportLanguage(item) {
  if (Array.isArray(item?.supportLanguages)) {
    const norm = new Set(item.supportLanguages.map((x) => String(x).trim()));
    if (norm.has("en") || norm.has("en_US")) return "en";
  }
  if (isNonEmpty(item?.supportLanguage)) return String(item.supportLanguage).trim();
  if (Array.isArray(item?.c_original_specification?.supportLanguages)) {
    const norm = new Set(
      item.c_original_specification.supportLanguages.map((x) => String(x).trim())
    );
    if (norm.has("en") || norm.has("en_US")) return "en";
  }
  return null;
}
function sortKeysPretty(item) {
  const philippinesAliases = {
    nsuid_ph: "nsuid_as",
    productCode_ph: "productCode_as",
    supportLanguage_ph: "supportLanguage_as",
    imageSquare_ph: "imageSquare_as",
  };
  for (const [phKey, asKey] of Object.entries(philippinesAliases)) {
    if (!Object.prototype.hasOwnProperty.call(item, phKey) && isNonEmpty(item[asKey])) {
      item[phKey] = item[asKey];
    }
  }

  const preferred = [
    "title", "url", "urlKey", "platform", "genres", "description", "releaseDate", "publisher", "dlcType",
    "playerCount",
    "imageSquare", "imageSquare_us", "imageSquare_eu", "imageSquare_jp", "imageSquare_hk",
    "imageSquare_as", "imageSquare_ph", "imageSquare_kr", "imageKey", "screenshots",
    "nsuid_us", "nsuid_eu", "nsuid_jp", "nsuid_hk", "nsuid_as", "nsuid_ph", "nsuid_kr",
    "productCode_us", "productCode_eu", "productCode_jp", "productCode_hk",
    "productCode_as", "productCode_ph", "productCode_kr",
    "supportLanguage_us", "supportLanguage_eu", "supportLanguage_jp", "supportLanguage_hk",
    "supportLanguage_as", "supportLanguage_ph", "supportLanguage_kr",
    "active_in_base",
  ];
  const out = {};
  for (const key of preferred) {
    if (Object.prototype.hasOwnProperty.call(item, key)) out[key] = item[key];
  }
  for (const key of Object.keys(item)) {
    if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = item[key];
  }
  return out;
}

// ====== indexing per region ======
function buildRegionIndexes(arr, region) {
  const k1 = new Map();
  const k2 = new Map();
  const k3 = new Map();
  const k4 = new Map();
  const kt = new Map();

  for (const item of arr) {
    const nsuid = item[`nsuid_${region}`] ?? item.nsuid ?? null;
    const f4 = first4DigitsFromNsuid(nsuid, region);
    const pcRaw = item[`productCode_${region}`] ?? item.productCode ?? null;
    const pcNorm = normalizeProductCodeForRegion(pcRaw, region);
    const urlKeyL = urlKeyLooseFromItem(item);
    const titleN = ENABLE_TITLE_FALLBACK ? normalizeTitle(item?.title) : null;
    const plat = getPlatform(item);

    if (f4 && isNonEmpty(pcNorm) && plat) {
      const key1 = `${f4}|${pcNorm}|${plat}`;
      if (!k1.has(key1)) k1.set(key1, item);

      const pc8 = pcNorm.length >= 8 ? pcNorm.slice(0, 8) : null;
      if (pc8) {
        const key2 = `${f4}|${pc8}|${plat}`;
        if (!k2.has(key2)) k2.set(key2, []);
        k2.get(key2).push(item);
      }
      const pc48 = pcNorm.length >= 8 ? pcNorm.slice(3, 8) : null;
      if (pc48) {
        const key3 = `${f4}|${pc48}|${plat}`;
        if (!k3.has(key3)) k3.set(key3, []);
        k3.get(key3).push(item);
      }
    }
    if (urlKeyL) {
      const existing = k4.get(urlKeyL);
      if (existing) existing.push(item);
      else k4.set(urlKeyL, [item]);
    }
    if (titleN && plat) {
      const keyt = `${titleN}|${plat}`;
      if (!kt.has(keyt)) kt.set(keyt, item);
    }
  }
  return { k1, k2, k3, k4, kt };
}

// ====== strict urlKey list ======
function loadStrictUrlKeys(filePath, log = console.log) {
  if (!fs.existsSync(filePath)) {
    log(`ℹ️ No strict urlKey file found at ${filePath}. Running without strict list.`);
    return new Set();
  }
  const raw = fs
    .readFileSync(filePath, "utf8")
    .split(/\r?\n/)
    .map((x) => x.trim())
    .filter((x) => x && !x.startsWith("#"));
  const normalized = raw.map(normalizeSlug).filter(Boolean);
  const set = new Set(normalized);
  log(`🔑 Loaded ${set.size} strict urlKeys from ${filePath}`);
  return set;
}

// ====== matching helpers ======
function hasJapaneseText(s) {
  return /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9faf]/.test(String(s || ""));
}
function pickBaseNsuid(item) {
  return (
    item.nsuid_us ?? item.nsuid_eu ?? item.nsuid_jp ?? item.nsuid_hk ?? item.nsuid_as ??
    item.nsuid_kr ?? item.nsuid ?? null
  );
}
function pickBaseProductCode(item) {
  const codes = [
    item.productCode_us, item.productCode_eu, item.productCode_jp, item.productCode_hk,
    item.productCode_as, item.productCode_kr, item.productCode,
  ];
  return codes.find(isNonEmpty) ?? null;
}
function detectBaseRegion(item) {
  if (item.nsuid_us || item.productCode_us) return "us";
  if (item.nsuid_eu || item.productCode_eu) return "eu";
  if (item.nsuid_jp || item.productCode_jp) return "jp";
  if (item.nsuid_hk || item.productCode_hk) return "hk";
  if (item.nsuid_as || item.productCode_as) return "as";
  if (item.nsuid_kr || item.productCode_kr) return "kr";
  return "us";
}
function findManualMatch(region, baseItem, candidates) {
  const baseNsuid = normalizeNsuid("us", baseItem.nsuid_us ?? baseItem.nsuid);
  const override = MANUAL_MATCHES[region]?.[baseNsuid];
  if (!override) return null;
  const normalizedTarget = normalizeNsuid(region, override.nsuid);
  const match =
    candidates.find((candidate) => {
      const candidateNsuid = candidate[`nsuid_${region}`] ?? candidate.nsuid;
      return normalizeNsuid(region, candidateNsuid) === normalizedTarget;
    }) ?? null;
  return match && override.supportLanguage
    ? { ...match, supportLanguage: override.supportLanguage }
    : match;
}
function candidateFirst4(cand) {
  return (
    first4DigitsFromNsuid(cand.nsuid_us ?? cand.nsuid, "us") ||
    first4DigitsFromNsuid(cand.nsuid_eu ?? cand.nsuid, "eu") ||
    first4DigitsFromNsuid(cand.nsuid_jp ?? cand.nsuid, "jp") ||
    first4DigitsFromNsuid(cand.nsuid_hk ?? cand.nsuid, "hk") ||
    first4DigitsFromNsuid(cand.nsuid_as ?? cand.nsuid, "as") ||
    first4DigitsFromNsuid(cand.nsuid_kr ?? cand.nsuid, "kr") ||
    (String(cand.nsuid ?? "").replace(/\D+/g, "").slice(0, 4) || null)
  );
}

// ====== matching ======
function tryMatch(regionIdx, baseItem, { strictUrlKeyHit }) {
  const urlKeyBase = getUrlKey(baseItem);
  const urlKeyBaseL = urlKeyBase ? urlKeyBase.replace(/-/g, "") : null;

  if (strictUrlKeyHit && urlKeyBase && urlKeyBaseL) {
    if (regionIdx.k4.has(urlKeyBaseL)) {
      const candidates = regionIdx.k4.get(urlKeyBaseL) || [];
      if (candidates.length === 1) return { item: candidates[0], rule: "strict-urlKey" };
      const baseRegion = detectBaseRegion(baseItem);
      const f4Base = first4DigitsFromNsuid(pickBaseNsuid(baseItem), baseRegion) || null;
      if (f4Base) {
        for (const cand of candidates) {
          const candF4 = candidateFirst4(cand);
          if (candF4 && candF4 === f4Base) return { item: cand, rule: "strict-urlKey" };
        }
      }
      return { item: candidates[0], rule: "strict-urlKey" };
    }
    return null;
  }

  const baseRegion = detectBaseRegion(baseItem);
  const baseNsuid = pickBaseNsuid(baseItem);
  const f4 = first4DigitsFromNsuid(baseNsuid, baseRegion);
  const pcBaseRaw = pickBaseProductCode(baseItem);
  const pcBase = normalizeProductCodeForRegion(pcBaseRaw, baseRegion);
  const titleBase = ENABLE_TITLE_FALLBACK ? normalizeTitle(baseItem?.title) : null;
  const platBase = getPlatform(baseItem);

  if (f4 && isNonEmpty(pcBase) && platBase) {
    const pcU = uc(pcBase);
    const key1 = `${f4}|${pcU}|${platBase}`;
    if (regionIdx.k1.has(key1)) return { item: regionIdx.k1.get(key1), rule: "k1" };

    const pc8 = pcFirst8(pcU);
    if (pc8) {
      const key2 = `${f4}|${pc8}|${platBase}`;
      if (regionIdx.k2.has(key2)) {
        const candidates = regionIdx.k2.get(key2);
        if (candidates.length === 1) return { item: candidates[0], rule: "k2" };
        const editionMatch = findUniqueEditionMatch(candidates, baseItem);
        if (editionMatch) return { item: editionMatch, rule: "k2-edition" };
      }
    }

    const pc48 = pcPos4to8(pcU);
    if (pc48) {
      const key3 = `${f4}|${pc48}|${platBase}`;
      if (regionIdx.k3.has(key3)) {
        const candidates = regionIdx.k3.get(key3);
        if (candidates.length === 1) return { item: candidates[0], rule: "k3" };
        const editionMatch = findUniqueEditionMatch(candidates, baseItem);
        if (editionMatch) return { item: editionMatch, rule: "k3-edition" };
      }
    }
  }

  if (urlKeyBaseL && regionIdx.k4.has(urlKeyBaseL)) {
    const candidates = regionIdx.k4.get(urlKeyBaseL) || [];
    const titleMatches = candidates.filter(
      (cand) => normalizeTitle(cand.title) === titleBase
    );
    if (titleMatches.length === 1) return { item: titleMatches[0], rule: "k4" };
    if (titleMatches.length > 1 && f4) {
      for (const cand of titleMatches) {
        const candF4 = candidateFirst4(cand);
        if (candF4 && candF4 === f4) return { item: cand, rule: "k4" };
      }
      return { item: titleMatches[0], rule: "k4" };
    }
    if (candidates.length === 1 && hasJapaneseText(candidates[0].title)) {
      return { item: candidates[0], rule: "k4-jp-title" };
    }
    return null;
  }

  if (titleBase && platBase) {
    const keyt = `${titleBase}|${platBase}`;
    if (regionIdx.kt?.has(keyt)) return { item: regionIdx.kt.get(keyt), rule: "title" };
  }

  return null;
}

function appendRegionFields(base, region, matched, { onRaise } = {}) {
  const nsuidKey = `nsuid_${region}`;
  const pcodeKey = `productCode_${region}`;
  const slKey = supportLangField(region);

  let nsuidVal = matched?.[nsuidKey] ?? matched?.nsuid ?? null;
  const pcodeVal = matched?.[pcodeKey] ?? matched?.productCode ?? null;
  const supLang = pickSupportLanguage(matched);
  const platformVal = matched?.platform ?? null;

  if (nsuidVal) nsuidVal = normalizeNsuid(region, nsuidVal);

  if (isNonEmpty(nsuidVal)) base[nsuidKey] = String(nsuidVal).trim();
  if (isNonEmpty(pcodeVal)) base[pcodeKey] = String(pcodeVal).trim().toUpperCase();
  if (isNonEmpty(supLang)) base[slKey] = String(supLang).trim();

  if (!isNonEmpty(base.platform) && isNonEmpty(platformVal)) {
    base.platform = String(platformVal).trim();
  }

  const imgSqKey = `imageSquare_${region}`;
  const imgSqVal = matched?.imageSquare ?? matched?.image_square ?? null;
  if (isNonEmpty(imgSqVal) && !isNonEmpty(base[imgSqKey])) {
    base[imgSqKey] = String(imgSqVal).trim();
  }

  // The US listing has no description; take the first non-empty region one
  // (currently EU) so it carries into the merged entry.
  if (!isNonEmpty(base.description) && isNonEmpty(matched?.description)) {
    base.description = String(matched.description).trim();
  }

  // Fill missing genres from the EU listing (`pretty_game_categories_txt` is
  // English and matches the site vocabulary). JP tags are Japanese and HK/AS
  // listings carry no genres, so only EU is used.
  if (region === "eu") {
    const matchedGenres = normalizeGenreList(matched?.genres);
    if (matchedGenres.length && normalizeGenreList(base.genres).length === 0) {
      base.genres = matchedGenres;
    }
  }

  if (matched && matched.active_in_base === true) {
    if (base.active_in_base !== true && typeof onRaise === "function") onRaise();
    base.active_in_base = true;
    base.__activeRegions?.add(region);
  }

  if (!base.__matchedRegions) base.__matchedRegions = new Set();
  base.__matchedRegions.add(region);
}

// ====== main ======
function mergeCatalogs({ us, jp, hk, eu, as: asRows }) {
  const filterExcluded = (rows) =>
    (rows || []).filter((row) => !EXCLUDED_MERGE_SLUGS.has(getUrlKey(row)));

  us = filterExcluded(us);
  jp = filterExcluded(jp);
  hk = filterExcluded(hk);
  eu = filterExcluded(eu);
  asRows = filterExcluded(asRows);

  for (const row of us) {
    if (getUrlKey(row) === "english-pokemon-firered-version-switch") {
      row.urlKey = "pokemon-firered-version-switch";
      row.title = "Pokémon FireRed Version";
      row.url = "/us/store/products/pokemon-firered-version-switch/";
    } else if (getUrlKey(row) === "english-pokemon-leafgreen-version-switch") {
      row.urlKey = "pokemon-leafgreen-version-switch";
      row.title = "Pokémon LeafGreen Version";
      row.url = "/us/store/products/pokemon-leafgreen-version-switch/";
    }
  }

  const STRICT_URLKEYS = loadStrictUrlKeys(STRICT_URLKEY_FILE);
  const regionData = { jp, hk, eu, as: asRows };
  const US_BASE_COUNT = us.length;

  const regionIdx = {};
  const seen = {};
  const ruleCounts = {};
  for (const region of REGIONS) {
    regionIdx[region] = buildRegionIndexes(regionData[region], region);
    seen[region] = new Set();
    ruleCounts[region] = {
      manual: 0, "strict-urlKey": 0, k1: 0, k2: 0, "k2-edition": 0, k3: 0,
      "k3-edition": 0, k4: 0, "k4-jp-title": 0, title: 0,
    };
  }

  const activeRaiseEvents = [];
  const activeRaiseCounts = Object.fromEntries(REGIONS.map((region) => [region, 0]));

  // ===== Pass 1: US base =====
  const merged = us.map((orig, rowId) => {
    const item = { ...orig, __rowId: rowId };
    const wasActiveInitially = orig.active_in_base === true;
    item.__activeRegions = new Set();
    if (orig.active_in_base === true) item.__activeRegions.add("us");

    const uk = getUrlKey(item);
    const strictHit = !!(uk && STRICT_URLKEYS.has(uk));

    for (const region of REGIONS) {
      const manualMatch = findManualMatch(region, item, regionData[region]);
      const res = manualMatch
        ? { item: manualMatch, rule: "manual" }
        : tryMatch(regionIdx[region], item, { strictUrlKeyHit: strictHit });
      if (res?.item) {
        appendRegionFields(item, region, res.item, {
          onRaise: () => {
            if (!wasActiveInitially) {
              activeRaiseCounts[region] += 1;
              const title = item.title ? `"${item.title}"` : "";
              const usNsuid = item.nsuid_us ?? item.nsuid ?? "N/A";
              activeRaiseEvents.push(
                `raised active_in_base by ${region.toUpperCase()} for rowId ${rowId} ${title} (US nsuid: ${usNsuid})`
              );
            }
          },
        });
        const idN = normalizeNsuid(region, res.item[`nsuid_${region}`] ?? res.item.nsuid ?? null);
        if (idN) seen[region].add(idN);
        if (ruleCounts[region][res.rule] != null) ruleCounts[region][res.rule] += 1;
      }
    }

    if (item.active_in_base !== true) {
      for (const code of REGION_CODES_ALL) {
        const key = `nsuid_${code}`;
        if (Object.prototype.hasOwnProperty.call(item, key)) delete item[key];
      }
    }

    delete item.__matchedRegions;
    delete item.__activeRegions;
    if (!isNonEmpty(item.urlKey)) {
      const ukNow = getUrlKey(item);
      if (ukNow) item.urlKey = ukNow;
    }
    return sortKeysPretty(item);
  });

  // Revisit unmatched JP rows after AS has been attached to US-base entries.
  for (const item of merged) {
    if (isNonEmpty(item.nsuid_jp) || isNonEmpty(item.productCode_jp)) continue;
    const uk = getUrlKey(item);
    const res = tryMatch(regionIdx.jp, item, { strictUrlKeyHit: !!(uk && STRICT_URLKEYS.has(uk)) });
    if (!res?.item) continue;
    appendRegionFields(item, "jp", res.item);
    const idN = normalizeNsuid("jp", res.item.nsuid_jp ?? res.item.nsuid ?? null);
    if (idN) seen.jp.add(idN);
    if (ruleCounts.jp[res.rule] != null) ruleCounts.jp[res.rule] += 1;
  }

  const usToUnmatched = {};
  for (const region of REGIONS) {
    usToUnmatched[region] = merged.filter(
      (x) => !x[`nsuid_${region}`] && !x[`productCode_${region}`]
    ).length;
  }

  const leftovers = {};
  for (const region of REGIONS) {
    leftovers[region] = regionData[region].filter((game) => {
      const idN = normalizeNsuid(region, game[`nsuid_${region}`] ?? game.nsuid ?? null);
      return idN && !seen[region].has(idN);
    });
  }

  // ===== Pass 2: EU fallback base =====
  const euLeftovers = leftovers.eu || [];
  const secondaryRegions = ["jp", "hk", "as"];
  const secondaryRegionData = {};
  const secondaryRegionIdx = {};
  for (const region of secondaryRegions) {
    secondaryRegionData[region] = [...(leftovers[region] || [])];
    secondaryRegionIdx[region] = buildRegionIndexes(secondaryRegionData[region], region);
  }

  let euBaseAppendedCount = 0;
  let euBaseDuplicateSlugSkipped = 0;
  // Slug index of the already-merged entries (last wins, matching the website
  // build's duplicate-slug behavior). An EU fallback row that reuses an
  // existing slug would otherwise be appended as a second entry with the same
  // slug and overwrite the matched entry in buildWebsite.js (e.g. a duplicate
  // EU DLC row that claimed the full edition's NSUID).
  const mergedByUrlKey = new Map();
  for (const entry of merged) {
    const key = getUrlKey(entry);
    if (key) mergedByUrlKey.set(key, entry);
  }
  for (const game of euLeftovers) {
    const item = { ...game };
    const wasActiveInitially = item.active_in_base === true;
    item.__activeRegions = new Set();
    if (item.active_in_base === true) item.__activeRegions.add("eu");

    if (!isNonEmpty(item.urlKey)) {
      const uk = getUrlKey(item);
      if (uk) item.urlKey = uk;
    }

    const slugKey = getUrlKey(item);
    const existing = slugKey ? mergedByUrlKey.get(slugKey) : null;
    if (existing) {
      // Duplicate slug: never append a second entry. Fill only missing EU
      // fields on the existing entry; never replace its NSUID/product code.
      const nsuidEu = normalizeNsuid("eu", item.nsuid_eu ?? item.nsuid ?? null);
      if (!isNonEmpty(existing.nsuid_eu) && isNonEmpty(nsuidEu)) {
        existing.nsuid_eu = String(nsuidEu).trim();
      }
      if (!isNonEmpty(existing.productCode_eu) && isNonEmpty(item.productCode_eu)) {
        existing.productCode_eu = String(item.productCode_eu).trim().toUpperCase();
      }
      const supLang = pickSupportLanguage(item);
      if (!isNonEmpty(existing.supportLanguage_eu) && isNonEmpty(supLang)) {
        existing.supportLanguage_eu = String(supLang).trim();
      }
      if (!isNonEmpty(existing.imageSquare_eu) && isNonEmpty(item.imageSquare)) {
        existing.imageSquare_eu = String(item.imageSquare).trim();
      }
      if (!isNonEmpty(existing.description) && isNonEmpty(item.description)) {
        existing.description = String(item.description).trim();
      }
      const itemGenres = normalizeGenreList(item.genres);
      if (normalizeGenreList(existing.genres).length === 0 && itemGenres.length) {
        existing.genres = itemGenres;
      }
      if (item.active_in_base === true && existing.active_in_base !== true) {
        activeRaiseCounts.eu += 1;
        existing.active_in_base = true;
        const title = existing.title ? `"${existing.title}"` : "";
        activeRaiseEvents.push(
          `raised active_in_base by EU for duplicate-slug leftover ${title} (slug: ${slugKey})`
        );
      }
      euBaseDuplicateSlugSkipped += 1;
      continue;
    }

    const strictHit = !!(item.urlKey && STRICT_URLKEYS.has(item.urlKey));

    for (const region of secondaryRegions) {
      const res = tryMatch(secondaryRegionIdx[region], item, { strictUrlKeyHit: strictHit });
      if (res?.item) {
        appendRegionFields(item, region, res.item, {
          onRaise: () => {
            if (!wasActiveInitially) {
              activeRaiseCounts[region] += 1;
              const title = item.title ? `"${item.title}"` : "";
              const euNsuid = item.nsuid_eu ?? item.nsuid ?? "N/A";
              activeRaiseEvents.push(
                `raised active_in_base by ${region.toUpperCase()} for EU-base ${title} (EU nsuid: ${euNsuid})`
              );
            }
          },
        });
        const idN = normalizeNsuid(region, res.item[`nsuid_${region}`] ?? res.item.nsuid ?? null);
        if (idN) seen[region].add(idN);
        if (ruleCounts[region][res.rule] != null) ruleCounts[region][res.rule] += 1;

        const arr = secondaryRegionData[region];
        const index = arr.indexOf(res.item);
        if (index !== -1) {
          arr.splice(index, 1);
          secondaryRegionIdx[region] = buildRegionIndexes(arr, region);
        }
      }
    }

    if (item.active_in_base !== true) {
      for (const code of REGION_CODES_ALL) {
        const key = `nsuid_${code}`;
        if (Object.prototype.hasOwnProperty.call(item, key)) delete item[key];
      }
    }
    delete item.__matchedRegions;
    delete item.__activeRegions;
    if (!isNonEmpty(item.urlKey)) {
      const ukNow = getUrlKey(item);
      if (ukNow) item.urlKey = ukNow;
    }
    const appended = sortKeysPretty(item);
    merged.push(appended);
    if (slugKey) mergedByUrlKey.set(slugKey, appended);
    euBaseAppendedCount++;
  }

  const finalLeftovers = {
    eu: [],
    jp: secondaryRegionData.jp || [],
    hk: secondaryRegionData.hk || [],
    as: secondaryRegionData.as || [],
  };

  // Promote every active PH/Asia leftover, even without a US/EU/JP/HK base match.
  const asFallbackRegions = ["jp", "hk"];
  const asFallbackCandidates = Object.fromEntries(
    asFallbackRegions.map((region) => [region, regionData[region]])
  );

  for (const asItem of finalLeftovers.as) {
    if (asItem.active_in_base !== true) continue;
    const promoted = { ...asItem };
    if (isNonEmpty(promoted.imageSquare) && !isNonEmpty(promoted.imageSquare_as)) {
      promoted.imageSquare_as = String(promoted.imageSquare).trim();
    }
    for (const region of asFallbackRegions) {
      const res = findAsFallbackMatch(asFallbackCandidates[region], promoted, region);
      if (!res?.item) continue;
      appendRegionFields(promoted, region, res.item);
    }
    delete promoted.__matchedRegions;
    delete promoted.__activeRegions;
    merged.push(sortKeysPretty(promoted));
  }

  const clean = merged.map(({ __rowId, __nomatch_debug, ...rest }) => rest);

  const logLines = [];
  logLines.push(`EU-base entries appended to final output: ${euBaseAppendedCount}`);
  logLines.push(`EU-base duplicates skipped (slug already in output): ${euBaseDuplicateSlugSkipped}`);
  logLines.push(`Merge run @ ${new Date().toISOString()}`);
  logLines.push(`US base entries: ${US_BASE_COUNT}`);
  logLines.push(`Final output total (after EU fallback append): ${clean.length}`);
  for (const region of REGIONS) {
    const matchedCount = US_BASE_COUNT - usToUnmatched[region];
    const regionName = region === "as" ? "PH" : region.toUpperCase();
    logLines.push(`Matched to US base ${regionName}: ${matchedCount} / ${US_BASE_COUNT}`);
  }
  logLines.push("");
  logLines.push(`JP leftovers after US+EU fallback: ${finalLeftovers.jp.length}`);
  logLines.push(`HK leftovers after US+EU fallback: ${finalLeftovers.hk.length}`);
  logLines.push(`PH leftovers after US+EU fallback (active rows appended): ${finalLeftovers.as.length}`);
  logLines.push("");
  logLines.push("Rule usage (how matches were made):");
  for (const region of REGIONS) {
    logLines.push(`  ${region.toUpperCase()}: ${JSON.stringify(ruleCounts[region])}`);
  }
  logLines.push("");
  logLines.push("active_in_base raises (region flipped merged value from false→true):");
  logLines.push(`  by region counts: ${JSON.stringify(activeRaiseCounts)}`);
  if (activeRaiseEvents.length) {
    for (const line of activeRaiseEvents) logLines.push(`  - ${line}`);
  } else {
    logLines.push("  (none)");
  }
  logLines.push("");
  for (const region of ["jp", "hk", "as"]) {
    const regionName = region === "as" ? "PH" : region.toUpperCase();
    logLines.push(`--- ${regionName} entries not matched to any US or EU-base row ---`);
    for (const game of finalLeftovers[region]) {
      const row = {
        [`nsuid_${region}`]: game[`nsuid_${region}`] ?? game.nsuid ?? null,
        [`productCode_${region}`]: game[`productCode_${region}`] ?? game.productCode ?? null,
        urlKey: getUrlKey(game),
        title: game.title ?? null,
        platform: game.platform ?? null,
        active_in_base: game.active_in_base === true ? true : undefined,
      };
      logLines.push(JSON.stringify(row));
    }
    logLines.push("");
  }

  return {
    games: clean,
    logText: logLines.join("\n"),
    summary: {
      usBase: US_BASE_COUNT,
      euBaseAppended: euBaseAppendedCount,
      euBaseDuplicateSkipped: euBaseDuplicateSlugSkipped,
      total: clean.length,
      usToUnmatched,
      ruleCounts,
      activeRaiseCounts,
      leftovers: {
        jp: finalLeftovers.jp.length,
        hk: finalLeftovers.hk.length,
        asActive: finalLeftovers.as.filter((item) => item.active_in_base === true).length,
      },
    },
  };
}

function run({
  folder = ROOT,
  outputDir = path.resolve(__dirname, "output"),
  logDir = path.resolve(__dirname, "logs"),
  archive = true,
  started = new Date().toISOString(),
} = {}) {
  const db = catalogDb.openCatalog(folder);
  let us, jp, hk, eu, asRows;
  try {
    us = catalogDb.getRegionRecords(db, "us");
    jp = catalogDb.getRegionRecords(db, "jp");
    hk = catalogDb.getRegionRecords(db, "hk");
    eu = catalogDb.getRegionRecords(db, "eu");
    // PH merge input is the current snapshot (latest fetch), matching legacy.
    asRows = catalogDb.getRegionRecords(db, "as", { currentOnly: true });
  } finally {
    close(db);
  }

  const { games, logText, summary } = mergeCatalogs({ us, jp, hk, eu, as: asRows });

  ensureDir(outputDir);
  ensureDir(logDir);
  fs.writeFileSync(path.join(outputDir, "merged_enriched.json"), JSON.stringify(games, null, 2), "utf8");
  fs.writeFileSync(path.join(logDir, "merge_unmatched.log"), logText, "utf8");

  if (archive) {
    const gamesConn = gamesDb.openGames(folder);
    try {
      summary.archive = gamesDb.archiveMerged(gamesConn, games, { started });
    } finally {
      close(gamesConn);
    }
  }

  console.log(`✅ Merged ${games.length} entries (US base ${summary.usBase} | EU-base appended ${summary.euBaseAppended})`);
  if (summary.euBaseDuplicateSkipped) {
    console.log(`↪️  EU-base duplicates skipped (slug already present): ${summary.euBaseDuplicateSkipped}`);
  }
  for (const region of REGIONS) {
    const matched = summary.usBase - summary.usToUnmatched[region];
    console.log(`✅ Matched ${region === "as" ? "PH" : region.toUpperCase()} to US base: ${matched} / ${summary.usBase}`);
  }
  console.log(`🚫 JP leftovers: ${summary.leftovers.jp} | HK leftovers: ${summary.leftovers.hk} | PH active unmatched: ${summary.leftovers.asActive}`);
  console.log(`📝 Log written to ${path.join(logDir, "merge_unmatched.log")}`);
  return { games, summary };
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  try {
    run({
      folder: args.folder ? path.resolve(args.folder) : ROOT,
      outputDir: args.output ? path.resolve(args.output) : path.resolve(__dirname, "output"),
      logDir: args.logs ? path.resolve(args.logs) : path.resolve(__dirname, "logs"),
      archive: !args["no-archive"],
    });
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}

module.exports = {
  REGIONS,
  MANUAL_MATCHES,
  mergeCatalogs,
  buildRegionIndexes,
  tryMatch,
  sortKeysPretty,
  normalizeTitle,
  detectEdition,
  run,
};
