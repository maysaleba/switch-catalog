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

- `fetchUs.js`: Algolia deals fetch + product-code enrichment (`--check-url`, `--refresh-nsuid`). The Algolia `productGallery` image entries are stored as `screenshots` (a previous gallery is kept when a fetch returns none).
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
node getPrices.js all                       # or us | eu | asia
node trackLowest.js
node importReference.js
node popularity.js                          # uses GCP_SERVICE_ACCOUNT_JSON, GA_SERVICE_ACCOUNT_JSON, or GOOGLE_APPLICATION_CREDENTIALS
```

- `getPrices.js` reads `output/merged_enriched.json` and the previous cache from `prices.sqlite`, reuses cached prices while `sale_end` is active, fetches missing/expired countries for the selected group, then replaces the current cache and appends offer observations.
- `trackLowest.js` reads `prices.sqlite` + `lowest.sqlite`, fetches USD→PHP FX rates, applies the `global_php_v5` status rules (including excluded countries and Argentina ARS tax), saves `lowest.sqlite`, and writes `output/current_sale_status.json`.
- `importReference.js` replaces `hltb.sqlite` / `metacritic.sqlite` from `hltb.json` and `metacritic_switch.csv` at the repository root (override with `--hltb` / `--metacritic`), preserving source row order for tie-breaking.
- `popularity.js` fetches GA4 views for Switch game pages (last URL segment) and caches them in `popularity.sqlite` with a fetch timestamp; consumers ignore a cache older than 24 hours.

## Website build and static export

```powershell
node buildWebsite.js --output output/switch-data
node verifySwitch.js --output output/switch-data
```

`buildWebsite.js` builds `.switch-catalog/switch.sqlite` atomically from `output/merged_enriched.json` plus the price, lowest/status, HLTB, Metacritic, and popularity databases. It validates integrity, foreign keys, and row counts before replacing the database, then exports.

Every active entry becomes a game page: the **no-deal state is the default** and only games the latest scraper runs still list as on sale carry prices. A game is on sale when its cached price is currently discounted **and** its NSUID is in the latest completed run's `on_sale` membership for that region (`catalogDb.getLatestMembership`). `SaleEnds`/`SaleStarted`/`PercentOff` are computed from those membership-confirmed active prices only, so early-ended sales drop prices immediately and expired regional windows are ignored. Off-sale cards keep `SaleStarted: "0000-00-00"`, empty price fields, and `onSale: false`.

- `catalog.json.gz` — all current sale cards (on-sale only; list payloads stay deals-only)
- `first.json.gz` — 40-card preview ordered by popularity then score
- `home.json.gz` — compact home page summary: `{count, trending, new}` (6 cards each) so the home page does not need the full catalog
- `popular-*.json.gz` / `new-discounts-*.json.gz` — 400-card chunks for the `/switch` list in Popular / New Discounts order; each card embeds its `LowStatuses` so the default views skip `status.json.gz`
- `switch2-popular-*.json.gz` / `switch2-new-discounts-*.json.gz` — the same chunks restricted to Nintendo Switch 2 for `/switch-2`
- `meta.json.gz` — `{total, switch2Total, chunkSize, cover}` used for pagination and the hero image
- `{0..511}.json.gz` — detail buckets keyed by FNV-1a hash of the slug modulo 512, holding **every** game (on sale and off sale). Each card carries its US gallery `screenshots` (Nintendo asset URLs), EU listing `description`, and `onSale` flag, all kept out of the list, chunk, and home files so those stay small
- `status.json.gz` — slug → `{country: low status}` (on-sale slugs)

`verifySwitch.js` checks the database, that the catalog is on-sale only, and the bucket total against the archive count before publishing.

## GitHub Actions workflow

`.github/workflows/publish-data.yml` runs only via `workflow_dispatch` on `main` and accepts a `price_group` input:

| Group | Scrapers run | Countries price-checked |
|---|---|---|
| `all` (default) | EU, US, PH, JP, HK | all |
| `us` | US | US, MX, BR, CA, AR |
| `eu` | EU | AU, NZ, NO, PL, CH |
| `asia` | PH, JP, HK | JP, KR, HK, PH |

Unselected regions keep their existing catalog and cached prices from the restored state; merge, lowest tracking, reference import, popularity, build, export, and backup still run for the whole dataset. Playwright Chromium is only installed for `all` and `asia`.

1. Runs `npm test`, restores the latest encrypted state asset from the draft release identified by the `STATE_RELEASE_ID` repository variable (decrypted with `SWITCH_STATE_KEY`), and installs Playwright Chromium when needed.
2. Runs the selected regional scrapers in parallel (shared `catalog.sqlite` with a 30s busy timeout), then `mergeCatalog.js`, `getPrices.js <group>`, `trackLowest.js`, `importReference.js` (imports the repository's `hltb.json` and `metacritic_switch.csv`), and `popularity.js`.
3. Builds `switch.sqlite`, verifies it, and exports `output/switch-data`.
4. Saves a new encrypted snapshot, verifies the restore, uploads it to the draft release, and prunes old snapshots to keep the seed plus seven recent runs.
5. Deploys `_site/switch-data` to GitHub Pages; the site is served at `/switch-catalog/switch-data/`.

### Initial setup

1. Create a draft release in `switch-catalog`; note its numeric release ID and set the `STATE_RELEASE_ID` Actions variable.
2. Generate a fresh base64 32-byte key (`SWITCH_STATE_KEY` secret) distinct from Steam's key.
3. Seed a local `.switch-catalog/` folder (e.g. `node migration/seedFromLegacy.js --source ..\switch-games`), close writers, then run `node catalogState.js save seed.enc --folder .switch-catalog` and upload it to the draft release as `state-seed.enc`.
4. Enable GitHub Pages for the repository (GitHub Actions source).
5. Add the same `GCP_SERVICE_ACCOUNT_JSON` secret used by `switch-games` for popularity; without it the last cached GA data is reused (or native order if older than 24h).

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
