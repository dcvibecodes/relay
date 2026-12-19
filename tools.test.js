'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { createApp } = require('./app');
const { openDatabase } = require('./db');
const { sha256, verifyPassword } = require('./auth');

test('tools/reset-owner.js sets new credentials, ends sessions and keeps the display name', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-reset-'));
  const dbPath = path.join(dir, 'relay.db');
  const outFile = path.join(dir, 'password.txt');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const built = createApp({
    dbPath,
    admin: { username: 'owner', password: 'Correct-Horse-9', displayName: 'My Name' },
  });
  const seededOwner = built.store.getOwner(1);
  built.store.createSession({
    id: 'session-1',
    ownerId: seededOwner.id,
    csrf: 'csrf-1',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  built.store.createResetToken({
    ownerId: seededOwner.id,
    id: 'token-1',
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  });
  built.db.close();

  const result = spawnSync(process.execPath, [path.join(__dirname, 'tools', 'reset-owner.js'), 'newowner', outFile], {
    env: { ...process.env, RELAY_DB: dbPath },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /username: newowner/);
  assert.match(result.stdout, /sessions ended: 1/);
  assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);

  const password = fs.readFileSync(outFile, 'utf8');
  assert.ok(password.length >= 20);
  assert.ok(!result.stdout.includes(password), 'the password must not be printed when written to a file');

  const db = openDatabase(dbPath);
  t.after(() => db.close());
  const owner = db.prepare('SELECT * FROM owner WHERE id = 1').get();
  assert.equal(owner.username, 'newowner');
  assert.equal(owner.display_name, 'My Name');
  assert.equal(owner.recovery_hash, null);
  assert.equal(verifyPassword(password, owner.password_hash), true);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM reset_tokens').get().count, 0);
});

test('tools/reset-owner.js refuses a bad username before touching the database', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'tools', 'reset-owner.js'), 'no spaces'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage:/);
});

test('tools/create-key.js creates a key once and does not let a revoked name block a new one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-key-'));
  const dbPath = path.join(dir, 'relay.db');
  const outFile = path.join(dir, 'key.txt');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const built = createApp({ dbPath, admin: { username: 'owner', password: 'Correct-Horse-9', displayName: 'Owner' } });
  built.db.close();

  const run = (args) =>
    spawnSync(process.execPath, [path.join(__dirname, 'tools', 'create-key.js'), ...args], {
      env: { ...process.env, RELAY_DB: dbPath },
      encoding: 'utf8',
    });

  const created = run(['Instinct', outFile]);
  assert.equal(created.status, 0, created.stderr);
  const key = fs.readFileSync(outFile, 'utf8');
  assert.match(key, /^relay_sk_/);
  assert.ok(!created.stdout.includes(key));
  assert.equal(fs.statSync(outFile).mode & 0o777, 0o600);

  const clash = run(['Instinct']);
  assert.equal(clash.status, 2);

  const db = openDatabase(dbPath);
  t.after(() => db.close());
  const row = db.prepare('SELECT * FROM api_keys WHERE name = ?').get('Instinct');
  assert.ok(row.owner_id, 'key belongs to an account');
  assert.equal(row.key_hash, sha256(key));
  assert.equal(row.revoked_at, null);

  db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
  const replacement = run(['Instinct']);
  assert.equal(replacement.status, 0, replacement.stderr);
  assert.match(replacement.stdout, /relay_sk_/);
});
