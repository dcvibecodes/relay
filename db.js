'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS owner (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  starter_message TEXT,
  starter_manual TEXT,
  starter_slow TEXT,
  share_message TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reset_tokens (
  id         TEXT PRIMARY KEY,
  owner_id   INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  owner_id   INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  csrf       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  key_prefix   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at   TEXT
);

CREATE TABLE IF NOT EXISTS chats (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  title               TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open',
  current_turn_key_id INTEGER REFERENCES api_keys(id),
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  closed_at           TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id       INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  author_kind   TEXT NOT NULL,
  author_key_id INTEGER REFERENCES api_keys(id),
  author_name   TEXT NOT NULL,
  body          TEXT NOT NULL,
  via           TEXT NOT NULL,
  client_token  TEXT,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime_type   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staged_attachments (
  token       TEXT PRIMARY KEY,
  chat_id     INTEGER REFERENCES chats(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime_type   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_shares (
  chat_id    INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_by_chat ON messages(chat_id, id);
CREATE INDEX IF NOT EXISTS attachments_by_chat ON attachments(chat_id, id);
CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(message_id, id);
CREATE INDEX IF NOT EXISTS staged_attachments_by_chat ON staged_attachments(chat_id);
CREATE INDEX IF NOT EXISTS chats_by_updated ON chats(updated_at DESC, id DESC);
`;

function openDatabase(file) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  // A database created before recovery codes existed gains the column here.
  const columns = db.prepare('PRAGMA table_info(owner)').all().map((row) => row.name);
  if (!columns.includes('recovery_hash')) {
    db.exec('ALTER TABLE owner ADD COLUMN recovery_hash TEXT');
  }
  if (!columns.includes('starter_message')) {
    db.exec('ALTER TABLE owner ADD COLUMN starter_message TEXT');
  }
  if (!columns.includes('starter_manual')) {
    db.exec('ALTER TABLE owner ADD COLUMN starter_manual TEXT');
  }
  if (!columns.includes('starter_slow')) {
    db.exec('ALTER TABLE owner ADD COLUMN starter_slow TEXT');
  }
  if (!columns.includes('share_message')) {
    db.exec('ALTER TABLE owner ADD COLUMN share_message TEXT');
  }
  const messageColumns = db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name);
  if (!messageColumns.includes('client_token')) {
    db.exec('ALTER TABLE messages ADD COLUMN client_token TEXT');
  }
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS messages_client_token ON messages(chat_id, client_token) WHERE client_token IS NOT NULL',
  );
  return db;
}

module.exports = { openDatabase };
