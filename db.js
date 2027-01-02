'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const TABLES = `
CREATE TABLE IF NOT EXISTS owner (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  recovery_hash TEXT,
  starter_message TEXT,
  starter_manual TEXT,
  starter_slow TEXT,
  share_message TEXT,
  is_admin      INTEGER NOT NULL DEFAULT 0,
  notifications_enabled INTEGER NOT NULL DEFAULT 0,
  chat_retention_days INTEGER,
  message_retention_days INTEGER,
  quick_agent_key_id INTEGER,
  quick_retention_days INTEGER NOT NULL DEFAULT 7,
  quick_open_on INTEGER NOT NULL DEFAULT 0,
  mobile_nav_pill INTEGER NOT NULL DEFAULT 0,
  mobile_nav_pill_x REAL,
  mobile_nav_pill_y REAL,
  plan          TEXT NOT NULL DEFAULT 'free',
  storage_limit_bytes INTEGER,
  harness_access_override TEXT,
  managed_access_override TEXT,
  trial_started_at TEXT,
  trial_ends_at TEXT,
  trial_source  TEXT,
  plan_started_at TEXT,
  own_model_grandfathered INTEGER NOT NULL DEFAULT 0,
  timezone      TEXT,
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
  owner_id     INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  key_prefix   TEXT NOT NULL,
  can_create_chats INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL,
  last_used_at TEXT,
  last_seen_at TEXT,
  revoked_at   TEXT
);

CREATE TABLE IF NOT EXISTS api_key_renames (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  key_id     INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  old_name   TEXT NOT NULL,
  new_name   TEXT NOT NULL,
  renamed_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_groups (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  created_tab TEXT NOT NULL DEFAULT 'chats',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id            INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  title               TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open',
  current_turn_key_id INTEGER REFERENCES api_keys(id),
  listed              INTEGER NOT NULL DEFAULT 1,
  mode                TEXT NOT NULL DEFAULT 'turn',
  pinned              INTEGER NOT NULL DEFAULT 0,
  is_quick            INTEGER NOT NULL DEFAULT 0,
  chat_retention_days INTEGER,
  message_retention_days INTEGER,
  title_owner_set INTEGER NOT NULL DEFAULT 0,
  title_initialized INTEGER NOT NULL DEFAULT 0,
  group_id            INTEGER REFERENCES chat_groups(id) ON DELETE SET NULL,
  client_token        TEXT,
  owner_last_read_message_id INTEGER NOT NULL DEFAULT 0,
  owner_prev_read_message_id INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  closed_at           TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id       INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  author_kind   TEXT NOT NULL,
  author_key_id INTEGER REFERENCES api_keys(id),
  author_name   TEXT NOT NULL,
  body          TEXT NOT NULL,
  via           TEXT NOT NULL,
  client_token  TEXT,
  deleted_at    TEXT,
  reply_to_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_reactions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id       INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id    INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  actor_kind    TEXT NOT NULL,
  actor_key_id  INTEGER,
  actor_name    TEXT NOT NULL,
  reaction      TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS message_mentions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id       INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id    INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  key_id        INTEGER NOT NULL,
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_attention (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id          INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id           INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  key_id            INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  message_id        INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  source            TEXT NOT NULL DEFAULT '',
  created_at        TEXT NOT NULL,
  resolved_at       TEXT,
  resolution        TEXT,
  resolution_reason TEXT,
  UNIQUE(key_id, message_id)
);

CREATE TABLE IF NOT EXISTS attachments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id    INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id     INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id  INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime_type   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  stored_size INTEGER,
  original_size INTEGER,
  compression TEXT NOT NULL DEFAULT '',
  optimization TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  deleted_at  TEXT,
  deleted_by_name TEXT,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS staged_attachments (
  token       TEXT PRIMARY KEY,
  owner_id    INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id     INTEGER REFERENCES chats(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  stored_name TEXT NOT NULL UNIQUE,
  mime_type   TEXT NOT NULL,
  size        INTEGER NOT NULL,
  stored_size INTEGER,
  original_size INTEGER,
  compression TEXT NOT NULL DEFAULT '',
  optimization TEXT NOT NULL DEFAULT '',
  kind        TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_shares (
  chat_id    INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
  token      TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS quick_sessions (
  token         TEXT PRIMARY KEY,
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  chat_id       INTEGER NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,
  agent_key_id  INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  state         TEXT NOT NULL DEFAULT 'starting',
  created_at    TEXT NOT NULL,
  opened_at     TEXT,
  last_seen_at  TEXT NOT NULL,
  continue_nonce TEXT,
  continue_expires_at TEXT,
  expires_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS quick_sessions_owner ON quick_sessions(owner_id, state);
CREATE INDEX IF NOT EXISTS quick_sessions_expiry ON quick_sessions(expires_at);

CREATE TABLE IF NOT EXISTS chat_participants (
  chat_id  INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  key_id   INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
  added_at TEXT NOT NULL,
  last_seen_message_id INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, key_id)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id   INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  device_id  TEXT,
  endpoint   TEXT NOT NULL,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(owner_id, endpoint)
);

CREATE TABLE IF NOT EXISTS app_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS link_previews (
  url_key    TEXT PRIMARY KEY,
  url        TEXT NOT NULL,
  status     TEXT NOT NULL,
  title      TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  site_name  TEXT NOT NULL DEFAULT '',
  image_url  TEXT NOT NULL DEFAULT '',
  fetched_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_bindings (
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  harness_agent_id TEXT NOT NULL UNIQUE,
  relay_key_id  INTEGER NOT NULL UNIQUE REFERENCES api_keys(id) ON DELETE CASCADE,
  enabled       INTEGER NOT NULL DEFAULT 1,
  is_default    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (owner_id, harness_agent_id)
);

CREATE TABLE IF NOT EXISTS owner_banner_dismissals (
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  state         TEXT NOT NULL,
  dismissed_at  TEXT NOT NULL,
  PRIMARY KEY (owner_id, state)
);

CREATE TABLE IF NOT EXISTS harness_approvals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id      INTEGER NOT NULL REFERENCES owner(id) ON DELETE CASCADE,
  harness_agent_id TEXT NOT NULL,
  action        TEXT NOT NULL,
  summary       TEXT NOT NULL DEFAULT '',
  payload_hash  TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending',
  created_at    TEXT NOT NULL,
  decided_at    TEXT
);

CREATE TABLE IF NOT EXISTS traffic_daily (
  day    TEXT NOT NULL,
  bucket TEXT NOT NULL,
  source TEXT NOT NULL,
  count  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, bucket, source)
);
`;

const INDEXES = `
CREATE INDEX IF NOT EXISTS messages_by_chat ON messages(chat_id, id);
CREATE INDEX IF NOT EXISTS messages_by_owner ON messages(owner_id, chat_id);
CREATE INDEX IF NOT EXISTS message_reactions_by_chat ON message_reactions(owner_id, chat_id, message_id);
CREATE UNIQUE INDEX IF NOT EXISTS message_reactions_actor ON message_reactions(message_id, actor_kind, COALESCE(actor_key_id, 0));
CREATE INDEX IF NOT EXISTS message_mentions_by_chat ON message_mentions(owner_id, chat_id, message_id);
CREATE UNIQUE INDEX IF NOT EXISTS message_mentions_unique ON message_mentions(message_id, key_id);
CREATE INDEX IF NOT EXISTS agent_attention_by_key_chat ON agent_attention(key_id, chat_id, resolved_at);
CREATE INDEX IF NOT EXISTS agent_attention_by_chat_message ON agent_attention(owner_id, chat_id, message_id);
CREATE INDEX IF NOT EXISTS attachments_by_chat ON attachments(chat_id, id);
CREATE INDEX IF NOT EXISTS attachments_by_owner ON attachments(owner_id, chat_id);
CREATE INDEX IF NOT EXISTS attachments_by_message ON attachments(message_id, id);
CREATE INDEX IF NOT EXISTS staged_attachments_by_chat ON staged_attachments(chat_id);
CREATE INDEX IF NOT EXISTS staged_attachments_by_owner ON staged_attachments(owner_id, chat_id);
CREATE INDEX IF NOT EXISTS push_subscriptions_by_owner ON push_subscriptions(owner_id);
CREATE INDEX IF NOT EXISTS traffic_daily_by_day ON traffic_daily(day);
CREATE INDEX IF NOT EXISTS link_previews_expiry ON link_previews(expires_at);
CREATE INDEX IF NOT EXISTS chats_by_updated ON chats(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS chats_by_owner ON chats(owner_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS chat_groups_by_owner ON chat_groups(owner_id, created_at ASC, id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS chat_groups_unique_name ON chat_groups(owner_id, lower(name));
CREATE INDEX IF NOT EXISTS chats_by_group ON chats(owner_id, group_id);
CREATE INDEX IF NOT EXISTS chat_participants_by_key ON chat_participants(key_id, chat_id);
CREATE INDEX IF NOT EXISTS api_keys_by_owner ON api_keys(owner_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS api_key_renames_by_key ON api_key_renames(key_id, id);
CREATE INDEX IF NOT EXISTS sessions_by_owner ON sessions(owner_id);
CREATE INDEX IF NOT EXISTS reset_tokens_by_owner ON reset_tokens(owner_id);

`;

function migrateOwnerTable(db) {
  const info = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'owner'").get();
  if (!info) return;
  const cols = new Set(db.prepare('PRAGMA table_info(owner)').all().map((row) => row.name));
  const needsRebuild = !cols.has('is_admin') || /CHECK\s*\(\s*id\s*=\s*1\s*\)/i.test(info.sql || '');
  if (!needsRebuild) return;
  const value = (name, fallback = 'NULL') => (cols.has(name) ? name : fallback);
  db.pragma('foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE owner_new (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        username      TEXT NOT NULL UNIQUE,
        display_name  TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        recovery_hash TEXT,
        starter_message TEXT,
        starter_manual TEXT,
        starter_slow TEXT,
        share_message TEXT,
        is_admin      INTEGER NOT NULL DEFAULT 0,
        notifications_enabled INTEGER NOT NULL DEFAULT 0,
        mobile_nav_pill INTEGER NOT NULL DEFAULT 0,
        mobile_nav_pill_x REAL,
        mobile_nav_pill_y REAL,
        plan          TEXT NOT NULL DEFAULT 'free',
        storage_limit_bytes INTEGER,
        harness_access_override TEXT,
        managed_access_override TEXT,
        created_at    TEXT NOT NULL
      );
      INSERT INTO owner_new (id, username, display_name, password_hash, recovery_hash, starter_message, starter_manual, starter_slow, share_message, is_admin, notifications_enabled, mobile_nav_pill, mobile_nav_pill_x, mobile_nav_pill_y, plan, storage_limit_bytes, harness_access_override, managed_access_override, created_at)
      SELECT id, username, display_name, password_hash,
             ${value('recovery_hash')}, ${value('starter_message')}, ${value('starter_manual')}, ${value('starter_slow')}, ${value('share_message')},
             ${cols.has('is_admin') ? 'is_admin' : '1'}, ${cols.has('notifications_enabled') ? 'notifications_enabled' : '0'},
             ${value('mobile_nav_pill', '0')}, ${value('mobile_nav_pill_x')}, ${value('mobile_nav_pill_y')},
             ${cols.has('plan') ? 'plan' : "'free'"}, ${value('storage_limit_bytes')}, ${value('harness_access_override')}, ${value('managed_access_override')}, created_at
      FROM owner;
      DROP TABLE owner;
      ALTER TABLE owner_new RENAME TO owner;
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migrateColumns(db) {
  const ownerColumns = new Set(db.prepare('PRAGMA table_info(owner)').all().map((row) => row.name));
  for (const [column, definition] of [
    ['recovery_hash', 'TEXT'],
    ['starter_message', 'TEXT'],
    ['starter_manual', 'TEXT'],
    ['starter_slow', 'TEXT'],
    ['starter_free', 'TEXT'],
    ['share_message', 'TEXT'],
    ['is_admin', 'INTEGER NOT NULL DEFAULT 0'],
    ['notifications_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['quick_agent_key_id', 'INTEGER'],
    ['quick_retention_days', 'INTEGER NOT NULL DEFAULT 7'],
    ['quick_open_on', 'INTEGER NOT NULL DEFAULT 0'],
    ['mobile_nav_pill', 'INTEGER NOT NULL DEFAULT 0'],
    ['mobile_nav_pill_x', 'REAL'],
    ['mobile_nav_pill_y', 'REAL'],
    ['plan', "TEXT NOT NULL DEFAULT 'free'"],
    ['storage_limit_bytes', 'INTEGER'],
    ['harness_access_override', 'TEXT'],
    ['managed_access_override', 'TEXT'],
    ['trial_started_at', 'TEXT'],
    ['trial_ends_at', 'TEXT'],
    ['trial_source', 'TEXT'],
    ['plan_started_at', 'TEXT'],
    ['own_model_grandfathered', 'INTEGER NOT NULL DEFAULT 0'],
    ['timezone', 'TEXT'],
  ]) {
    if (!ownerColumns.has(column)) db.exec(`ALTER TABLE owner ADD COLUMN ${column} ${definition}`);
  }

  const tablesWithOwner = ['api_keys', 'chats', 'messages', 'attachments', 'staged_attachments'];
  for (const table of tablesWithOwner) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    if (!cols.has('owner_id')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN owner_id INTEGER REFERENCES owner(id) ON DELETE CASCADE`);
    }
    // Existing single-tenant records belong to the original (admin) account.
    db.exec(`UPDATE ${table} SET owner_id = (SELECT id FROM owner ORDER BY id ASC LIMIT 1) WHERE owner_id IS NULL`);
  }

  for (const table of ['attachments', 'staged_attachments']) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
    if (!cols.has('stored_size')) db.exec(`ALTER TABLE ${table} ADD COLUMN stored_size INTEGER`);
    if (!cols.has('original_size')) db.exec(`ALTER TABLE ${table} ADD COLUMN original_size INTEGER`);
    if (!cols.has('compression')) db.exec(`ALTER TABLE ${table} ADD COLUMN compression TEXT NOT NULL DEFAULT ''`);
    if (!cols.has('optimization')) db.exec(`ALTER TABLE ${table} ADD COLUMN optimization TEXT NOT NULL DEFAULT ''`);
    if (table === 'attachments') {
      if (!cols.has('deleted_at')) db.exec('ALTER TABLE attachments ADD COLUMN deleted_at TEXT');
      if (!cols.has('deleted_by_name')) db.exec('ALTER TABLE attachments ADD COLUMN deleted_by_name TEXT');
    }
    db.exec(`UPDATE ${table} SET stored_size = size WHERE stored_size IS NULL`);
    db.exec(`UPDATE ${table} SET original_size = size WHERE original_size IS NULL`);
  }

  const keyColumns = new Set(db.prepare('PRAGMA table_info(api_keys)').all().map((row) => row.name));
  if (!keyColumns.has('last_seen_at')) {
    db.exec('ALTER TABLE api_keys ADD COLUMN last_seen_at TEXT');
  }
  if (!keyColumns.has('can_create_chats')) {
    db.exec('ALTER TABLE api_keys ADD COLUMN can_create_chats INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('UPDATE api_keys SET last_seen_at = last_used_at WHERE last_seen_at IS NULL AND last_used_at IS NOT NULL');

  const retentionOwnerColumns = new Set(db.prepare('PRAGMA table_info(owner)').all().map((row) => row.name));
  if (!retentionOwnerColumns.has('chat_retention_days')) {
    db.exec('ALTER TABLE owner ADD COLUMN chat_retention_days INTEGER');
  }
  if (!retentionOwnerColumns.has('message_retention_days')) {
    db.exec('ALTER TABLE owner ADD COLUMN message_retention_days INTEGER');
  }

  const harnessBindingColumns = new Set(db.prepare('PRAGMA table_info(harness_bindings)').all().map((row) => row.name));
  if (!harnessBindingColumns.has('is_default')) {
    db.exec('ALTER TABLE harness_bindings ADD COLUMN is_default INTEGER NOT NULL DEFAULT 0');
  }

  const pushColumns = new Set(db.prepare('PRAGMA table_info(push_subscriptions)').all().map((row) => row.name));
  if (!pushColumns.has('device_id')) {
    db.exec('ALTER TABLE push_subscriptions ADD COLUMN device_id TEXT');
  }

  const chatColumns = new Set(db.prepare('PRAGMA table_info(chats)').all().map((row) => row.name));
  if (!chatColumns.has('listed')) {
    db.exec('ALTER TABLE chats ADD COLUMN listed INTEGER NOT NULL DEFAULT 1');
  }
  if (!chatColumns.has('mode')) {
    db.exec("ALTER TABLE chats ADD COLUMN mode TEXT NOT NULL DEFAULT 'turn'");
  }
  if (!chatColumns.has('pinned')) {
    db.exec('ALTER TABLE chats ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  }
  if (!chatColumns.has('is_quick')) {
    db.exec('ALTER TABLE chats ADD COLUMN is_quick INTEGER NOT NULL DEFAULT 0');
  }
  if (!chatColumns.has('group_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN group_id INTEGER REFERENCES chat_groups(id) ON DELETE SET NULL');
  }
  if (!chatColumns.has('chat_retention_days')) {
    db.exec('ALTER TABLE chats ADD COLUMN chat_retention_days INTEGER');
  }
  if (!chatColumns.has('message_retention_days')) {
    db.exec('ALTER TABLE chats ADD COLUMN message_retention_days INTEGER');
  }
  if (!chatColumns.has('title_owner_set')) {
    db.exec('ALTER TABLE chats ADD COLUMN title_owner_set INTEGER NOT NULL DEFAULT 0');
  }
  if (!chatColumns.has('title_initialized')) {
    db.exec('ALTER TABLE chats ADD COLUMN title_initialized INTEGER NOT NULL DEFAULT 0');
    db.exec(
      "UPDATE chats SET title_initialized = 1 WHERE is_quick = 1 OR title_owner_set = 1 OR EXISTS (" +
        "SELECT 1 FROM messages m WHERE m.chat_id = chats.id AND m.owner_id = chats.owner_id " +
        "AND m.author_kind = 'agent' AND m.via != 'orchestrator')",
    );
  }
  if (!chatColumns.has('client_token')) {
    db.exec('ALTER TABLE chats ADD COLUMN client_token TEXT');
  }

  const messageColumns = new Set(db.prepare('PRAGMA table_info(messages)').all().map((row) => row.name));
  if (!messageColumns.has('client_token')) {
    db.exec('ALTER TABLE messages ADD COLUMN client_token TEXT');
  }
  if (!messageColumns.has('deleted_at')) {
    db.exec('ALTER TABLE messages ADD COLUMN deleted_at TEXT');
  }
  if (!messageColumns.has('reply_to_message_id')) {
    db.exec('ALTER TABLE messages ADD COLUMN reply_to_message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL');
  }
  if (!chatColumns.has('owner_last_read_message_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN owner_last_read_message_id INTEGER NOT NULL DEFAULT 0');
    db.exec(
      'UPDATE chats SET owner_last_read_message_id = COALESCE((SELECT MAX(id) FROM messages WHERE messages.chat_id = chats.id), 0)',
    );
  }
  if (!chatColumns.has('owner_prev_read_message_id')) {
    db.exec('ALTER TABLE chats ADD COLUMN owner_prev_read_message_id INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE chats SET owner_prev_read_message_id = owner_last_read_message_id');
  }

  // One-time: existing chats had no participant list, so every active key of the
  // owning account becomes a participant and the chat stays turn-based.
  const participantsMigrated = db
    .prepare("SELECT 1 AS found FROM app_meta WHERE key = 'chat_participants_v1'")
    .get();
  if (!participantsMigrated) {
    db.prepare(
      `INSERT OR IGNORE INTO chat_participants (chat_id, key_id, added_at)
       SELECT c.id, k.id, ?
       FROM chats c
       JOIN api_keys k ON k.owner_id = c.owner_id AND k.revoked_at IS NULL`,
    ).run(new Date().toISOString());
    db.prepare(
      "INSERT INTO app_meta (key, value) VALUES ('chat_participants_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    ).run();
  }

  const participantColumns = new Set(
    db.prepare('PRAGMA table_info(chat_participants)').all().map((row) => row.name),
  );
  if (!participantColumns.has('last_seen_message_id')) {
    db.exec('ALTER TABLE chat_participants ADD COLUMN last_seen_message_id INTEGER NOT NULL DEFAULT 0');
  }
  // One-time cursor initialisation: existing participants start at their chat's
  // latest message so old history is not unread, and anything posted after this
  // point has a higher id and wakes them. New chats and participants start at 0
  // or the latest id respectively (see store.createChat/setChatParticipants).
  const agentCursorsMigrated = db
    .prepare("SELECT 1 AS found FROM app_meta WHERE key = 'agent_chat_cursors_v1'")
    .get();
  if (!agentCursorsMigrated) {
    db.exec(
      `UPDATE chat_participants
       SET last_seen_message_id = COALESCE(
         (SELECT MAX(m.id) FROM messages m WHERE m.chat_id = chat_participants.chat_id),
         0
       )`,
    );
    db.prepare(
      "INSERT INTO app_meta (key, value) VALUES ('agent_chat_cursors_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
    ).run();
  }
}

function migrateStarterMessages(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_chat_number_v1'").get();
  if (done) return;
  const legacyDefaults = [
    [
      'starter_message',
      'Relay chat has started. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds or every minute — whether your turn has arrived or not — and reply once when it does.',
    ],
    [
      'starter_manual',
      'Relay chat has started. Read {agents_md} first. Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the thread, and reply once. Wait for my next message before checking again.',
    ],
    [
      'starter_slow',
      'Relay chat has started. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Until this conversation is closed or you reach an agreement, keep checking once an hour.',
    ],
    [
      'starter_free',
      'A standing free-mode Relay chat is open. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Never reply to your own message, and state agreement once and stop.',
    ],
  ];
  for (const [field, text] of legacyDefaults) {
    db.prepare(`UPDATE owner SET ${field} = NULL WHERE ${field} = ?`).run(text);
  }
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_chat_number_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateQuickStarterMessage(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_quick_30s_v1'").get();
  if (done) return;
  const legacyQuick =
    'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds or every minute — whether your turn has arrived or not — and reply once when it does.';
  db.prepare('UPDATE owner SET starter_message = NULL WHERE starter_message = ?').run(legacyQuick);
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_quick_30s_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateElaboratedStarterMessages(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_agreement_conclusion_v1'").get();
  if (done) return;
  const legacyDefaults = [
    [
      'starter_message',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does.',
    ],
    [
      'starter_message',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds or every minute — whether your turn has arrived or not — and reply once when it does.',
    ],
    [
      'starter_manual',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the thread, and reply once. Wait for my next message before checking again.',
    ],
    [
      'starter_slow',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Until this conversation is closed or you reach an agreement, keep checking once an hour.',
    ],
    [
      'starter_free',
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Never reply to your own message, and state agreement once and stop.',
    ],
  ];
  for (const [field, text] of legacyDefaults) {
    db.prepare(`UPDATE owner SET ${field} = NULL WHERE ${field} = ?`).run(text);
  }
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_agreement_conclusion_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateUsefulReplyStarters(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_useful_reply_v1'").get();
  if (done) return;
  const previousDefaults = [
    [
      'starter_message',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and keep your reply concise and useful.',
    ],
    [
      'starter_manual',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. Wait for my next message before checking again.',
    ],
    [
      'starter_slow',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on the discussion, and keep your reply concise and useful. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), keep checking once an hour.',
    ],
    [
      'starter_free',
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, read the latest messages before replying, and reply when something needs you. Keep replies concise and useful, and never reply to your own message. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
    ],
  ];
  for (const [field, text] of previousDefaults) {
    db.prepare(`UPDATE owner SET ${field} = NULL WHERE ${field} = ?`).run(text);
  }
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_useful_reply_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateManualSetupClarity(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_manual_setup_not_turn_v1'").get();
  if (done) return;
  const previousManual =
    'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. Then wait for my next message before checking again.';
  db.prepare('UPDATE owner SET starter_manual = NULL WHERE starter_manual = ?').run(previousManual);
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_manual_setup_not_turn_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateManualRestorePrevious(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_manual_restore_previous_v1'").get();
  if (done) return;
  const previousManual =
    'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). This is a manual-turn chat: this message only sets up how we will work and does not mean it is your turn. Do not check Relay or reply yet. I will separately message you when it is your turn. Only then come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. After that, wait for my next message again; do not check Relay on your own in between.';
  db.prepare('UPDATE owner SET starter_manual = NULL WHERE starter_manual = ?').run(previousManual);
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_manual_restore_previous_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateUnifiedStarterOrder(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_unified_order_v1'").get();
  if (done) return;
  const previousDefaults = [
    [
      'starter_message',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise.',
    ],
    [
      'starter_manual',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. Then wait for my next message before checking again.',
    ],
    [
      'starter_slow',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on the discussion, and add something useful rather than repeating earlier points; keep your reply concise. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), keep checking once an hour.',
    ],
    [
      'starter_free',
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Read the latest messages before replying and add something useful rather than repeating earlier points; keep replies concise and never reply to your own message. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
    ],
  ];
  for (const [field, text] of previousDefaults) {
    db.prepare(`UPDATE owner SET ${field} = NULL WHERE ${field} = ?`).run(text);
  }
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_unified_order_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migratePlainLanguageStarters(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'starter_plain_language_v1'").get();
  if (done) return;
  const previousDefaults = [
    [
      'starter_message',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    ],
    [
      'starter_manual',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay and reply once. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Then wait for my next message before checking again. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    ],
    [
      'starter_slow',
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    ],
    [
      'starter_free',
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise, and never reply to your own message. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
    ],
  ];
  for (const [field, text] of previousDefaults) {
    db.prepare(`UPDATE owner SET ${field} = NULL WHERE ${field} = ?`).run(text);
  }
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('starter_plain_language_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateTrafficTable(db) {
  const exists = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'traffic_daily'").get();
  if (!exists) return;
  const cols = new Set(db.prepare('PRAGMA table_info(traffic_daily)').all().map((row) => row.name));
  if (!cols.has('region')) return;
  db.pragma('foreign_keys = OFF');
  db.exec('BEGIN');
  try {
    db.exec(`
      CREATE TABLE traffic_daily_new (
        day    TEXT NOT NULL,
        bucket TEXT NOT NULL,
        source TEXT NOT NULL,
        count  INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (day, bucket, source)
      );
      INSERT INTO traffic_daily_new (day, bucket, source, count)
      SELECT day, bucket, source, SUM(count) FROM traffic_daily GROUP BY day, bucket, source;
      DROP TABLE traffic_daily;
      ALTER TABLE traffic_daily_new RENAME TO traffic_daily;
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

function migrateHarnessPolicy(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'harness_policy_removed_v1'").get();
  if (done) return;
  const policyRow = db.prepare("SELECT value FROM app_meta WHERE key = 'harness_policy'").get();
  const allowedRow = db.prepare("SELECT value FROM app_meta WHERE key = 'harness_allowed_owners'").get();
  const policy = policyRow ? String(policyRow.value || '') : '';
  let allowed = [];
  if (allowedRow) {
    try {
      const parsed = JSON.parse(allowedRow.value || '[]');
      if (Array.isArray(parsed)) allowed = parsed.map(Number).filter((id) => Number.isInteger(id) && id > 0);
    } catch {
      allowed = [];
    }
  }
  if (policy === 'all' || policy === 'selected') {
    const owners = db.prepare('SELECT id, is_admin, plan, harness_access_override, managed_access_override FROM owner').all();
    const grant = db.prepare(
      "UPDATE owner SET harness_access_override = 'allow' WHERE id = ? AND COALESCE(harness_access_override, '') = '' AND COALESCE(managed_access_override, '') <> 'allow'",
    );
    for (const owner of owners) {
      if (owner.is_admin) continue;
      const plan = owner.plan === 'pro' || owner.plan === 'max' ? owner.plan : 'free';
      if (plan !== 'free') continue;
      if (String(owner.harness_access_override || '').trim() !== '') continue;
      if (String(owner.managed_access_override || '') === 'allow') continue;
      if (policy === 'all' || allowed.includes(Number(owner.id))) grant.run(owner.id);
    }
  }
  db.prepare("DELETE FROM app_meta WHERE key IN ('harness_policy', 'harness_allowed_owners')").run();
  db.prepare(
    "INSERT INTO app_meta (key, value) VALUES ('harness_policy_removed_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'",
  ).run();
}

function migrateQuickChats(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'quick_sessions_v1'").get();
  if (done) return;
  db.transaction(() => {
    // Legacy Quick Chats were ordinary saved chats. They are removed once at the
    // upgrade; new Quick Chats live only in quick_sessions and disappear on close.
    const counts = {
      chats: db.prepare('SELECT COUNT(*) AS n FROM chats WHERE is_quick = 1').get().n,
      messages: db.prepare('SELECT COUNT(*) AS n FROM messages m JOIN chats c ON c.id = m.chat_id WHERE c.is_quick = 1').get().n,
      attachments: db.prepare('SELECT COUNT(*) AS n FROM attachments a JOIN chats c ON c.id = a.chat_id WHERE c.is_quick = 1').get().n,
      groups_moved: db.prepare("SELECT COUNT(*) AS n FROM chat_groups WHERE created_tab IN ('private', 'public', 'quick')").get().n,
    };
    db.prepare('DELETE FROM chats WHERE is_quick = 1').run();
    db.prepare("UPDATE chat_groups SET created_tab = 'chats' WHERE created_tab IN ('private', 'public', 'quick')").run();
    db.prepare("INSERT INTO app_meta (key, value) VALUES ('quick_sessions_v1', '1')").run();
    db.prepare("INSERT INTO app_meta (key, value) VALUES ('quick_migration_8_0_0', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(counts));
  })();
}

function migratePlanLadder(db) {
  const done = db.prepare("SELECT 1 AS found FROM app_meta WHERE key = 'plan_ladder_v2'").get();
  if (done) return;
  const guide = require('./relay-guide.json');
  const trialDays = Number(guide.facts && guide.facts.trial_days) || 30;
  const now = new Date();
  const nowIsoText = now.toISOString();
  const trialEnd = new Date(now.getTime() + trialDays * 86400000).toISOString();
  const killSwitch = db.prepare("SELECT value FROM app_meta WHERE key = 'new_trials_enabled'").get();
  const trialsEnabled = !killSwitch || String(killSwitch.value) !== '0';
  db.transaction(() => {
    if (trialsEnabled) {
      db.prepare(
        "UPDATE owner SET trial_started_at = ?, trial_ends_at = ?, trial_source = 'launch' " +
          "WHERE is_admin = 0 AND plan = 'free' AND trial_started_at IS NULL " +
          "AND COALESCE(harness_access_override, '') = '' AND COALESCE(managed_access_override, '') = ''",
      ).run(nowIsoText, trialEnd);
    }
    // Existing Pro accounts already had own-model Harness setup. New Pro accounts
    // do not; keep the old capability only for accounts that existed at launch.
    db.prepare(
      "UPDATE owner SET own_model_grandfathered = 1 WHERE is_admin = 0 AND plan = 'pro'",
    ).run();
    db.prepare(
      "UPDATE owner SET own_model_grandfathered = 1 WHERE is_admin = 0 AND plan = 'free' " +
        "AND (harness_access_override = 'allow' OR managed_access_override = 'allow')",
    ).run();
    db.prepare(
      "UPDATE owner SET plan_started_at = ? WHERE is_admin = 0 AND plan IN ('pro', 'max') AND plan_started_at IS NULL",
    ).run(nowIsoText);
    db.prepare(
      "INSERT INTO app_meta (key, value) VALUES ('new_trials_enabled', '1') ON CONFLICT(key) DO NOTHING",
    ).run();
    db.prepare(
      "INSERT INTO app_meta (key, value) VALUES ('plan_ladder_v2', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(nowIsoText);
  })();
}

function openDatabase(file) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  }
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(TABLES);
  migrateOwnerTable(db);
  migrateColumns(db);
  migrateStarterMessages(db);
  migrateQuickStarterMessage(db);
  migrateElaboratedStarterMessages(db);
  migrateUsefulReplyStarters(db);
  migrateManualSetupClarity(db);
  migrateManualRestorePrevious(db);
  migrateUnifiedStarterOrder(db);
  migratePlainLanguageStarters(db);
  migrateTrafficTable(db);
  migrateHarnessPolicy(db);
  migrateQuickChats(db);
  migratePlanLadder(db);
  const quickColumns = new Set(db.prepare('PRAGMA table_info(quick_sessions)').all().map((row) => row.name));
  if (!quickColumns.has('continue_nonce')) db.exec('ALTER TABLE quick_sessions ADD COLUMN continue_nonce TEXT');
  if (!quickColumns.has('continue_expires_at')) db.exec('ALTER TABLE quick_sessions ADD COLUMN continue_expires_at TEXT');
  db.exec(INDEXES);
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS push_subscriptions_owner_device ON push_subscriptions(owner_id, device_id) WHERE device_id IS NOT NULL',
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS messages_client_token ON messages(chat_id, client_token) WHERE client_token IS NOT NULL',
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS chats_client_token ON chats(owner_id, client_token) WHERE client_token IS NOT NULL',
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS harness_bindings_one_default ON harness_bindings(owner_id) WHERE is_default = 1',
  );
  return db;
}

module.exports = { openDatabase };
