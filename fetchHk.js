#!/usr/bin/env node
/**
 * HK eShop fetcher + single-pass enrichment writing to catalog.sqlite.
 * Combines switch-games/fetch_hk.js and fetchProductCodesHK.js.
 */

const https = require("https");
const path = require("path");
const { URL } = require("url");
const { chromium } = require("playwright");
const { ROOT, close } = require("./db");
const catalogDb = require("./catalogDb");
const {
  sleep,
  jitter,
  isNonEmpty,
  pick,
  pickCode,
  pickSupportLanguage,
  mapWithConcurrency,
  parseArgs,
} = require("./scrapeUtils");

const SOURCES = [
  {
    name: "download-code-sale",
    baseUrl:
      "https://store.nintendo.com.hk/download-code/sale?product_list_dir=desc&product_list_order=release_date&supported_languages=257",
    maxPages: 3,
  },
  {
    name: "digital-games-current-offers",
    baseUrl: "https://store.nintendo.com.hk/digital-games/current-offers",
    maxPages: 1,
  },
];

const PAGE_DELAY_MS = 350;
const NAV_TIMEOUT_MS = 30000;
const WAIT_AFTER_LOAD_MS = 1500;

const CONFIG = {
  concurrency: 2,
  baseDelayMs: 900,
  retries: 2,
  rps: 0.8,
  cooldownEvery: 40,
  cooldownMsRange: [45000, 90000],
  requestTimeoutMs: 20000,
};

const HK_HOST = "store.nintendo.com.hk";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const REFERERS = [
  "https://store.nintendo.com.hk/",
  "https://store.nintendo.com.hk/nintendo-switch.html",
  "https://store.nintendo.com.hk/games.html",
  "https://store.nintendo.com.hk/console.html",
  "https://store.nintendo.com.hk/accessories.html",
];
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30000,
  maxSockets: Math.max(4, CONFIG.concurrency * 2),
  scheduling: "lifo",
});

const randomReferer = () => REFERERS[Math.floor(Math.random() * REFERERS.length)];

class Limiter {
  constructor({ ratePerSec = 0.8, burst = 2 } = {}) {
    this.tokens = burst;
    this.burst = burst;
    this.rate = ratePerSec;
    this.timer = setInterval(() => {
      this.tokens = Math.min(this.burst, this.tokens + this.rate);
    }, 1000);
    this.timer.unref();
  }
  async take() {
    while (this.tokens < 1) await sleep(120 + Math.random() * 180);
    this.tokens -= 1;
  }
}

// ---------- Listing fetch (Playwright) ----------
function extractNsuid(href) {
  if (!href) return null;
  const url = href.startsWith("http") ? href : `https:${href}`;
  let match = url.match(/\/(?:titles|bundles)\/(\d{10,})/);
  if (match) return match[1];
  match = url.match(/store\.nintendo\.com\.hk\/(\d{10,})(?:[/?#]|$)/);
  if (match) return match[1];
  return null;
}

function platformKeyFromName(name) {
  if (name === "Nintendo Switch") return "switch";
  if (name === "Nintendo Switch 2") return "switch-2";
  return String(name || "Nintendo Switch").toLowerCase().replace(/\s+/g, "-");
}

function buildPageUrl(base, page) {
  const url = new URL(base);
  if (page > 1) url.searchParams.set("p", String(page));
  else url.searchParams.delete("p");
  return url.toString();
}

function slugifyTitle(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function mapItemToSchema(item) {
  const platformName = "Nintendo Switch";
  const slug = slugifyTitle(item.title);
  const urlKey = slug ? `${slug}-${platformKeyFromName(platformName)}` : "";
  return {
    title: item.title || "",
    nsuid_hk: item.nsuid || "",
    url: item.url || "",
    urlKey,
    platform: "",
    genres: [],
    releaseDate: "",
    imageSquare: "",
    imageKey: "",
    publisher: "",
    dlcType: "",
    playerCount: "",
  };
}

async function createBrowser() {
  return chromium.launch({ headless: true });
}

async function createContext(browser) {
  const context = await browser.newContext({
    userAgent: UA,
    locale: "zh-HK",
    extraHTTPHeaders: {
      "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
    },
  });
  await context.route("**/*", async (route) => {
    const type = route.request().resourceType();
    if (type === "image" || type === "media" || type === "font") return route.abort();
    return route.continue();
  });
  return context;
}

async function scrapePage(context, sourceName, url) {
  const page = await context.newPage();
  try {
    console.log(`🌏 [${sourceName}] Opening: ${url}`);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
    await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
    await page.waitForSelector(".products .product-item", { timeout: 10000 }).catch(() => {});
    await page.waitForTimeout(WAIT_AFTER_LOAD_MS);

    const extractItems = async () =>
      page.evaluate(() => {
        const normalize = (value) => String(value || "").trim().replace(/\s+/g, " ");
        const cards = [...document.querySelectorAll(".products .product-item")];
        const out = [];
        for (const card of cards) {
          const titleLink = card.querySelector("a.product-item-link");
          const photoLink = card.querySelector("a.product.photo.product-item-photo");
          const ecLink = card.querySelector(
            'a[href*="ec.nintendo.com"][href*="/titles/"], a[href*="ec.nintendo.com"][href*="/bundles/"]'
          );
          const primaryLink = titleLink || photoLink || ecLink;
          const href =
            primaryLink?.getAttribute("href") ||
            photoLink?.getAttribute("href") ||
            titleLink?.getAttribute("href") ||
            ecLink?.getAttribute("href") ||
            "";
          if (!href) continue;
          const title =
            normalize(titleLink?.textContent) ||
            normalize(card.querySelector("img[alt]")?.getAttribute("alt")) ||
            normalize(primaryLink?.getAttribute("title")) ||
            "";
          const fullHref = href.startsWith("http")
            ? href
            : href.startsWith("//")
              ? `https:${href}`
              : `https://store.nintendo.com.hk${href.startsWith("/") ? "" : "/"}${href}`;
          out.push({ title, href: fullHref });
        }
        return out;
      });

    let items;
    try {
      items = await extractItems();
    } catch (error) {
      if (String(error.message || error).includes("Execution context was destroyed")) {
        await page.waitForLoadState("networkidle", { timeout: 10000 }).catch(() => {});
        await page.waitForTimeout(1000);
        items = await extractItems();
      } else {
        throw error;
      }
    }

    const mapped = [];
    const seen = new Set();
    for (const item of items) {
      const nsuid = extractNsuid(item.href);
      if (!nsuid || seen.has(nsuid)) continue;
      seen.add(nsuid);
      mapped.push({ title: item.title || "", nsuid, url: item.href || "", source: sourceName });
    }
    return mapped;
  } finally {
    await page.close().catch(() => {});
  }
}

async function fetchFromSource(context, source) {
  const collected = [];
  const seen = new Set();
  for (let pageNum = 1; pageNum <= source.maxPages; pageNum++) {
    try {
      const url = buildPageUrl(source.baseUrl, pageNum);
      const items = await scrapePage(context, source.name, url);
      if (!items.length) {
        console.log(`⏹️ [${source.name}] No items found on page ${pageNum}.`);
        break;
      }
      const fresh = items.filter((item) => !seen.has(item.nsuid));
      console.log(`📦 [${source.name}] Page ${pageNum}: total=${items.length}, new=${fresh.length}`);
      for (const item of fresh) {
        collected.push(item);
        seen.add(item.nsuid);
      }
      if (!fresh.length) break;
      await sleep(PAGE_DELAY_MS);
    } catch (error) {
      console.warn(`⚠️ [${source.name}] Page failed: ${error.message || error}. Continuing...`);
      await sleep(1000);
    }
  }
  return collected;
}

async function fetchHkSaleItems() {
  console.log("▶️ Starting HK games fetch...");
  const browser = await createBrowser();
  const context = await createContext(browser);
  try {
    const allItems = [];
    const globalSeen = new Set();
    for (const source of SOURCES) {
      const items = await fetchFromSource(context, source);
      for (const item of items) {
        if (globalSeen.has(item.nsuid)) continue;
        globalSeen.add(item.nsuid);
        allItems.push(item);
      }
    }
    console.log(`▶️ Completed HK games fetch. Total unique: ${allItems.length}`);
    return allItems.map(mapItemToSchema);
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// ---------- Enrichment HTTP ----------
function extractHACAnywhere(text) {
  if (!text) return null;
  const match = String(text).match(/\bHAC[0-9A-Z\-]{4,}\b/i);
  return match ? match[0].toUpperCase() : null;
}

function extractProductCodeFromHtml(html) {
  {
    const match = html.match(/<meta[^>]+itemprop=["']sku["'][^>]+content=["']([^"']+)["']/i);
    if (match && match[1]) return match[1].trim();
  }
  {
    const match = html.match(/itemprop=["']sku["'][^>]*>\s*([^<>\s][^<]*)\s*</i);
    if (match && match[1]) return match[1].trim();
  }
  {
    const match = html.match(
      /class=["'][^"']*\bproduct\b[^"']*\battribute\b[^"']*\bsku\b[^"']*["'][\s\S]*?class=["'][^"']*\bvalue\b[^"']*["'][^>]*>\s*([^<>\s][^<]*)\s*</i
    );
    if (match && match[1]) return match[1].trim();
  }
  {
    const match = html.match(/>\s*SKU\s*<\/h2>[\s\S]*?([A-Z0-9\-\_]{4,})/i);
    if (match && match[1]) return match[1].trim();
  }
  return extractHACAnywhere(html);
}

function extractPlatformFromHtml(html) {
  const block = html.match(
    /<div[^>]*class=["'][^"']*\bproduct-attribute\b[^"']*\blabel_platform_attr\b[^"']*["'][\s\S]*?<div[^>]*class=["'][^"']*\bproduct-attribute-val\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
  );
  if (block && block[1]) {
    const raw = block[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (/Nintendo Switch 2/i.test(raw)) return "Nintendo Switch 2";
    if (/Nintendo Switch/i.test(raw)) return "Nintendo Switch";
  }
  if (/Nintendo Switch 2/i.test(html)) return "Nintendo Switch 2";
  if (/Nintendo Switch/i.test(html)) return "Nintendo Switch";
  return null;
}

function extractSupportedLanguagesText(html) {
  const block =
    html.match(
      /<div[^>]*class=["'][^"']*\bproduct-attribute\b[^"']*\blabel_supported_languages_attr\b[^"']*["'][\s\S]*?<div[^>]*class=["'][^"']*\bproduct-attribute-val\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
    ) ||
    html.match(
      /supported[_\- ]languages[\s\S]*?class=["'][^"']*\bproduct-attribute-val\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i
    );
  if (block && block[1]) {
    return block[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || null;
  }
  const near = html.match(
    /(語言|语言|支援語言|支援语言|Supported\s*Languages?)[:：]?\s*([\s\S]{0,240})<\/(div|li|p|td)>/i
  );
  if (near) return near[0].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() || null;
  return null;
}

function textHasEnglishLanguageHK(text) {
  if (!text) return false;
  return /\benglish\b/i.test(text) || /英文|英語|英语/.test(text) || /\ben\b(?![a-z])/i.test(text);
}

async function enrichHkProducts(working, { onProgress } = {}) {
  const limiter = new Limiter({ ratePerSec: Math.max(0.2, CONFIG.rps || 0.8), burst: 2 });
  const cookieJar = new Map();
  const stats = { totalAttempts: 0 };

  function setCookiesFrom(res) {
    const set = res.headers["set-cookie"];
    if (!set) return;
    for (const line of Array.isArray(set) ? set : [set]) {
      const match = /^([^=;,\s]+)=([^;]*)/.exec(line);
      if (match) cookieJar.set(match[1], match[2]);
    }
  }
  function getCookieHeader() {
    return cookieJar.size
      ? [...cookieJar.entries()].map(([key, value]) => `${key}=${value}`).join("; ")
      : undefined;
  }
  function makeHeaders(extra = {}) {
    const headers = {
      "User-Agent": UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "zh-HK,zh;q=0.9,en;q=0.8",
      "Cache-Control": "no-cache",
      Pragma: "no-cache",
      "Upgrade-Insecure-Requests": "1",
      Referer: "https://store.nintendo.com.hk/",
    };
    const cookie = getCookieHeader();
    if (cookie) headers.Cookie = cookie;
    return Object.assign(headers, extra);
  }
  async function warmup() {
    await new Promise((resolve, reject) => {
      const req = https
        .get(`https://${HK_HOST}/`, { headers: makeHeaders(), agent: httpsAgent }, (res) => {
          setCookiesFrom(res);
          res.on("data", () => {});
          res.on("end", resolve);
        })
        .on("error", reject);
      req.setTimeout(CONFIG.requestTimeoutMs, () =>
        req.destroy(new Error(`Warmup timeout ${CONFIG.requestTimeoutMs}ms`))
      );
    });
  }
  async function maybeCooldownAndRefresh() {
    if (stats.totalAttempts > 0 && stats.totalAttempts % CONFIG.cooldownEvery === 0) {
      const [a, b] = CONFIG.cooldownMsRange;
      const wait = Math.floor(Math.random() * (b - a)) + a;
      console.log(`[cooldown] Sleeping ${wait}ms & refreshing cookies…`);
      await sleep(wait);
      await warmup();
    }
  }
  async function fetchText(url, attempt = 1, maxAttempts = 2, maxRedirects = 5, headers = makeHeaders()) {
    await limiter.take();
    return new Promise((resolve, reject) => {
      const req = https.get(url, { headers, agent: httpsAgent }, (res) => {
        setCookiesFrom(res);
        const code = res.statusCode || 0;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(code) && loc && maxRedirects > 0) {
          res.resume();
          const nextUrl = /^https?:\/\//i.test(loc) ? loc : new URL(loc, url).toString();
          return resolve(fetchText(nextUrl, attempt, maxAttempts, maxRedirects - 1, headers));
        }
        let html = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (html += chunk));
        res.on("end", async () => {
          const looksDenied = /Access Denied|Reference #[0-9a-f]+/i.test(html);
          if ((code === 403 || code === 503 || looksDenied) && attempt < maxAttempts) {
            const back = attempt + 1 < maxAttempts ? jitter(1500 * attempt) : jitter(45000, 0.5);
            await sleep(back);
            try {
              await maybeCooldownAndRefresh();
            } catch {
              // Ignore warmup failures.
            }
            return resolve(
              fetchText(url, attempt + 1, maxAttempts, maxRedirects, makeHeaders({ Referer: randomReferer() }))
            );
          }
          if (code >= 400) {
            const error = new Error(`HTTP ${code} :: ${url}`);
            error.status = code;
            return reject(error);
          }
          resolve({ html, status: code });
        });
      });
      req.setTimeout(CONFIG.requestTimeoutMs, () =>
        req.destroy(new Error(`Timeout ${CONFIG.requestTimeoutMs}ms :: ${url}`))
      );
      req.on("error", reject);
    });
  }

  async function getAllDetailsForNsuid(nsuid) {
    const url = `https://${HK_HOST}/${encodeURIComponent(nsuid)}`;
    let lastErr = null;
    for (let attempt = 0; attempt <= Math.max(1, CONFIG.retries); attempt++) {
      try {
        await sleep(jitter(120 + attempt * 40, 0.7));
        stats.totalAttempts++;
        const headers = makeHeaders({ Referer: randomReferer() });
        const { html } = await fetchText(url, 1, 3, 5, headers);
        const code = extractProductCodeFromHtml(html);
        const platform = extractPlatformFromHtml(html);
        const langTxt = extractSupportedLanguagesText(html);
        const hasEN = textHasEnglishLanguageHK(langTxt || "");
        return {
          nsuid,
          url,
          productCode: code ?? null,
          platform: platform ?? null,
          supportLanguage: hasEN ? "en" : "",
          result: "OK",
        };
      } catch (error) {
        lastErr = error;
        if (error && /HTTP 404/.test(String(error))) {
          return { nsuid, url, productCode: "", platform: null, supportLanguage: null, result: "NOT_FOUND" };
        }
        await sleep(Math.min(20000, 1500 * 2 ** attempt) + Math.floor(Math.random() * 500));
      }
    }
    return {
      nsuid,
      url: `https://${HK_HOST}/${encodeURIComponent(nsuid)}`,
      productCode: null,
      platform: null,
      supportLanguage: null,
      result: "ERROR",
      error: String(lastErr),
    };
  }

  await warmup();

  const idxByNsuid = new Map();
  for (let i = 0; i < working.length; i++) {
    const id = String(working[i].nsuid_hk || working[i].nsuid || working[i].nsuid_txt || "");
    if (id) idxByNsuid.set(id, i);
  }

  const toProcess = working.filter((game) => {
    if (!game.active_in_base) return false;
    const id = game && (game.nsuid_hk || game.nsuid || game.nsuid_txt);
    if (!id) return false;
    const code = game.productCode_hk;
    const codeMissing = !(typeof code === "string" && code.trim() !== "") && code !== "";
    const platformMissing = !game.platform || String(game.platform).trim() === "";
    const langUnset = game.supportLanguage === undefined || game.supportLanguage === null;
    if (code === "") return false;
    return codeMissing || platformMissing || langUnset;
  });

  console.log(`[store.hk MASTER] union=${working.length} toProcess=${toProcess.length}`);
  let done = 0;
  let foundCode = 0;
  let noCode = 0;
  let errors = 0;

  await mapWithConcurrency(
    toProcess,
    Math.max(1, CONFIG.concurrency),
    async (game) => {
      const nsuid = String(game.nsuid_hk || game.nsuid || game.nsuid_txt);
      const res = await getAllDetailsForNsuid(nsuid);
      const index = idxByNsuid.get(nsuid);
      if (index != null) {
        const row = working[index];
        if (res.result === "NOT_FOUND") {
          row.productCode_hk = "";
          noCode++;
          console.log(`[MISS] ${nsuid} → "" (404/Not found)`);
        } else if (res.result === "OK") {
          if (res.productCode) {
            if (!row.productCode_hk || row.productCode_hk == null) {
              row.productCode_hk = res.productCode;
              foundCode++;
              console.log(`[OK] ${nsuid} → ${res.productCode}`);
            }
          } else if (row.productCode_hk == null) {
            row.productCode_hk = null;
          }
          if (!row.platform && res.platform) {
            row.platform = res.platform;
            console.log(`[PLATFORM] ${nsuid} → ${res.platform}`);
          }
          const codeNow = row.productCode_hk || res.productCode;
          const hasCodeNow = typeof codeNow === "string" && codeNow.trim() !== "";
          if ((row.supportLanguage === undefined || row.supportLanguage === null) && hasCodeNow) {
            if (res.supportLanguage === "en") row.supportLanguage = "en";
            else if (res.supportLanguage === "") row.supportLanguage = "";
          }
        } else {
          errors++;
          console.warn(`[WARN] ${nsuid} → (error: ${res.error || res.result})`);
        }
        row.last_checked_at = new Date().toISOString();
        done++;
        if ((done % 10 === 0 || done === toProcess.length) && onProgress) onProgress();
      }
    },
    CONFIG.baseDelayMs
  );
  return { candidates: toProcess.length, done, foundCode, noCode, errors };
}

// ---------- Merge ----------
function mergeHkRows(priorRows, fetchedRows, now) {
  const inBase = new Map();
  for (const row of fetchedRows) {
    const id = String(row.nsuid_hk || row.nsuid || row.nsuid_txt || "");
    if (id) inBase.set(id, row);
  }
  const byNsuid = new Map();
  for (const row of priorRows) {
    const id = String((row && (row.nsuid_hk || row.nsuid || row.nsuid_txt)) || "");
    if (id) byNsuid.set(id, row);
  }

  const unionIds = new Set([...inBase.keys(), ...byNsuid.keys()]);
  const working = [];
  for (const id of unionIds) {
    const base = inBase.get(id) || {};
    const prior = byNsuid.get(id) || {};
    const merged = { ...prior };

    if (isNonEmpty(base.title)) merged.title = base.title;
    if (isNonEmpty(base.url)) merged.url = base.url;

    merged.nsuid_hk = pick(
      base.nsuid_hk,
      pick(merged.nsuid_hk, base.nsuid || base.nsuid_txt || prior.nsuid || prior.nsuid_txt)
    );
    // Legacy HK treated active_in_base as sticky: the append-only base kept
    // previously-seen games active across runs. Preserve that here.
    merged.active_in_base = inBase.has(id) || prior.active_in_base === true;
    merged.first_seen_at = merged.first_seen_at || prior.first_seen_at || now;
    merged.last_seen_at = merged.active_in_base ? now : merged.last_seen_at || now;

    merged.productCode_hk = isNonEmpty(merged.productCode_hk)
      ? merged.productCode_hk
      : pickCode(base.productCode_hk, merged.productCode_hk);
    merged.platform = isNonEmpty(merged.platform)
      ? merged.platform
      : pick(base.platform, merged.platform);
    merged.supportLanguage =
      isNonEmpty(merged.supportLanguage) || merged.supportLanguage === ""
        ? merged.supportLanguage
        : pickSupportLanguage(base.supportLanguage, merged.supportLanguage);
    merged.urlKey = isNonEmpty(merged.urlKey)
      ? merged.urlKey
      : pick(base.urlKey, merged.urlKey);

    merged.releaseDate = pick(base.releaseDate, merged.releaseDate);
    merged.publisher = pick(base.publisher, merged.publisher);
    merged.imageSquare = pick(base.imageSquare, merged.imageSquare);
    merged.imageKey = pick(base.imageKey, merged.imageKey);
    merged.dlcType = pick(base.dlcType, merged.dlcType);
    merged.playerCount = pick(base.playerCount, merged.playerCount);
    merged.genres =
      Array.isArray(base.genres) && base.genres.length
        ? base.genres
        : Array.isArray(merged.genres)
          ? merged.genres
          : [];

    working.push(merged);
  }
  return { working, currentNsuids: new Set(inBase.keys()) };
}

async function run({ folder = ROOT, started = new Date().toISOString() } = {}) {
  const fetched = await fetchHkSaleItems();
  const db = catalogDb.openCatalog(folder);
  try {
    const prior = catalogDb.getRegionRecords(db, "hk");
    const { working, currentNsuids } = mergeHkRows(prior, fetched, started);
    const stats = await enrichHkProducts(working, {
      onProgress: () => catalogDb.updateListingRecords(db, "hk", working),
    });
    const result = catalogDb.saveRegionSnapshot(db, "hk", working, {
      started,
      generated: started,
      currentNsuids,
    });
    console.log(
      `✅ HK master=${result.saved} current=${result.freshSaved} candidates=${stats.candidates} ` +
        `foundCode=${stats.foundCode} noCode=${stats.noCode} errors=${stats.errors}`
    );
    return { ...result, active: currentNsuids.size, ...stats };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  run({ folder: args.folder ? path.resolve(args.folder) : ROOT }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = {
  fetchHkSaleItems,
  mergeHkRows,
  mapItemToSchema,
  extractProductCodeFromHtml,
  extractPlatformFromHtml,
  extractSupportedLanguagesText,
  textHasEnglishLanguageHK,
  extractNsuid,
  run,
};
