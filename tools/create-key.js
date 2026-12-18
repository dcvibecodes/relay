#!/usr/bin/env node
'use strict';

/**
 * Server-side key creation.
 *
 * Run this on the box, as root, when a key has to be made without opening the
 * app: for an agent that keeps its own key outside the vault, or for you when
 * you are already at a shell. It is not reachable over HTTP.
 *
 *   sudo RELAY_DB=/var/lib/relay/relay.db node /opt/relay/tools/create-key.js Instinct
 *
 * It creates an active key whose display name is the name you pass, and prints
 * the key once, to this terminal only. Pass a path as the second argument to
 * write it to a file (mode 600) instead of printing it.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { generateApiKey } = require('../auth');

const dbPath = process.env.RELAY_DB || path.join(__dirname, '..', 'data', 'relay.db');
const name = (process.argv[2] || '').trim().replace(/\s+/g, ' ');
const outFile = process.argv[3] || '';

if (name.length < 1 || name.length > 40) {
  console.error('usage: node tools/create-key.js "<display name>" [key-file]');
  process.exit(2);
}

if (!fs.existsSync(dbPath)) {
  console.error(`no database at ${dbPath}`);
  process.exit(2);
}

const db = new Database(dbPath);
db.pragma('foreign_keys = ON');

const clash = db.prepare('SELECT id FROM api_keys WHERE name = ? COLLATE NOCASE AND revoked_at IS NULL').all(name);
if (clash.length > 0) {
  console.error(`an active key named "${name}" already exists (id ${clash.map((row) => row.id).join(', ')}). Revoke it in the app, or pass a different name. Names are unique among active keys; a revoked key with the same name does not block a new one.`);
  db.close();
  process.exit(2);
}

const generated = generateApiKey();
const info = db
  .prepare('INSERT INTO api_keys (name, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?)')
  .run(name, generated.hash, generated.prefix, new Date().toISOString());
db.close();

console.log(`created key "${name}" (id ${info.lastInsertRowid})`);
if (outFile) {
  fs.writeFileSync(outFile, generated.key, { mode: 0o600 });
  console.log(`key written to ${outFile} (mode 600), not printed`);
} else {
  console.log(`key (shown once): ${generated.key}`);
}
