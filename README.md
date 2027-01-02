# switch-catalog

Nintendo eShop sale catalog collector with durable SQLite state, encrypted backups, and static gzipped website data. Built to mirror `steam-catalog` while staying in JavaScript.

## Status

This repository contains the state foundation, scrapers, merge, pricing, lowest tracking, reference/popularity writers, and static website build/export:

- SQLite schemas and helpers (`db.js`, `schema.js`, `*Db.js`, `slug.js`)
- Encrypted backup/restore (`catalogState.js`)
- One-time legacy migration (`migration/seedFromLegacy.js`, `verifyLegacySeed.js`, `verifyMerge.js`)
- Region scrapers writing `catalog.sqlite` (`fetchUs.js`, `fetchEu.js`, `fetchJp.js`, `fetchHk.js`, `fetchPh.js`)
- Merge port (`mergeCatalog.js`, verified identical to legacy `merged_enriched.json`)
- Price fetching (`getPrices.js` → `prices.sqlite` cache + offer history)
- Lowest-price/status tracking (`trackLowest.js` → `lowest.sqlite`)
- Reference datasets (`importReference.js` → `hltb.sqlite`, `metacritic.sqlite`)
- GA4 popularity (`popularity.js` → `popularity.sqlite`)
- Website DB build + gzip export + verification (`buildWebsite.js`, `exportSwitch.js`, `verifySwitch.js`)
- Offline tests (`test/`)

The GitHub Actions workflow and the website loader (`src/utils/switchCatalog.js`) are ported in the next phase.

## Requirements

- Node.js 22 or newer (CI uses Node 24)
- `npm ci`
- `better-sqlite3` (prebuilt native module)

## Private state

Ignored by Git in `.switch-catalog/`:

| File | Replaces | Purpose |
|---|---|---|
| `catalog.sqlite` | `data/*_games_enriched*.json` | Per-region master listings, runs, latest-fetch membership (`last_run_id`), checkpoints |
| `games.sqlite` | — | Permanent merged metadata archive with `first_seen`/`last_seen` and `in_latest_run`; identifiers table maps `(region, nsuid)` to `game_key` |
| `prices.sqlite` | `output/merged_enriched_with_prices.json` cache | Current price cache + append-only `offers` history |
| `lowest.sqlite` | `output/lowest_prices.json`, `current_sale_status.json` | All-time lows and per-country current sale statuses |
| `hltb.sqlite` | `hltb.json` | HowLongToBeat playtimes |
| `metacritic.sqlite` | `metacritic_switch.csv` | Metacritic critic scores |
| `popularity.sqlite` | `Popularity` column in `csvjson.json` | GA4 view cache with fetch timestamp |
| `switch.sqlite` | — | Website database built atomically (later phase) |

`games.sqlite` is keyed by normalized slug (`game_key`). Duplicate slugs prefer `active_in_base` rows, with later rows winning ties to match the downstream slug map. Metadata gaps on returning games reuse previously archived values. Identifiers are retained for every match.

## Migration from switch-games

```powershell
node migration/seedFromLegacy.js --source ..\switch-games
node migration/verifyLegacySeed.js --source ..\switch-games
```

`--force` reseeds an existing `.switch-catalog/` folder. The migration:

- stores all five active region masters (`us`, `eu`, `jp`, `hk`, `as`/PH) in original order;
- takes `active_in_base` from the master record (merge source of truth);
- derives latest-fetch membership from rows stamped with the newest `last_seen_at` (the dated `*_current.json` files can be stale);
- copies the current price cache and records one offer observation per active sale;
- seeds lowest prices, current sale statuses, HLTB, Metacritic, and the recent GA popularity cache.

## Scrapers and merge

Each region scraper fetches today's sale listings, merges them with the prior master in `catalog.sqlite`, enriches where needed, and records fresh membership via the run:

```powershell
node fetchEu.js
node fetchPh.js
node fetchUs.js
node fetchJp.js
node fetchHk.js
node mergeCatalog.js
```

To run a single group locally (same groups as the workflow): `node fetchUs.js` for `us`; `node fetchEu.js` for `eu`; `node fetchPh.js`, `node fetchJp.js`, `node fetchHk.js` for `asia`; then `node getPrices.js <all|us|eu|asia>`, `node trackLowest.js`, and `node buildWebsite.js --output output/switch-data`.

- `fetchUs.js`: Algolia deals fetch + product-code enrichment (`--check-url`, `--refresh-nsuid`, `--backfill-genres`). Genres come from Algolia's `gameGenreLabels` (the legacy `genres` field is no longer returned) and are normalized to the site's genre vocabulary; `--backfill-genres` repairs existing US listings that have an empty genre list. The Algolia `productGallery` image entries are stored as `screenshots` (a previous gallery is kept when a fetch returns none).
- `fetchEu.js`: EU search fetch; maps the listing's `product_catalog_description_s` (or `excerpt`) to `description`, which merge carries onto the US-based entry when the US row has none.
- `fetchEu.js`: Nintendo EU search API.
- `fetchJp.js`: JP listing API with Playwright bearer capture + item-page product code/platform/language enrichment (`--force`, `--concurrency`).
- `fetchHk.js`: Playwright listing scrape + single-pass SKU/platform/language enrichment.
- `fetchPh.js`: PH search API (`--include-all-languages`).

`mergeCatalog.js` reads region masters (`as` uses the latest fetch snapshot, matching legacy) and applies the same matching rules as `switch-games/merge_enriched.js`: NSUID/product-code keys k1/k2/k3 with platform equality, loose `urlKey` k4, title fallback, edition disambiguation, manual matches, EU-fallback base rows, and active-PH leftover promotion. It writes `output/merged_enriched.json` and `logs/merge_unmatched.log` and archives metadata into `games.sqlite`.

Active membership matches the legacy pipeline per region:

- **US, JP, HK**: `active_in_base` is sticky — once a game has been seen in a region's scrape it stays active on later runs (legacy kept append-only base files for these regions, so previously fetched games never dropped out).
- **EU**: today's fetch only (legacy `fetch_eu.js` replaced active membership each run).
- **PH/AS**: today's fetch and `sale_flg === "1"` only (legacy `fetch_ph.js`).

Verify the merge port against the legacy file:

```powershell
node mergeCatalog.js --output tmp-check --logs tmp-check --no-archive
node migration/verifyMerge.js --fresh tmp-check/merged_enriched.json
```

## Pricing, lowest prices, reference data, and popularity

```powershell
node getPrices.js all                       # cache-first: fetch only missing rows and on-sale titles
node getPrices.js all --only-missing        # cache-first, narrow: only rows with no regular price (null/missing)
node getPrices.js all --refresh-all         # re-fetch every title (old unscoped behavior)
node trackLowest.js
node importReference.js
node popularity.js                          # uses GCP_SERVICE_ACCOUNT_JSON, GA_SERVICE_ACCOUNT_JSON, or GOOGLE_APPLICATION_CREDENTIALS
```

- `getPrices.js` reads `output/merged_enriched.json` and the previous cache from `prices.sqlite`, reuses cached prices while `sale_end` is active, then replaces the current cache and appends offer observations. Each cached price row records the regional NSUID that produced it; when a merge fix remaps a slug to a different NSUID (e.g. the Fantasy Life Switch 2 Edition / Upgrade Pack EU split), the old row is dropped instead of following the slug and re-fetched for the new NSUID. **Cache-first by default**: a country is only fetched when it has no cached price row yet, or the title is in the latest scraper run's on-sale membership for that region (`catalog.sqlite`), so non-sale regular prices stay cached and no longer get re-fetched on every run. Pre-order responses (`sales_status: "preorder"`) keep their regular/discount prices and status instead of being discarded as non-onsale placeholders; cached pre-order rows are re-checked on cache-first runs so the status flips to `onsale` at release (and legacy rows whose pre-order prices were stored as nulls get re-fetched). `--only-missing` narrows this to rows with no regular price (skipping the on-sale refresh); `--refresh-all` disables the cache short-cut and re-fetches every entry. With `--scope <file>` it only fetches entries whose any regional NSUID is in the scope's `nsuids` list (all applicable countries per group); `--scope` always fetches the scoped titles regardless of cache.
- `trackLowest.js` reads `prices.sqlite` + `lowest.sqlite`, fetches USD→PHP FX rates, applies the `global_php_v5` status rules (including excluded countries and Argentina ARS tax), saves `lowest.sqlite`, and writes `output/current_sale_status.json`.
- `importReference.js` replaces `hltb.sqlite` / `metacritic.sqlite` from `hltb.json` and `metacritic_switch.csv` at the repository root (override with `--hltb` / `--metacritic`), preserving source row order for tie-breaking.
- `popularity.js` fetches GA4 views for Switch game pages (last URL segment) and caches them in `popularity.sqlite` with a fetch timestamp; consumers ignore a cache older than 24 hours.

Delta price scope (probe mode only):

```powershell
node priceScope.js snapshot --regions us,eu --output before.json   # before scrapers
node priceScope.js diff --before before.json --regions us,eu --output scope.json
node getPrices.js all --scope scope.json
```

What it does, in plain terms: the probe only tells us a region's **count** of on-sale titles changed. Before the scraper runs we save the full list of NSUIDs that are currently on sale (the "before" set). After the scraper and merge we build the list again (the "after" set) and keep only the NSUIDs that were not in the before set. Those added NSUIDs are written to `scope.json` and `getPrices.js --scope` fetches prices only for entries whose any regional NSUID is in that list — all applicable countries of each added title, so a game added to a US sale still gets its usual regular prices for the other regions.

Where the sets come from: `us`/`jp`/`hk`/`as` use the `on_sale=1` membership in `catalog.sqlite` (the latest completed scraper run plus any newer `--new` partial run, see `getLatestMembership`); `eu` uses a persisted set in `catalog.sqlite` (`on_sale_sets` table, built from a Solr query with `price_has_discount_b:true`) because the EU scraper keeps the whole catalog marked active. The `before` snapshot reads that stored set — a live query at snapshot time would already include the change that triggered the probe. The stored EU set is refreshed by `priceScope.js remember --regions eu` after scheduled `eu`/`all` refreshes and by `diff` after a probe refresh; until it exists, an EU probe refresh logs a warning and falls back to the normal region-group price fetch.

Safety: the scope only limits which titles get a fresh HTTP price lookup — it never removes data. If the snapshot or diff step fails, the workflow logs a warning and falls back to the normal region-group price fetch. If the diff finds no additions, `getPrices.js` makes no requests and the price cache is still rewritten from previously cached values.

The `diff` step prints each added NSUID with its title in the Actions log, e.g. `added jp: 70010000000035 - Some Game` (up to 100 lines; the full list stays in the scope JSON and is consumed by `getPrices.js`).

## Full-catalog backfill (regular prices for non-sale games)

The normal scrapers only discover sale titles. To populate the data table with **every** title so the website can show regular prices for non-sale games, run the one-off backfill modes (each writes all fetched rows with `active_in_base = true`, while keeping an explicit per-region discount flag so non-sale rows are stored with `on_sale = 0`):

```powershell
node fetchEu.js --all                          # EU Solr, all games/DLC (~32k)
node fetchUs.js --all                          # US Algolia, facet-partitioned full catalog (~36k); add --enrich to fetch product codes
node fetchPh.js --all --include-all-languages   # PH search API, full catalog
node fetchJp.js --all                          # JP search API (bearer), full catalog
node mergeCatalog.js
node getPrices.js all --only-missing           # fetch only missing prices
node trackLowest.js && node importReference.js && node buildWebsite.js --output output/switch-data
```

Notes:

- **EU** already fetched its near-full catalog with `price_has_discount_b:*`; `--all` drops the discount clause and maps Solr's `price_has_discount_b` into `eu_on_sale`.
- **US** Algolia caps pagination at 1,000 hits per query, so `--all` recursively partitions the index with facet filters until each leaf is <=1,000 hits, and maps `price.discounted`/`topLevelFilters` into `us_on_sale`. The normal sale scrape shards the same way by title prefix: any prefix whose `nbHits` exceeds 1,000 is split into its next-letter children (up to 3 characters, `hitsPerPage=1000`, 8 requests in flight), because a single-letter sweep silently keeps only the first 1,000 matches — measured at ~7% of live US deals missed (e.g. `Gerritory`, `Scribblenauts Showdown`, `Skittles`, `Slipstream`). The run logs `requests=` and `truncated leaves=` so a coverage regression is visible.
- **JP** `--all` retires `isSale=true`; backfilled JP rows are stored with `jp_on_sale = 0` until a normal sale scrape marks them discounted.
- **HK** has no full listing; HK titles are linked through the cross-region merge.
- `getPrices.js --only-missing` avoids re-fetching existing regular prices; sale-triggered runs still use `--scope` so newly discounted titles are refreshed. On the workflow, the default cache-first behavior covers this: newly backfilled titles (no cached row) are priced while existing regular prices are reused, and `refresh_prices=true` switches to `--refresh-all`.

### Newest-titles delta (`--new`)

Re-running `--all` for every catalog change rescans everything: EU ~32 pages, US ~642 requests, JP ~915 pages, PH ~92 pages. The probe-driven workflow instead uses `--new`, which reads each region's **newest-first** listing and stops as soon as a page adds nothing new:

```powershell
node fetchEu.js --new                 # EU Solr sort=dates_released_dts desc, 1000/page
node fetchUs.js --new                 # US Algolia replica store_game_en_us_release_des, 200/page (1000-hit cap)
node fetchJp.js --new                 # JP search API c_srule=new-arrival (18/page, needs the bearer)
node fetchEu.js --new --expect-new 21 # probe delta; see the fallback below
node fetchEu.js --new --max-pages 3   # cap the pages walked
```

- A partial run is saved with a `partial` flag on its `runs` row. `latestCompleteRun` ignores partial runs, so the on-sale membership gate (and `currentOnly` views) keep coming from the last full scrape.
- Rows the partial run re-fetched move to that run's id, and the membership gate counts them: `getLatestMembership` takes every row stamped by the latest full run **or any newer partial run** (`last_run_id >= latest complete run`). Those rows were re-checked as on sale by the delta pass, and they are the newest releases — matching the full run's id alone dropped every recent title from the gate (so newly released US sales rendered with an empty `SalePrice`) until the next full scrape.
- Rows that were not re-fetched keep their previous `active_in_base` (EU's merge is partial-aware; US/JP merges are already sticky), so nothing is marked gone.
- `--expect-new N` (the count delta from `probeTotals.js --catalog`) only adds a safety net: when the probe saw growth but `--new` found **nothing** at the top — a back-catalog title listed with an old release date — the fetcher falls back to the full `--all` scan automatically.
- PH exposes no newest-first sort (`sort` only accepts title asc/desc), so PH still uses `--all --include-all-languages`; HK lists a handful of pages already.

## Sale-count probes

```powershell
node probeTotals.js                 # probe eu/us/as/jp/hk, save baseline to catalog.sqlite
node probeTotals.js --skip-browser  # never launch Chromium (JP falls back to its plain HTML request)
node probeTotals.js --no-save       # dry run; do not update the baseline
node probeTotals.js --only eu,us    # limit regions; add --json for machine output
```

`probeTotals.js` checks whether a region's sale set changed without running the scrapers. Each region's cheap sale-only signal is compared against the `probe_totals` table in `catalog.sqlite` (so the baseline travels with the encrypted state):

| Region | Signal | Notes |
|---|---|---|
| `eu` | Solr `response.numFound` with `price_has_discount_b:true`, `rows=0` | `fetchEu.js` still queries `price_has_discount_b:*`, which also matches `false`, so its numFound is the full catalog; the probe uses `:true` |
| `us` | Algolia `nbHits` with the Deals filter, `hitsPerPage=0` | two indices are not queried; one POST |
| `as` | PH API `result.facet_fields.sale_flg` entry `"1"` with `limit=1` | `result.total` is the full PH catalog |
| `jp` | `pagingInfo.totalCount` read from one plain GET of the JP listing page (the page embeds its search state) | ~0.5 s, no browser; Playwright + captured bearer is only a fallback when that request is blocked |
| `hk` | none | HTML listing exposes no count; reported as skipped |

The script prints `changed=... unchanged=... skipped=...` (or a JSON summary) and exits 0 even when totals change; the caller decides whether to dispatch the full refresh.

Every saved probe also appends a row to `probe_history` in `catalog.sqlite` **only when the count actually changed** for a region that already had a baseline (the first observation just seeds `probe_totals`). Each row stores `region`, the new `count`, `previous_count`, `source`, and `checked_at`:

```powershell
node probeTotals.js --history            # newest-first change log
node probeTotals.js --history us         # one region only
node probeTotals.js --history --limit 10
node probeTotals.js --history --json
```

Output looks like `2026-12-26T03:30:12.345Z  us  9985 -> 10010 (+25)  us:algolia#nbHits`. The history lives inside the encrypted state snapshot alongside the baselines.

## Catalog-count probe (new games)

While the normal probe watches sale counts, `--catalog` watches the **full catalog** size so newly listed (including non-sale) games are discovered and backfilled:

```powershell
node probeTotals.js --catalog                  # probe eu/us/as/jp/hk full-catalog counts
node probeTotals.js --catalog --skip-browser   # never launch Chromium (JP uses its plain HTML request)
node probeTotals.js --catalog --no-save        # dry run
node probeTotals.js --catalog --history        # newest-first catalog count changes
```

| Region | Signal | Notes |
|---|---|---|
| `eu` | Solr `numFound` with `(type:GAME OR type:DLC) AND nsuid_txt:*`, `rows=0` | no discount clause |
| `us` | Algolia `nbHits` with `(corePlatforms:"Nintendo Switch" OR corePlatforms:"Nintendo Switch 2")`, `hitsPerPage=0` | no Deals filter |
| `as` | PH API `result.total` with `limit=1` | full PH catalog (includes non-English) |
| `jp` | `pagingInfo.totalCount` read from one plain GET of the non-sale JP listing page | same HTML probe as the sale count; Playwright is only a fallback |
| `hk` | none | skipped |

Catalog baselines are stored in `catalog_totals` and changes in `catalog_history` (both inside `catalog.sqlite`), completely separate from the sale baselines in `probe_totals`/`probe_history`. The JSON output has the same shape (`changed`, `unchanged`, `skipped`, `failed`) plus `"scope": "catalog"`.

### Probe vs scheduled refreshes

Every executed refresh is recorded in `refresh_log` (also inside `catalog.sqlite`) with `started`, `trigger` (`probe` or `scheduled`), `region_group`, `changed` regions, `scrapers`, and `price_groups`. `trigger` is `probe` when the run had `probe_first=true` (probe cron or a manual probe) and `scheduled` for a regular `price_group` dispatch; probe runs that skip the refresh are not logged because they do not save state.

The run title in the Actions list also shows the trigger, e.g. `Refresh Switch data [probe - all]` vs `Refresh Switch data [scheduled - us]`.

```powershell
node refreshLog.js list                    # newest first, up to 50 rows
node refreshLog.js list --trigger probe
node refreshLog.js list --limit 10 --json
```

Output looks like `2026-12-26T03:07:00.000Z  scheduled  group=us  scrapers=fetchUs.js  changed=-  groups=us`.

## Website build and static export

```powershell
node buildWebsite.js --output output/switch-data
node verifySwitch.js --output output/switch-data
```

`buildWebsite.js` builds `.switch-catalog/switch.sqlite` atomically from `output/merged_enriched.json` plus the price, lowest/status, HLTB, Metacritic, and popularity databases. It validates integrity, foreign keys, and row counts before replacing the database, then exports.

Every active entry becomes a game page: the **no-deal state is the default** and only games the latest scraper runs still list as on sale carry sale prices. A game is on sale when its cached price is currently discounted **and** its NSUID is in the `on_sale` membership for that region (`catalogDb.getLatestMembership`: rows of the latest completed run plus any newer `--new` partial run that re-checked them). `SaleEnds`/`SaleStarted`/`PercentOff` are computed from those membership-confirmed active prices only, so early-ended sales drop prices immediately and expired regional windows are ignored. Every region price field (`SalePrice` for the US, `CanadaPrice`, `JapanPrice`, ...) shows that region's active sale price when the region is on sale, otherwise its cached regular price — including on a card that is on sale in some regions but not the US, so the US column never goes blank just because another region is discounted. Off-sale cards keep `SaleStarted: "0000-00-00"`, `PercentOff: ""`, and `onSale: false`, but still carry the cached **regular** prices in the region fields, `Price`/`Currency`, so the website can rank the regular prices on a no-deal page. Cards also carry `RegularPrices`: a `country → regular price` map for the countries currently on sale, so the website can strike each region's own regular price instead of the single `Price`/`Currency` fallback (regions not on sale already hold their regular price in their region price field). Cards whose cached price carries `sales_status: "preorder"` in any non-excluded country also carry `isPreorder: true` so the website can filter pre-order titles; pre-order discounts still follow the normal `onSale`/price logic.

- `catalog.json.gz` — all current sale cards (on-sale only; list payloads stay deals-only)
- `catalog-all.json.gz` — every priced card (on sale and off sale) without the bucket-only fields (`screenshots`, `description`, `OpenCriticURL`, `URL`, `MexPrice`, `NumberofPlayers`, `Trailer`); loaded by the website's "All games" toggle, search, and filtered list views so off-sale games are searchable. Cards with no price in any region (delisted/unavailable products, unpriced DLC) stay out of the list and are reachable only through their detail bucket
- `first.json.gz` — 40-card preview ordered by popularity then score
- `home.json.gz` — compact home page summary: `{count, totalAll, trending, new}` (6 cards each). `totalAll` is the priced-card total (on sale + off sale) shown as the home Switch game count; `trending` spans every priced game in Popular order so off-sale titles can trend; `new` stays on-sale discounts only
- `popular-*.json.gz` / `new-discounts-*.json.gz` — 400-card chunks for the `/switch` list in Popular / New Discounts order; each card embeds its `LowStatuses` so the default views skip `status.json.gz`
- `switch2-popular-*.json.gz` / `switch2-new-discounts-*.json.gz` — the same chunks restricted to Nintendo Switch 2 for `/switch-2`
- `popular-all-0..4.json.gz` / `switch2-popular-all-0..4.json.gz` — the first 5 chunks (2,000 cards / 50 pages) of **all priced games** in Popular order, so the website's "All games" view (and the home Trending "See all" link) loads a ~70 KB chunk instead of `catalog-all.json.gz`. Deeper pages fall back to `catalog-all.json.gz`
- `home-trending-*.json.gz` / `home-new-discounts-*.json.gz` — homepage Switch "Trending Games" and "New Discounts" sections (Switch 1 + Switch 2 combined, DLC markers excluded, bundles kept, deduplicated by title); first 5 chunks (2,000 cards / 50 pages), deeper pages and filtered views fall back to the full catalog
- `home-latest-switch-*.json.gz` / `home-latest-switch2-*.json.gz` — homepage "New Switch Games" / "New Switch 2 Games" latest-release sections (released titles only, DLC markers excluded, newest ReleaseDate first); first 5 chunks, deeper pages fall back to `catalog-all.json.gz`
- `meta.json.gz` — `{total, switch2Total, allTotal, switch2AllTotal, homeTotalAll, allChunkCount, switch2AllChunkCount, homeTrending*, homeNewDiscounts*, homeLatestSwitch*, homeLatestSwitch2*, chunkSize, cover}` used for pagination, the all-games page count, the number of exported chunks per section, and the hero image
- `{0..511}.json.gz` — detail buckets keyed by FNV-1a hash of the slug modulo 512, holding **every** game (on sale and off sale). Each card carries its US gallery `screenshots` (Nintendo asset URLs), EU listing `description`, and `onSale` flag, all kept out of the list, chunk, and home files so those stay small
- `status.json.gz` — slug → `{country: low status}` (on-sale slugs)

`verifySwitch.js` checks the database, that the catalog is on-sale only while `catalog-all.json.gz` holds every priced card, and the bucket total against the archive count before publishing.

## GitHub Actions workflow

`.github/workflows/publish-data.yml` runs only via `workflow_dispatch` on `main` and accepts a `price_group` input:

| Group | Scrapers run | Countries price-checked |
|---|---|---|
| `all` (default) | EU, US, PH, JP, HK | all |
| `us` | US | US, MX, BR, CA, AR |
| `eu` | EU | AU, NZ, NO, PL, CH |
| `asia` | PH, JP, HK | JP, KR, HK, PH |

It also accepts a `probe_first` boolean input (default `false`). When `true`, the run restores state, runs `probeTotals.js --json` (sale counts) and `probeTotals.js --catalog --json` (full-catalog counts), and only proceeds to the scrapers, pricing, build, state backup, and Pages deploy when at least one region's sale **or** catalog count changed. If nothing changed, the job finishes green after the probes without touching state or publishing.

In probe mode the changed regions decide the scope; the `price_group` input is ignored. Sale-changed regions run their normal sale scraper (`fetchUs.js`, `fetchEu.js`, `fetchPh.js`, `fetchJp.js`, `fetchHk.js`). Catalog-changed regions run the newest-titles delta (`fetchUs.js --new`, `fetchEu.js --new`, `fetchJp.js --new`), which adds new non-sale titles while preserving each row's real on-sale flag (`on_sale = 0` for regular titles); PH exposes no newest-first sort, so it keeps the full walk (`fetchPh.js --all --include-all-languages`), which already covers its sale set. A region whose sale **and** catalog counts both moved gets both passes, chained with `|` and run back to back (`fetchUs.js|fetchUs.js --new --expect-new 1`) so they never write the same region database concurrently — the delta only re-reads recent releases, so on its own it can neither see nor clear sales further down the catalogue. Merge, lowest tracking, reference import, popularity, build/export, backup, and deploy still run for the whole dataset (unchanged regions keep their prior data and cached prices). A refresh run follows up with a post-scrape `probeTotals.js` for the sale-scraped regions and `probeTotals.js --catalog` for the catalog-scraped regions so the stored baselines reflect the state that was actually published. Playwright Chromium is installed for `all`, `asia`, or any `probe_first` run (the JP probes use it).

Probe-mode price fetches are additionally limited to the **delta**: before the scrapers run, `priceScope.js snapshot` stores each changed sale region's on-sale NSUID set (`catalog.sqlite` membership for us/jp/hk/as; a EU Solr query with `price_has_discount_b:true` for eu); after the scrape and merge, `priceScope.js diff` writes the newly added NSUIDs to `$RUNNER_TEMP/price-scope.json`, and `getPrices.js all --scope <file>` fetches only those titles across every applicable country (so a +1 US title costs ~14 country requests instead of the whole US group). If the snapshot or diff fails, the run warns and falls back to the region-group price fetch. Scheduled `price_group` runs are **cache-first** (`getPrices.js <group>`): cached regular prices are reused and only uncached rows plus currently on-sale titles are fetched, so newly backfilled titles are priced without re-checking the whole catalog. Dispatch with the `refresh_prices` input set to `true` to force a full re-fetch (`--refresh-all`).

### External cron (cron-job.org)

External cron services can only send an HTTP request; they cannot branch on the result. So point the cron job at the workflow dispatch API and let the `probe_first` gate make the decision:

- URL: `https://api.github.com/repos/maysaleba/switch-catalog/actions/workflows/publish-data.yml/dispatches`
- Method: `POST`
- Headers: `Authorization: Bearer <PAT>`, `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `Content-Type: application/json`
- Body: `{"ref":"main","inputs":{"probe_first":"true"}}` (in probe mode the changed probe regions pick the scrapers and price groups; `price_group` is ignored)
- Expected status: `204`

The PAT is a fine-grained token scoped to `switch-catalog` with **Actions: Read and write** (a classic token needs `repo` and `workflow`). Keep it in the cron-job.org custom header, not in the repository. On unchanged runs the workflow only installs dependencies/Chromium, restores state, and probes; the expensive scraping and publishing steps are skipped. Runs are serialized by the `switch-data-pages` concurrency group, so a cron tick that overlaps an in-flight run queues behind it.

Manual runs from the Actions UI (or an API call without `probe_first`) always run the full refresh.

### Overlapping runs

All triggers (probe cron, scheduled `price_group` crons, manual runs) share the workflow-level `switch-data-pages` concurrency group with `cancel-in-progress: false`, so they never run at the same time. A trigger that arrives while another run is active becomes pending and starts when the active run finishes, restoring that run's saved state — so a probe-first run queued behind a scheduled scrape sees the fresh baseline and exits as "unchanged" instead of re-scraping. Note that GitHub keeps only one pending run per group: if a third trigger arrives before the pending one starts, the pending run is canceled (the active run is not). Keep cron intervals longer than the slowest full refresh (up to 180 minutes) and avoid stacking probe + scheduled triggers in the same minute.

1. Runs `npm test`, restores the latest encrypted state asset from the draft release identified by the `STATE_RELEASE_ID` repository variable (decrypted with `SWITCH_STATE_KEY`), and installs Playwright Chromium when needed.
2. Runs the selected regional scrapers in parallel (shared `catalog.sqlite` with a 30s busy timeout), then `fetchUs.js --backfill-genres` (fills empty US genre lists from Algolia `gameGenreLabels`), `mergeCatalog.js`, `getPrices.js <group>`, `trackLowest.js`, `importReference.js` (imports the repository's `hltb.json` and `metacritic_switch.csv`), and `popularity.js`.
3. Builds `switch.sqlite`, verifies it, and exports `output/switch-data`.
4. Saves a new encrypted snapshot, verifies the restore, uploads it to the draft release, and prunes old snapshots to keep the seed plus seven recent runs.
5. Deploys `_site/switch-data` to GitHub Pages; the site is served at `/switch-catalog/switch-data/`.

### Initial setup

1. Create a draft release in `switch-catalog`; note its numeric release ID and set the `STATE_RELEASE_ID` Actions variable.
2. Generate a fresh base64 32-byte key (`SWITCH_STATE_KEY` secret) distinct from Steam's key.
3. Seed a local `.switch-catalog/` folder (e.g. `node migration/seedFromLegacy.js --source ..\switch-games`), close writers, then run `node catalogState.js save seed.enc --folder .switch-catalog` and upload it to the draft release as `state-seed.enc`.
4. Enable GitHub Pages for the repository (GitHub Actions source).
5. Add the same `GCP_SERVICE_ACCOUNT_JSON` secret used by `switch-games` for popularity; without it the last cached GA data is reused (or native order if older than 24h).

## Cached-price repair

```powershell
node repairPrices.js --keys slug-a,slug-b [--keep-offers]
```

Deletes the `prices` (and `offers`) cache rows for the given slug keys so `getPrices.js` re-fetches them on the next run — needed when a stale cached sale (`sale_end` still in the future) blocks a refetch, including legacy rows cached before NSUID provenance was recorded. In the workflow, dispatch with the `repair_keys` input (comma-separated slugs, `probe_first` off); the repair step runs right after the state restore.

## Encrypted backup

```powershell
$env:SWITCH_STATE_KEY = '<base64 32-byte key>'
node catalogState.js save state.enc --folder .switch-catalog
node catalogState.js restore state.enc --folder .switch-catalog
```

- Wire format: `SWS1` magic + 12-byte IV + 16-byte GCM tag + AES-256-GCM ciphertext over gzipped plaintext archive (`SWDB` header + length-prefixed database files).
- `save` validates each database with `PRAGMA quick_check`, requires a non-empty sentinel table, rejects open writers (`-wal`/`-journal`), and refuses to overwrite an existing file.
- `restore` requires a clean destination, supports the required database set with or without the optional `popularity.sqlite`, validates every restored database before moving files into place, and rejects wrong keys or damaged archives.
- Use a key distinct from `steam-catalog`'s `CATALOG_STATE_KEY`.

## Tests

```powershell
npm test
```
