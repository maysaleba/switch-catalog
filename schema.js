"use strict";

const CATALOG = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS runs(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  region TEXT NOT NULL,
  started TEXT NOT NULL,
  generated TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER,
  partial INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS runs_region ON runs(region, started);

CREATE TABLE IF NOT EXISTS listings(
  region TEXT NOT NULL,
  nsuid TEXT NOT NULL,
  product_code TEXT,
  url_key TEXT,
  title TEXT,
  platform TEXT,
  ordinal INTEGER NOT NULL DEFAULT 0,
  active_in_base INTEGER NOT NULL DEFAULT 0,
  on_sale INTEGER,
  record TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  last_checked TEXT,
  last_run_id INTEGER REFERENCES runs(id),
  PRIMARY KEY(region, nsuid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS listings_order ON listings(region, ordinal);
CREATE INDEX IF NOT EXISTS listings_run ON listings(region, last_run_id);
CREATE INDEX IF NOT EXISTS listings_slug ON listings(url_key);

CREATE TABLE IF NOT EXISTS checkpoint(
  region TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL,
  started TEXT NOT NULL,
  state TEXT NOT NULL,
  updated TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS probe_totals(
  region TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  source TEXT,
  checked_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS probe_history(
  region TEXT NOT NULL,
  count INTEGER NOT NULL,
  previous_count INTEGER NOT NULL,
  source TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY(region, checked_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS probe_history_time ON probe_history(checked_at);

CREATE TABLE IF NOT EXISTS catalog_totals(
  region TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  source TEXT,
  checked_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS catalog_history(
  region TEXT NOT NULL,
  count INTEGER NOT NULL,
  previous_count INTEGER NOT NULL,
  source TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY(region, checked_at)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS catalog_history_time ON catalog_history(checked_at);

CREATE TABLE IF NOT EXISTS refresh_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started TEXT NOT NULL,
  trigger TEXT NOT NULL,
  region_group TEXT NOT NULL DEFAULT 'all',
  changed TEXT NOT NULL DEFAULT '',
  scrapers TEXT NOT NULL DEFAULT '',
  price_groups TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS refresh_log_time ON refresh_log(started);

CREATE TABLE IF NOT EXISTS on_sale_sets(
  region TEXT PRIMARY KEY,
  nsuids TEXT NOT NULL,
  checked_at TEXT NOT NULL
) WITHOUT ROWID;
`;

const GAMES = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS games(
  game_key TEXT PRIMARY KEY,
  slug TEXT,
  title TEXT NOT NULL,
  platform TEXT,
  url TEXT,
  genres TEXT NOT NULL DEFAULT '[]',
  release_date TEXT,
  publisher TEXT,
  dlc_type TEXT,
  player_count TEXT,
  images TEXT NOT NULL DEFAULT '{}',
  metadata TEXT NOT NULL DEFAULT '{}',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  in_latest_run INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS games_seen ON games(last_seen);
CREATE INDEX IF NOT EXISTS games_slug ON games(slug);

CREATE TABLE IF NOT EXISTS identifiers(
  region TEXT NOT NULL,
  nsuid TEXT NOT NULL,
  product_code TEXT,
  game_key TEXT NOT NULL REFERENCES games(game_key) ON DELETE CASCADE,
  PRIMARY KEY(region, nsuid)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS identifiers_game ON identifiers(game_key);
`;

const PRICES = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS prices(
  key TEXT NOT NULL,
  country TEXT NOT NULL,
  regular TEXT,
  regular_currency TEXT,
  sale TEXT,
  sale_currency TEXT,
  sale_start TEXT,
  sale_end TEXT,
  sales_status TEXT,
  nsuid TEXT,
  checked_at TEXT NOT NULL,
  PRIMARY KEY(key, country)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS offers(
  key TEXT NOT NULL,
  country TEXT NOT NULL,
  sale TEXT NOT NULL,
  regular TEXT,
  currency TEXT,
  sale_end TEXT NOT NULL DEFAULT '',
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY(key, country, sale, sale_end)
) WITHOUT ROWID;
`;

const LOWEST = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS lowest(
  key TEXT NOT NULL,
  country TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  date TEXT NOT NULL,
  PRIMARY KEY(key, country)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS current_sales(
  key TEXT NOT NULL,
  country TEXT NOT NULL,
  price REAL NOT NULL,
  currency TEXT NOT NULL,
  status TEXT NOT NULL,
  status_rule TEXT NOT NULL,
  historic_price REAL,
  sale_start TEXT,
  sale_end TEXT,
  PRIMARY KEY(key, country)
) WITHOUT ROWID;
`;

const HLTB = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS hltb(
  game_id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL DEFAULT 0,
  title TEXT NOT NULL,
  main_seconds REAL,
  extra_seconds REAL,
  completionist_seconds REAL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS hltb_title ON hltb(title);
`;

const METACRITIC = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS metacritic(
  id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL DEFAULT 0,
  title TEXT,
  slug TEXT NOT NULL,
  release_date TEXT,
  rating TEXT,
  critic_score TEXT,
  genre TEXT
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS metacritic_slug ON metacritic(slug);
`;

const POPULARITY = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS views(
  slug TEXT PRIMARY KEY,
  page_views INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS report(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  fetched_at INTEGER NOT NULL
);
`;

const WEBSITE = `
PRAGMA user_version = 1;

CREATE TABLE IF NOT EXISTS snapshot(
  started TEXT,
  generated TEXT,
  count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS games(
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  platform TEXT,
  genre TEXT,
  image TEXT,
  url TEXT,
  sale_ends TEXT,
  sale_started TEXT,
  percent_off TEXT,
  price TEXT,
  currency TEXT,
  popularity REAL,
  score TEXT,
  metacritic_url TEXT,
  main_story INTEGER,
  main_extra INTEGER,
  completionist INTEGER,
  lowest_url TEXT,
  payload TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS games_popularity ON games(popularity);
CREATE INDEX IF NOT EXISTS games_score ON games(score);
CREATE INDEX IF NOT EXISTS games_title ON games(title COLLATE NOCASE);

CREATE TABLE IF NOT EXISTS prices(
  slug TEXT NOT NULL REFERENCES games(slug) ON DELETE CASCADE,
  country TEXT NOT NULL,
  sale TEXT,
  regular TEXT,
  sale_currency TEXT,
  regular_currency TEXT,
  sale_start TEXT,
  sale_end TEXT,
  PRIMARY KEY(slug, country)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS prices_country ON prices(country);

CREATE TABLE IF NOT EXISTS sale_status(
  slug TEXT NOT NULL REFERENCES games(slug) ON DELETE CASCADE,
  country TEXT NOT NULL,
  status TEXT NOT NULL,
  PRIMARY KEY(slug, country)
) WITHOUT ROWID;
`;

module.exports = {
  CATALOG,
  GAMES,
  PRICES,
  LOWEST,
  HLTB,
  METACRITIC,
  POPULARITY,
  WEBSITE,
};
