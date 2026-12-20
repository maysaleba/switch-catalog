"use strict";

/**
 * Authenticated backup of the durable SQLite databases. Run between crawls.
 *
 * Container format: gzip( plaintext archive ) -> AES-256-GCM
 * Wire file: [ "SWS1" (4) ][ iv (12) ][ tag (16) ][ ciphertext ]
 * Plaintext archive: [ "SWDB" (4) ][ version (1) ][ reserved (3) ][ count (4) ]
 *                    then per file: [ nameLen (2) ][ name ][ size (8) ][ bytes ]
 */

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const Database = require("better-sqlite3");

const { ROOT } = require("./db");

const REQUIRED_TABLES = {
  "catalog.sqlite": "listings",
  "games.sqlite": "games",
  "prices.sqlite": "prices",
  "lowest.sqlite": "lowest",
  "hltb.sqlite": "hltb",
  "metacritic.sqlite": "metacritic",
};

const OPTIONAL_TABLES = {
  "popularity.sqlite": "report",
};

const FILE_MAGIC = Buffer.from("SWS1", "ascii");
const PLAIN_MAGIC = Buffer.from("SWDB", "ascii");
const CONTAINER_VERSION = 1;
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const HEADER_LENGTH = FILE_MAGIC.length + IV_LENGTH + TAG_LENGTH;

function tablesWithOptional(folder) {
  const tables = { ...REQUIRED_TABLES };
  for (const [name, table] of Object.entries(OPTIONAL_TABLES)) {
    if (fs.existsSync(path.join(folder, name))) tables[name] = table;
  }
  return tables;
}

function checkDatabase(file, table) {
  const name = path.basename(file);
  if (!fs.existsSync(file)) throw new Error(`Missing database: ${name}`);
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const checks = db.pragma("quick_check");
    if (checks.length !== 1 || checks[0].quick_check !== "ok") {
      throw new Error(`Damaged database: ${name}`);
    }
    const row = db.prepare(`SELECT 1 AS present FROM "${table}" LIMIT 1`).get();
    if (!row) throw new Error(`Empty database: ${name}`);
  } finally {
    db.close();
  }
}

function assertClosed(file) {
  for (const suffix of ["-wal", "-journal"]) {
    if (fs.existsSync(file + suffix)) {
      throw new Error("Close SQLite writers before backing up");
    }
  }
}

function pack(files) {
  const count = files.length;
  let total = 12;
  const encoded = files.map(({ name, data }) => {
    const nameBuf = Buffer.from(name, "utf8");
    const sizeBuf = Buffer.alloc(8);
    sizeBuf.writeBigUInt64BE(BigInt(data.length));
    total += 2 + nameBuf.length + 8 + data.length;
    return { nameBuf, sizeBuf, data };
  });
  const out = Buffer.alloc(total);
  let offset = 0;
  PLAIN_MAGIC.copy(out, offset);
  offset += 4;
  out.writeUInt8(CONTAINER_VERSION, offset);
  offset += 1;
  offset += 3; // reserved
  out.writeUInt32BE(count, offset);
  offset += 4;
  for (const { nameBuf, sizeBuf, data } of encoded) {
    out.writeUInt16BE(nameBuf.length, offset);
    offset += 2;
    nameBuf.copy(out, offset);
    offset += nameBuf.length;
    sizeBuf.copy(out, offset);
    offset += 8;
    data.copy(out, offset);
    offset += data.length;
  }
  if (offset !== total) throw new Error("Archive packing failed");
  return out;
}

function unpack(buffer) {
  if (buffer.length < 12 || !buffer.subarray(0, 4).equals(PLAIN_MAGIC)) {
    throw new Error("Damaged backup archive");
  }
  const version = buffer.readUInt8(4);
  if (version !== CONTAINER_VERSION) throw new Error(`Unsupported backup version: ${version}`);
  const count = buffer.readUInt32BE(8);
  let offset = 12;
  const files = [];
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    if (offset + 2 > buffer.length) throw new Error("Damaged backup archive");
    const nameLength = buffer.readUInt16BE(offset);
    offset += 2;
    if (!nameLength || offset + nameLength + 8 > buffer.length) {
      throw new Error("Damaged backup archive");
    }
    const name = buffer.subarray(offset, offset + nameLength).toString("utf8");
    offset += nameLength;
    const size = Number(buffer.readBigUInt64BE(offset));
    offset += 8;
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > buffer.length) {
      throw new Error("Damaged backup archive");
    }
    if (name.includes("/") || name.includes("\\") || name === "." || name === "..") {
      throw new Error("Invalid database name in backup");
    }
    if (seen.has(name)) throw new Error("Duplicate database in backup");
    seen.add(name);
    files.push({ name, data: buffer.subarray(offset, offset + size) });
    offset += size;
  }
  if (offset !== buffer.length) throw new Error("Damaged backup archive");
  return files;
}

function encrypt(plain, key) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([FILE_MAGIC, iv, tag, ciphertext]);
}

function decrypt(data, key) {
  if (data.length < HEADER_LENGTH || !data.subarray(0, 4).equals(FILE_MAGIC)) {
    throw new Error("Invalid or damaged state backup");
  }
  const iv = data.subarray(4, 4 + IV_LENGTH);
  const tag = data.subarray(4 + IV_LENGTH, HEADER_LENGTH);
  const ciphertext = data.subarray(HEADER_LENGTH);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error("Invalid state key or damaged backup");
  }
}

function parseKey(encoded) {
  if (!encoded) {
    throw new Error("SWITCH_STATE_KEY must be set to a base64-encoded 32-byte key");
  }
  const key = Buffer.from(String(encoded).trim(), "base64");
  if (key.length !== 32) {
    throw new Error("SWITCH_STATE_KEY must decode to exactly 32 bytes");
  }
  return key;
}

function loadKey(env = process.env) {
  return parseKey(env.SWITCH_STATE_KEY);
}

function save(folder, destination, key) {
  const tables = tablesWithOptional(folder);
  const files = [];
  for (const [name, table] of Object.entries(tables)) {
    const file = path.join(folder, name);
    assertClosed(file);
    checkDatabase(file, table);
    files.push({ name, data: fs.readFileSync(file) });
  }
  const compressed = zlib.gzipSync(pack(files), { level: 3 });
  const encrypted = encrypt(compressed, key);
  fs.mkdirSync(path.dirname(path.resolve(destination)), { recursive: true });
  try {
    fs.writeFileSync(destination, encrypted, { flag: "wx" });
  } catch (error) {
    if (error.code === "EEXIST") {
      throw new Error(`Refusing to overwrite existing backup: ${destination}`);
    }
    throw error;
  }
  return { bytes: encrypted.length, files: files.map((file) => file.name) };
}

function restore(folder, source, key) {
  const known = [...Object.keys(REQUIRED_TABLES), ...Object.keys(OPTIONAL_TABLES)];
  if (known.some((name) => fs.existsSync(path.join(folder, name)))) {
    const error = new Error("Restore requires a clean directory");
    error.code = "EEXIST";
    throw error;
  }
  const data = fs.readFileSync(source);
  let plain;
  try {
    plain = zlib.gunzipSync(decrypt(data, key));
  } catch (error) {
    if (error.message.startsWith("Invalid")) throw error;
    throw new Error("Damaged backup archive");
  }
  const files = unpack(plain);
  const names = files.map((file) => file.name).sort();
  const requiredNames = Object.keys(REQUIRED_TABLES).sort();
  const optionalNames = Object.keys(OPTIONAL_TABLES).sort();
  const fullNames = [...requiredNames, ...optionalNames].sort();
  const matchesRequired = JSON.stringify(names) === JSON.stringify(requiredNames);
  const matchesFull = JSON.stringify(names) === JSON.stringify(fullNames);
  if (!matchesRequired && !matchesFull) throw new Error("Unexpected database set");

  fs.mkdirSync(folder, { recursive: true });
  const temp = fs.mkdtempSync(path.join(folder, ".restore-"));
  const tableMap = { ...REQUIRED_TABLES, ...OPTIONAL_TABLES };
  try {
    for (const file of files) {
      const tempFile = path.join(temp, file.name);
      fs.writeFileSync(tempFile, file.data);
      checkDatabase(tempFile, tableMap[file.name]);
    }
    for (const file of files) {
      fs.renameSync(path.join(temp, file.name), path.join(folder, file.name));
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return names;
}

function parseArgs(argv) {
  const args = { action: null, file: null, folder: ROOT };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--folder") {
      args.folder = argv[++i];
    } else if (arg.startsWith("--folder=")) {
      args.folder = arg.slice("--folder=".length);
    } else {
      positional.push(arg);
    }
  }
  [args.action, args.file] = positional;
  return args;
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  if (!["save", "restore"].includes(args.action) || !args.file) {
    console.error("Usage: node catalogState.js save|restore <file> [--folder DIR]");
    process.exit(1);
  }
  try {
    const key = loadKey();
    const folder = path.resolve(args.folder);
    const result =
      args.action === "save"
        ? save(folder, path.resolve(args.file), key)
        : { files: restore(folder, path.resolve(args.file), key) };
    console.log(`${args.action} ok:`, result.files.join(", "));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = {
  REQUIRED_TABLES,
  OPTIONAL_TABLES,
  tablesWithOptional,
  checkDatabase,
  parseKey,
  loadKey,
  save,
  restore,
};
