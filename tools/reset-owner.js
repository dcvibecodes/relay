#!/usr/bin/env node
'use strict';

/**
 * Server-side reset for the owner's credentials.
 *
 * Run this on the box, as root, when the password and the recovery code are both
 * lost. It is not reachable over HTTP: it is a file in the repository that you
 * run yourself.
 *
 *   sudo RELAY_DB=/var/lib/relay/relay.db node /opt/relay/tools/reset-owner.js your-username
 *
 * It sets the username, generates a new random password, writes its hash, clears
 * the recovery code and reset tokens, and signs out every session. The password
 * is printed once, to this terminal only. Pass a path as the second argument to
 * have it written to a file (mode 600) instead of the terminal.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('../db');
const { hashPassword } = require('../auth');

const dbPath = process.env.RELAY_DB || path.join(__dirname, '..', 'data', 'relay.db');
const username = (process.argv[2] || '').trim();
const outFile = process.argv[3] || '';

if (!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) {
  console.error('usage: node tools/reset-owner.js <username> [password-file]');
  process.exit(2);
}

if (!fs.existsSync(dbPath)) {
  console.error(`no database at ${dbPath}`);
  process.exit(2);
}

const password = crypto.randomBytes(18).toString('base64url');
const db = openDatabase(dbPath);

const owner = db.prepare('SELECT id FROM owner ORDER BY is_admin DESC, id ASC LIMIT 1').get();
if (!owner) {
  console.error('no owner row: open the app once with RELAY_ADMIN_USER and RELAY_ADMIN_PASSWORD set');
  db.close();
  process.exit(2);
}

let signedOut = 0;
db.transaction(() => {
  db.prepare('UPDATE owner SET username = ?, password_hash = ?, recovery_hash = NULL WHERE id = ?').run(
    username,
    hashPassword(password),
    owner.id,
  );
  signedOut = db.prepare('DELETE FROM sessions WHERE owner_id = ?').run(owner.id).changes;
  db.prepare('DELETE FROM reset_tokens WHERE owner_id = ?').run(owner.id);
})();
db.close();

console.log(`username: ${username}`);
console.log(`sessions ended: ${signedOut}`);
if (outFile) {
  fs.writeFileSync(outFile, password, { mode: 0o600 });
  fs.chmodSync(outFile, 0o600);
  console.log(`new password written to ${outFile} (mode 600), not printed`);
} else {
  console.log(`new password (shown once): ${password}`);
}
