#!/usr/bin/env node
/**
 * Fetch GA4 page views for Switch game pages and cache them in popularity.sqlite.
 * Port of switch-games/google_analytics.js (fullPageUrl dimension, yesterday..today).
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { ROOT, close } = require("./db");
const popularityDb = require("./popularityDb");

const PROPERTY_ID = "272381607";

function extractSlug(url) {
  if (!url) return "";
  // Strip query/hash so list-page URLs collapse to their path segment.
  const pathOnly = String(url).split(/[?#]/)[0];
  const parts = pathOnly.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function buildCredentialsOptions(env = process.env) {
  const raw = env.GA_SERVICE_ACCOUNT_JSON || env.GCP_SERVICE_ACCOUNT_JSON;
  if (raw) {
    return { credentials: JSON.parse(raw) };
  }
  const keyFile = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (keyFile && fs.existsSync(keyFile)) {
    return { keyFilename: keyFile };
  }
  return null;
}

function slugViewsFromResponse(response) {
  const slugToViews = new Map();
  if (response?.rows) {
    for (const row of response.rows) {
      const dim = row.dimensionValues?.[0]?.value || "";
      const slug = extractSlug(dim);
      const metric = row.metricValues?.[0]?.value || "";
      if (!slug) continue;
      if (!slugToViews.has(slug)) slugToViews.set(slug, metric);
    }
  }
  return slugToViews;
}

async function fetchCounts(options) {
  const { BetaAnalyticsDataClient } = require("@google-analytics/data");
  const client = new BetaAnalyticsDataClient(options);
  const request = {
    property: `properties/${PROPERTY_ID}`,
    dimensions: [{ name: "fullPageUrl" }],
    metrics: [{ name: "screenPageViews" }],
    dateRanges: [{ startDate: "yesterday", endDate: "today" }],
  };
  const [response] = await client.runReport(request);
  return slugViewsFromResponse(response);
}

async function run({ folder = ROOT, env = process.env, fetchedAt = Math.floor(Date.now() / 1000) } = {}) {
  const options = buildCredentialsOptions(env);
  if (!options) {
    console.log("GA4 disabled. Using recent cache.");
    return { saved: 0, skipped: true };
  }
  const counts = await fetchCounts(options);
  const db = popularityDb.openPopularity(folder);
  try {
    const saved = popularityDb.savePopularity(db, counts, fetchedAt);
    console.log(`Updated Switch GA4 popularity for ${saved} slugs`);
    return { saved };
  } finally {
    close(db);
  }
}

if (require.main === module) {
  run().catch((error) => {
    console.error("GA4 report failed:", error.message || error);
    process.exit(1);
  });
}

module.exports = {
  PROPERTY_ID,
  extractSlug,
  buildCredentialsOptions,
  slugViewsFromResponse,
  fetchCounts,
  run,
};
