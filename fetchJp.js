#!/usr/bin/env node
/**
 * JP eShop scraper + product-code enrichment writing to catalog.sqlite.
 * Combines switch-games/fetch_jp.js and fetchProductCodesJP.js.
 *
 * Playwright is used only to capture a fresh Authorization bearer (listing
 * fetch) and to read per-item product pages (enrichment).
 */

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const { chromium } = require("playwright");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const {
  sleep,
  isNonEmpty,
  pick,
  pool,
  parseArgs,
} = require("./scrapeUtils");

const CONCURRENCY_DEFAULT = 4;
const REQUEST_DELAY_MS = 200;
const RETRIES = 3;
const NAV_TIMEOUT_MS = 30000;
const WAIT_AFTER_LOAD_MS = 1500;
const DELAY_MS_BETWEEN_BATCHES = 500;
const AUTH_CAPTURE_TIMEOUT_MS = 30000;
const AUTH_CAPTURE_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 45000;
const MAX_AUTH_REFRESH_RETRIES = 1;
const LISTING_SRULE = "most-popular";
// Newest-first sort used by the delta mode: new listings land on page 1.
const LISTING_SRULE_NEW = "new-arrival";
const JP_NEW_MAX_PAGES = 10;
const LISTING_PAGE_URL =
  "https://store-jp.nintendo.com/list/software?softType=TITLE&isSale=true&srule=most-popular&page=1";
const LISTING_PAGE_URL_ALL =
  "https://store-jp.nintendo.com/list/software?softType=TITLE&srule=most-popular&page=1";
const API_URL_BASE =
  "https://store-jp.nintendo.com/mobify/proxy/api/custom/search/v1/organizations/f_ecom_bfgj_prd/search";

// ======================= Pure helpers =======================
function imageKeyFromUrl(url) {
  try {
    return new URL(url).pathname.replace(/^\/+/, "");
  } catch {
    return "";
  }
}

function dedupeByIdOrFallback(items) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = item.nsuid_jp || `${item.title}|${item.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function mapApiProduct(product, { all = false } = {}) {
  const nsuid = product?.variationMasterId || (product?.id ? `D${String(product.id)}` : "");
  const imageSquare = product?.imageUrl?.squareHeroBanner || "";
  const tags = Array.isArray(product?.displayTags)
    ? product.displayTags.map((t) => t?.displayName).filter(Boolean)
    : [];
  let platform = "Nintendo Switch";
  if (product?.productClassCode === "BEE") platform = "Nintendo Switch 2";

  return {
    title: product?.name || "",
    nsuid_jp: nsuid,
    url: nsuid ? `/products/${nsuid}/` : product?.url || "",
    urlKey: "",
    platform,
    genres: tags,
    releaseDate: product?.releaseDate || null,
    imageSquare,
    imageKey: imageKeyFromUrl(imageSquare),
    publisher: product?.manufacturerName || "",
    dlcType: product?.softType && product.softType !== "TITLE" ? product.softType : "",
    playerCount: "",
    productCode_jp: null,
    // The sale listing (`isSale=true`) only returns discounted titles, so every
    // row it returns is on sale. The all-catalog listing carries no discount
    // flag; leave it unknown (null) so merge keeps prior sale status.
    jp_on_sale: all ? null : true,
  };
}

function buildApiUrl(pageNum, { all = false, srule = LISTING_SRULE } = {}) {
  const url = new URL(API_URL_BASE);
  url.searchParams.set("c_cgid", "software");
  if (!all) {
    url.searchParams.set("c_prefn1", "isSale");
    url.searchParams.set("c_prefv1", "true");
  }
  url.searchParams.set("c_softType", "TITLE");
  url.searchParams.set("c_srule", srule);
  url.searchParams.set("c_page", String(pageNum - 1));
  url.searchParams.set("siteId", "MNS");
  return url.toString();
}

function extractPageMeta(data, requestedPageNum) {
  const apiPageNumber = Number(data?.productSearch?.pageNumber);
  const currentPage = Number(data?.pagingInfo?.currentPage);
  const maxPageApi = Number(data?.pagingInfo?.maxPage);
  const totalCount = Number(data?.pagingInfo?.totalCount);
  return {
    apiPageNumber: Number.isFinite(apiPageNumber) ? apiPageNumber : requestedPageNum - 1,
    currentPage: Number.isFinite(currentPage) ? currentPage : requestedPageNum,
    maxPageApi: Number.isFinite(maxPageApi) ? maxPageApi : null,
    lastPageNum: Number.isFinite(maxPageApi) ? maxPageApi + 1 : null,
    totalCount: Number.isFinite(totalCount) ? totalCount : null,
  };
}

function hasEnglishSupport(product) {
  const langs = product?.c_original_specification?.supportLanguages || [];
  const norm = new Set(langs.map((x) => String(x).trim()));
  return norm.has("en") || norm.has("en_US");
}

function dfsFindGroupCodeAndProduct(node) {
  if (node == null || typeof node !== "object") return { code: null, productNode: null };
  if (Array.isArray(node)) {
    for (const value of node) {
      const hit = dfsFindGroupCodeAndProduct(value);
      if (hit.code) return hit;
    }
    return { code: null, productNode: null };
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "c_groupCode" && typeof value === "string" && value.trim()) {
      return { code: value.trim(), productNode: node };
    }
  }
  for (const value of Object.values(node)) {
    const hit = dfsFindGroupCodeAndProduct(value);
    if (hit.code) return hit;
  }
  return { code: null, productNode: null };
}

function dfsFindLabelPlatform(node) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const value of node) {
      const found = dfsFindLabelPlatform(value);
      if (found) return found;
    }
    return null;
  }
  if (typeof node.c_labelPlatform === "string" && node.c_labelPlatform.trim()) {
    return node.c_labelPlatform.trim();
  }
  for (const value of Object.values(node)) {
    const found = dfsFindLabelPlatform(value);
    if (found) return found;
  }
  return null;
}

function extractJPFromHtml(html) {
  const $ = cheerio.load(html);
  const candidates = [];
  $('script[type="application/json"], script[id], script').each((_, el) => {
    const text = ($(el).contents().text() || "").trim();
    if (!text) return;
    try {
      const looksJson =
        (text.startsWith("{") && text.endsWith("}")) ||
        (text.startsWith("[") && text.endsWith("]"));
      if (looksJson) candidates.push(JSON.parse(text));
    } catch {
      // Not standalone JSON.
    }
  });

  let productCode = null;
  let english = false;
  let platformFromLabel = "";
  for (const json of candidates) {
    const { code, productNode } = dfsFindGroupCodeAndProduct(json);
    if (code && !productCode) {
      productCode = code.replace(/_/g, "").toUpperCase();
      english = hasEnglishSupport(productNode);
    }
    if (!platformFromLabel) {
      const label = dfsFindLabelPlatform(json);
      if (label === "BEE") platformFromLabel = "Nintendo Switch 2";
      else if (label === "HAC") platformFromLabel = "Nintendo Switch";
    }
    if (productCode && platformFromLabel) break;
  }

  if (!productCode) {
    const match = html.match(/"c_groupCode"\s*:\s*"([A-Za-z0-9_\-]+)"/);
    if (match && match[1]) productCode = match[1].replace(/_/g, "").toUpperCase();
  }

  return { productCode: productCode || null, english: !!english, platform: platformFromLabel };
}

function buildItemUrl(nsuid) {
  return `https://store-jp.nintendo.com/item/software/${nsuid}`;
}

// ======================= Browser helpers =======================
async function createBrowser() {
  return chromium.launch({ headless: true });
}

async function createContext(browser) {
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    locale: "ja-JP",
    extraHTTPHeaders: {
      "Accept-Language": "ja,en;q=0.9",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      Referer: "https://store-jp.nintendo.com/",
    },
  });
  await context.route("**/*", async (route) => {
    const type = route.request().resourceType();
    if (type === "image" || type === "media" || type === "font") return route.abort();
    return route.continue();
  });
  return context;
}

async function safeGetWithPage(context, url, retries = RETRIES) {
  for (let attempt = 0; attempt < retries; attempt++) {
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
      await page.waitForTimeout(WAIT_AFTER_LOAD_MS);
      const html = await page.content();
      await page.close();
      return html;
    } catch (error) {
      await page.close().catch(() => {});
      if (attempt === retries - 1) throw error;
      const jitter = 400 + Math.floor(Math.random() * 600);
      console.warn(
        `⚠️ GET failed (${attempt + 1}/${retries}) for ${url}: ${error.message}. Backing off…`
      );
      await sleep(800 + attempt * 800 + jitter);
    }
  }
}

// ======================= Listing fetch =======================
async function captureAuthorizationOnce(browser, { all = false } = {}) {
  const page = await browser.newPage({
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
    locale: "ja-JP",
    extraHTTPHeaders: { "Accept-Language": "ja,en;q=0.9" },
  });
  try {
    const authPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out while waiting to capture Authorization header"));
      }, AUTH_CAPTURE_TIMEOUT_MS);
      page.on("request", (req) => {
        try {
          const url = req.url();
          if (
            req.method() === "GET" &&
            url.includes("/mobify/proxy/api/custom/search/v1/organizations/f_ecom_bfgj_prd/search")
          ) {
            const auth = req.headers()["authorization"];
            if (auth && /^Bearer\s+/i.test(auth)) {
              clearTimeout(timer);
              resolve(auth);
            }
          }
        } catch {
          // Ignore header inspection errors.
        }
      });
    });
    // The navigation can fail before the capture settles; keep the rejection
    // from surfacing as an unhandled one while `await authPromise` reports it.
    authPromise.catch(() => {});
    await page.goto(all ? LISTING_PAGE_URL_ALL : LISTING_PAGE_URL, {
      waitUntil: "domcontentloaded",
      timeout: NAV_TIMEOUT_MS,
    });
    return await authPromise;
  } finally {
    await page.close().catch(() => {});
  }
}

// One timed-out page load used to fail the whole scrape; retry with a fresh
// page before giving up.
async function getFreshAuthorization(browser, { all = false } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= AUTH_CAPTURE_ATTEMPTS; attempt++) {
    try {
      const authorization = await captureAuthorizationOnce(browser, { all });
      console.log(
        attempt === 1
          ? "[auth] captured fresh Authorization header"
          : `[auth] captured fresh Authorization header on attempt ${attempt}`
      );
      return authorization;
    } catch (error) {
      lastError = error;
      console.warn(
        `[auth] capture attempt ${attempt}/${AUTH_CAPTURE_ATTEMPTS} failed: ${error?.message || error}`
      );
      if (attempt < AUTH_CAPTURE_ATTEMPTS) await sleep(1500 * attempt);
    }
  }
  throw lastError;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchListingPage(pageNum, authorization, { all = false, srule } = {}) {
  const res = await fetchJsonWithTimeout(buildApiUrl(pageNum, { all, srule }), {
    method: "GET",
    headers: {
      accept: "application/json",
      "accept-language": "ja,en;q=0.9",
      "user-agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
      authorization,
    },
  });
  if (res.status === 401 || res.status === 403) {
    const body = await res.text().catch(() => "");
    throw new Error(`AUTH_EXPIRED ${res.status} ${body.slice(0, 200)}`);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  const data = await res.json();
  const raw = Array.isArray(data?.resultProducts) ? data.resultProducts : [];
  const mapped = dedupeByIdOrFallback(raw.map((item) => mapApiProduct(item, { all })));
  return { items: mapped, meta: extractPageMeta(data, pageNum) };
}

async function fetchListingPageWithAutoRefresh(pageNum, browser, authState, options = {}) {
  const { all = false } = options;
  let attempt = 0;
  while (true) {
    try {
      return await fetchListingPage(pageNum, authState.authorization, options);
    } catch (error) {
      const message = String(error?.message || error);
      if (message.includes("AUTH_EXPIRED") && attempt < MAX_AUTH_REFRESH_RETRIES) {
        attempt++;
        console.warn(`[auth] token expired on page ${pageNum}, refreshing...`);
        authState.authorization = await getFreshAuthorization(browser, { all });
        continue;
      }
      throw error;
    }
  }
}

async function fetchJpSaleItems({ concurrency = 2, all = false } = {}) {
  const scraped = [];
  const seenBatch = new Set();
  let pageNum = 1;
  let keepGoing = true;
  let discoveredLastPageNum = null;
  const browser = await createBrowser();
  const authState = { authorization: null };
  try {
    authState.authorization = await getFreshAuthorization(browser, { all });
    while (keepGoing) {
      const tasks = [];
      const batchEnd = discoveredLastPageNum
        ? Math.min(pageNum + concurrency - 1, discoveredLastPageNum)
        : pageNum + concurrency - 1;
      for (let pn = pageNum; pn <= batchEnd; pn++) {
        tasks.push(
          fetchListingPageWithAutoRefresh(pn, browser, authState, { all })
            .then((result) => ({ pn, ...result }))
            .catch((error) => {
              console.warn(`[warn] page ${pn} failed: ${error?.message || error}`);
              return {
                pn,
                items: [],
                meta: {
                  apiPageNumber: pn - 1,
                  currentPage: pn,
                  maxPageApi: discoveredLastPageNum ? discoveredLastPageNum - 1 : null,
                  lastPageNum: discoveredLastPageNum,
                  totalCount: null,
                },
              };
            })
        );
      }
      const results = await Promise.all(tasks);
      let sawEmpty = false;
      for (const { pn, items, meta } of results) {
        if (
          meta?.lastPageNum &&
          (!discoveredLastPageNum || meta.lastPageNum > discoveredLastPageNum)
        ) {
          discoveredLastPageNum = meta.lastPageNum;
        }
        if (items.length === 0) sawEmpty = true;
        const filtered = items.filter((game) => {
          const key = game.nsuid_jp || `${game.title}|${game.url}`;
          if (seenBatch.has(key)) return false;
          seenBatch.add(key);
          return true;
        });
        scraped.push(...filtered);
        console.log(`page ${pn}: +${filtered.length} new (seen this run: ${seenBatch.size})`);
      }
      pageNum = batchEnd + 1;
      if (discoveredLastPageNum && pageNum > discoveredLastPageNum) keepGoing = false;
      if (!discoveredLastPageNum && sawEmpty) keepGoing = false;
      if (keepGoing && DELAY_MS_BETWEEN_BATCHES > 0) await sleep(DELAY_MS_BETWEEN_BATCHES);
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return { items: scraped, lastPage: discoveredLastPageNum };
}

/**
 * Delta fetch for newly listed titles: the `new-arrival` sort puts new listings
 * on page 1, so the loop stops as soon as a page adds nothing new (or once
 * `expectNew` NSUIDs were found). The full catalog is ~915 pages of 18, so a
 * typical catalog change drops to a couple of pages. `run()` falls back to the
 * full listing when the probe reported growth but this pass found nothing new.
 */
async function fetchJpNewItems({
  knownNsuids = new Set(),
  maxPages = JP_NEW_MAX_PAGES,
  expectNew = 0,
} = {}) {
  console.log("▶️ Starting JP newest-titles fetch (new-arrival)...");
  const browser = await createBrowser();
  const authState = { authorization: null };
  const items = [];
  const seen = new Set();
  let pageNum = 1;
  let pages = 0;
  let foundNew = 0;
  let lastPage = null;
  try {
    // Same listing page as the all-catalog fetch: it carries the bearer and the
    // new-arrival sort is applied through `c_srule` on the search API.
    authState.authorization = await getFreshAuthorization(browser, { all: true });
    while (pages < Math.max(1, maxPages)) {
      const { items: pageItems, meta } = await fetchListingPageWithAutoRefresh(
        pageNum,
        browser,
        authState,
        { all: true, srule: LISTING_SRULE_NEW }
      );
      pages += 1;
      const total = meta?.lastPageNum ?? null;
      if (total != null) lastPage = total;
      const fresh = [];
      for (const item of pageItems) {
        const key = item.nsuid_jp || `${item.title}|${item.url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
        if (!knownNsuids.has(String(item.nsuid_jp || ""))) fresh.push(item);
      }
      foundNew += fresh.length;
      console.log(
        `JP newest page ${pages}: ${pageItems.length} items, +${fresh.length} new (found ${foundNew}/${expectNew || "?"})`
      );
      if (!pageItems.length || fresh.length === 0) break;
      if (expectNew > 0 && foundNew >= expectNew) break;
      pageNum += 1;
      if (lastPage != null && pageNum > lastPage) break;
      if (DELAY_MS_BETWEEN_BATCHES > 0) await sleep(DELAY_MS_BETWEEN_BATCHES);
    }
  } finally {
    await browser.close().catch(() => {});
  }
  console.log(`✅ JP newest-titles fetch: pages=${pages} items=${items.length} new=${foundNew}`);
  return { items, pages, foundNew };
}

// ======================= Merge + enrichment =======================
function mergeJpRows(priorRows, fetchedRows, now) {
  const inBase = new Map();
  for (const row of fetchedRows) {
    const nsuid = String(row?.nsuid_jp || row?.nsuid || "");
    if (nsuid) inBase.set(nsuid, row);
  }
  const existingById = new Map();
  for (const row of priorRows) {
    const nsuid = row?.nsuid_jp ? String(row.nsuid_jp) : row?.nsuid ? String(row.nsuid) : null;
    if (nsuid) existingById.set(nsuid, row);
  }

  const unionIds = new Set([...inBase.keys(), ...existingById.keys()]);
  const working = [];
  for (const id of unionIds) {
    const base = inBase.get(id) || {};
    const prior = existingById.get(id) || {};
    const merged = { ...prior };

    if (isNonEmpty(base.title)) merged.title = base.title;
    if (isNonEmpty(base.url)) merged.url = base.url;
    if (isNonEmpty(base.urlKey)) merged.urlKey = base.urlKey;
    merged.platform = pick(base.platform, merged.platform);
    merged.genres =
      Array.isArray(base.genres) && base.genres.length
        ? base.genres
        : Array.isArray(merged.genres)
          ? merged.genres
          : [];
    merged.releaseDate = pick(base.releaseDate, merged.releaseDate);
    merged.imageSquare = pick(base.imageSquare, merged.imageSquare);
    merged.imageKey = pick(base.imageKey, merged.imageKey);
    merged.publisher = pick(base.publisher, merged.publisher);
    merged.dlcType = pick(base.dlcType, merged.dlcType);
    merged.playerCount = pick(base.playerCount, merged.playerCount);
    merged.nsuid_jp = pick(base.nsuid_jp, merged.nsuid_jp) || pick(base.nsuid, merged.nsuid);
    merged.productCode_jp = pick(base.productCode_jp, merged.productCode_jp);
    if (base.jp_on_sale != null) merged.jp_on_sale = base.jp_on_sale;
    else if (merged.jp_on_sale == null && inBase.has(id)) merged.jp_on_sale = false;
    if (isNonEmpty(base.supportLanguage) && !merged.supportLanguage) {
      merged.supportLanguage = base.supportLanguage;
    }
    // Legacy JP treated active_in_base as sticky: the append-only base kept
    // previously-seen games active across runs. Preserve that here.
    merged.active_in_base = inBase.has(id) || prior.active_in_base === true;
    merged.first_seen_at = merged.first_seen_at || prior.first_seen_at || now;
    if (merged.active_in_base) merged.last_seen_at = now;
    else merged.last_seen_at = merged.last_seen_at || now;
    working.push(merged);
  }
  return { working, currentNsuids: new Set(inBase.keys()) };
}

function jpEnrichCandidates(working, force = false) {
  return working.filter((row) => {
    if (!row.active_in_base) return false;
    // Skip rows explicitly known to be not on sale (all-catalog backfill rows).
    if (row.jp_on_sale === false) return false;
    const nsuid = String(row.nsuid_jp || row.nsuid || "");
    if (!/^D/i.test(nsuid)) return false;
    if (!force && typeof row.productCode_jp === "string" && row.productCode_jp.trim() !== "") {
      if (String(row.platform || "") !== "") return false;
      return true;
    }
    return true;
  });
}

// Active JP rows that have never been enriched (no product code yet) — e.g.
// rows added by an all-catalog backfill. Their language flag gates JP pricing,
// so they need metadata even when not on sale.
function jpMetadataCandidates(working) {
  return working.filter((row) => {
    if (!row.active_in_base) return false;
    const nsuid = String(row.nsuid_jp || row.nsuid || "");
    if (!/^D/i.test(nsuid)) return false;
    return !(typeof row.productCode_jp === "string" && row.productCode_jp.trim() !== "");
  });
}

async function fetchJpItemHtml(nsuid, retries = RETRIES) {
  const url = buildItemUrl(nsuid);
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt++) {
    try {
      const res = await fetchJsonWithTimeout(url, {
        method: "GET",
        headers: {
          accept: "text/html,application/xhtml+xml",
          "accept-language": "ja,en;q=0.9",
          "user-agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36",
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (error) {
      lastError = error;
      if (attempt < retries - 1) {
        await sleep(600 * (attempt + 1) + Math.floor(Math.random() * 400));
      }
    }
  }
  throw lastError || new Error(`Failed to fetch ${url}`);
}

// Fill product code + English-language flag for rows that still lack them.
// The item page embeds its product JSON server-side, so plain HTTP is enough
// and much faster than a browser pass.
async function enrichJpMetadata(working, { concurrency = CONCURRENCY_DEFAULT, onProgress } = {}) {
  const toProcess = jpMetadataCandidates(working);
  const idxById = new Map();
  for (let i = 0; i < working.length; i++) {
    const id = String(working[i].nsuid_jp || working[i].nsuid || "");
    if (id) idxById.set(id, i);
  }

  let processed = 0;
  let updated = 0;
  let failed = 0;

  if (toProcess.length) {
    console.log(`▶️ JP metadata backfill: ${toProcess.length} row(s) without a product code`);
  }

  await pool(toProcess, Math.max(1, concurrency), async (row) => {
    const nsuid = String(row.nsuid_jp || row.nsuid || "");
    try {
      await sleep(REQUEST_DELAY_MS + Math.floor(Math.random() * 400));
      const html = await fetchJpItemHtml(nsuid);
      const { productCode, english, platform } = extractJPFromHtml(html);
      const index = idxById.get(nsuid);
      if (index != null && productCode) {
        working[index].productCode_jp = productCode;
        if (english && !working[index].supportLanguage) {
          working[index].supportLanguage = "en";
        }
        if (!isNonEmpty(working[index].platform) && platform) {
          working[index].platform = platform;
        }
        working[index].last_checked_at = new Date().toISOString();
        updated++;
      } else {
        failed++;
      }
    } catch (error) {
      failed++;
      console.warn(`❌ JP metadata ${nsuid} → ${error.message}`);
    } finally {
      processed++;
      if (onProgress && (processed % 50 === 0 || processed === toProcess.length)) onProgress();
    }
  });

  return { candidates: toProcess.length, processed, updated, failed };
}

async function enrichJpProducts(working, { folder, force = false, concurrency = CONCURRENCY_DEFAULT, onProgress } = {}) {
  const toProcess = jpEnrichCandidates(working, force);
  const idxById = new Map();
  for (let i = 0; i < working.length; i++) {
    const id = String(working[i].nsuid_jp || working[i].nsuid || "");
    if (id) idxById.set(id, i);
  }

  let processed = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;

  const browser = await createBrowser();
  const context = await createContext(browser);
  try {
    await pool(toProcess, Math.max(1, concurrency), async (row) => {
      const nsuid = String(row.nsuid_jp || row.nsuid || "");
      const needPlatform = String(row.platform || "") === "";
      const haveCode =
        typeof row.productCode_jp === "string" && row.productCode_jp.trim() !== "";

      if (!force && haveCode && !needPlatform) {
        skipped++;
        processed++;
        return;
      }

      const url = buildItemUrl(nsuid);
      try {
        await sleep(REQUEST_DELAY_MS + Math.floor(Math.random() * 600));
        const html = await safeGetWithPage(context, url);
        const { productCode, english, platform } = extractJPFromHtml(html);
        const index = idxById.get(nsuid);
        if (index != null) {
          if (productCode) {
            working[index].productCode_jp = productCode;
            if (english && !working[index].supportLanguage) {
              working[index].supportLanguage = "en";
            }
            updated++;
            console.log(`✅ ${nsuid} → ${productCode}${english ? " (en)" : ""}${platform ? ` [${platform}]` : ""}`);
          } else if (!(needPlatform && platform)) {
            if (folder) {
              const debugDir = path.join(folder, "debug_html_jp");
              fs.mkdirSync(debugDir, { recursive: true });
              fs.writeFileSync(path.join(debugDir, `${nsuid}.html`), html);
            }
            console.warn(`⚠️ No productCode_jp found for ${nsuid} (${url}). Saved HTML.`);
            failed++;
          }
          if (String(working[index].platform || "") === "" && platform) {
            working[index].platform = platform;
          }
          working[index].last_checked_at = new Date().toISOString();
        }
      } catch (error) {
        failed++;
        console.warn(`❌ Failed ${nsuid} → ${error.message}`);
      } finally {
        processed++;
        if (onProgress && (processed % 50 === 0 || processed === toProcess.length)) onProgress();
      }
    });
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }

  return { candidates: toProcess.length, processed, updated, skipped, failed };
}

async function run({
  folder = ROOT,
  started = new Date().toISOString(),
  force = false,
  concurrency = CONCURRENCY_DEFAULT,
  all = false,
  newest = false,
  maxPages = JP_NEW_MAX_PAGES,
  expectNew = 0,
  enrich,
} = {}) {
  const doEnrich = enrich == null ? !all && !newest : enrich;
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "jp");
    let items;
    let partial = false;
    if (newest) {
      const knownNsuids = new Set(
        prior
          .map((row) => String(row.nsuid_jp || row.nsuid || ""))
          .filter(Boolean)
      );
      const delta = await fetchJpNewItems({ knownNsuids, maxPages, expectNew });
      items = delta.items;
      partial = true;
      if (expectNew > 0 && delta.foundNew === 0) {
        console.warn(
          `⚠️ JP newest-titles pass found nothing new (probe delta ${expectNew}); falling back to the full catalog scan`
        );
        items = (await fetchJpSaleItems({ all: true })).items;
        partial = false;
      }
    } else {
      items = (await fetchJpSaleItems({ all })).items;
    }
    const { working, currentNsuids } = mergeJpRows(prior, items, started);
    console.log(`JP union=${working.length} active=${currentNsuids.size}${partial ? " (partial)" : ""}`);
    let stats = { candidates: 0, processed: 0, updated: 0, skipped: 0, failed: 0 };
    // Always fill metadata for rows missing a product code (including non-sale
    // rows from an all-catalog backfill): their language flag gates JP pricing.
    const metaStats = await enrichJpMetadata(working, {
      concurrency,
      onProgress: () => catalogDb.updateListingRecords(db, "jp", working),
    });
    if (doEnrich) {
      stats = await enrichJpProducts(working, {
        folder,
        force,
        concurrency,
        onProgress: () => catalogDb.updateListingRecords(db, "jp", working),
      });
    } else {
      console.log("⏭️ Skipping JP product-code enrichment (all-catalog backfill; pass --enrich to force)");
    }
    const result = catalogDb.saveRegionSnapshot(db, "jp", working, {
      started,
      generated: started,
      currentNsuids,
      partial,
    });
    console.log(
      `✅ JP master=${result.saved} current=${result.freshSaved} candidates=${stats.candidates} ` +
        `updated=${stats.updated} skipped=${stats.skipped} failed=${stats.failed} ` +
        `meta=${metaStats.candidates}/${metaStats.updated}/${metaStats.failed}`
    );
    return { ...result, active: currentNsuids.size, partial, ...stats, meta: metaStats };
  } finally {
    close(db);
  }
}

// Fill product code + language metadata for active JP rows missing it,
// without refetching the listing (e.g. a one-off backfill).
async function backfillMetadata({ folder = ROOT, concurrency = CONCURRENCY_DEFAULT } = {}) {
  const db = catalogDb.openCatalog(folder);
  try {
    const working = catalogDb.getRegionRecords(db, "jp");
    const stats = await enrichJpMetadata(working, {
      concurrency,
      onProgress: () => catalogDb.updateListingRecords(db, "jp", working),
    });
    catalogDb.updateListingRecords(db, "jp", working);
    console.log(
      `✅ JP metadata backfill: candidates=${stats.candidates} updated=${stats.updated} failed=${stats.failed}`
    );
    return stats;
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  const folder = args.folder ? path.resolve(args.folder) : ROOT;
  const task = args["backfill-metadata"] ? backfillMetadata : run;
  const options = args["backfill-metadata"]
    ? { folder, concurrency: args.concurrency ? Number(args.concurrency) : CONCURRENCY_DEFAULT }
    : {
        folder,
        force: Boolean(args.force),
        concurrency: args.concurrency ? Number(args.concurrency) : CONCURRENCY_DEFAULT,
        all: Boolean(args.all),
        newest: Boolean(args.new),
        maxPages: args["max-pages"] ? Number(args["max-pages"]) : JP_NEW_MAX_PAGES,
        expectNew: args["expect-new"] ? Number(args["expect-new"]) : 0,
        enrich: args.enrich ? true : undefined,
      };
  task(options).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  mapApiProduct,
  dedupeByIdOrFallback,
  extractJPFromHtml,
  buildApiUrl,
  extractPageMeta,
  mergeJpRows,
  jpEnrichCandidates,
  jpMetadataCandidates,
  enrichJpMetadata,
  fetchJpSaleItems,
  fetchJpNewItems,
  enrichJpProducts,
  run,
};
