"use strict";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jitter = (ms, spread = 0.7) => ms + Math.floor(Math.random() * Math.max(1, ms * spread));

const isNonEmpty = (value) => (typeof value === "string" ? value.trim() !== "" : value != null);

// Prefer non-empty `a`; else non-empty `b`; else `a` (keeps types).
function pick(a, b) {
  const sa = (a ?? "").toString().trim();
  const sb = (b ?? "").toString().trim();
  return sa ? a : (sb ? b : a);
}

// Empty string is an explicit "skip" sentinel and is preserved.
function pickCode(baseVal, priorVal) {
  if (typeof baseVal === "string" && baseVal.trim() !== "") return baseVal;
  if (priorVal === "") return "";
  if (priorVal !== undefined) return priorVal;
  return baseVal;
}

// Empty string is an explicit "processed, no English" sentinel and is preserved.
function pickSupportLanguage(baseVal, priorVal) {
  if (typeof baseVal === "string" && baseVal.trim() !== "") return baseVal;
  if (baseVal === "") return "";
  if (priorVal === "") return "";
  if (priorVal !== undefined) return priorVal;
  return baseVal;
}

async function mapWithConcurrency(items, limit, fn, baseDelayMs = 0) {
  const results = new Array(items.length);
  let idx = 0;
  let inflight = 0;
  return new Promise((resolve) => {
    const kick = () => {
      if (idx >= items.length && inflight === 0) return resolve(results);
      while (inflight < limit && idx < items.length) {
        const i = idx++;
        inflight++;
        (async () => {
          try {
            if (baseDelayMs) await sleep(jitter(baseDelayMs, 0.8));
            results[i] = await fn(items[i], i);
          } catch (error) {
            results[i] = { error: String(error) };
          } finally {
            inflight--;
            kick();
          }
        })();
      }
    };
    kick();
  });
}

function pool(items, limit, worker) {
  let i = 0;
  let active = 0;
  const results = [];
  return new Promise((resolve) => {
    const next = () => {
      if (i >= items.length && active === 0) return resolve(Promise.all(results));
      while (active < limit && i < items.length) {
        const idx = i++;
        active++;
        const p = Promise.resolve()
          .then(() => worker(items[idx], idx))
          .then((value) => {
            active--;
            next();
            return value;
          })
          .catch(() => {
            active--;
            next();
          });
        results.push(p);
      }
    };
    next();
  });
}

function parseArgs(argv, defaults = {}) {
  const args = { ...defaults };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      args[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) {
      args[name] = next;
      i++;
    } else {
      args[name] = true;
    }
  }
  args._ = positional;
  return args;
}

module.exports = {
  sleep,
  jitter,
  isNonEmpty,
  pick,
  pickCode,
  pickSupportLanguage,
  mapWithConcurrency,
  pool,
  parseArgs,
};
