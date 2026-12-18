'use strict';

const { nowIso } = require('./auth');

/**
 * All SQL lives here, every statement parameterised. Timestamps are ISO strings
 * in UTC; the renderer formats them in the server's local time zone.
 */
function createStore(db) {
  const q = {
    getOwner: db.prepare('SELECT * FROM owner WHERE id = 1'),
    updateOwnerUsername: db.prepare('UPDATE owner SET username = ? WHERE id = 1'),
    updateOwnerDisplayName: db.prepare('UPDATE owner SET display_name = ? WHERE id = 1'),
    updateOwnerPassword: db.prepare('UPDATE owner SET password_hash = ? WHERE id = 1'),
    deleteAllSessions: db.prepare('DELETE FROM sessions'),
    insertOwner: db.prepare(
      'INSERT INTO owner (id, username, display_name, password_hash, created_at) VALUES (1, ?, ?, ?, ?)',
    ),

    setRecoveryHash: db.prepare('UPDATE owner SET recovery_hash = ? WHERE id = 1'),
    insertResetToken: db.prepare(
      'INSERT INTO reset_tokens (id, owner_id, created_at, expires_at) VALUES (?, 1, ?, ?)',
    ),
    getResetToken: db.prepare('SELECT * FROM reset_tokens WHERE id = ?'),
    deleteResetToken: db.prepare('DELETE FROM reset_tokens WHERE id = ?'),
    deleteAllResetTokens: db.prepare('DELETE FROM reset_tokens'),
    deleteExpiredResetTokens: db.prepare('DELETE FROM reset_tokens WHERE expires_at <= ?'),
    insertSession: db.prepare(
      'INSERT INTO sessions (id, owner_id, csrf, created_at, expires_at) VALUES (?, 1, ?, ?, ?)',
    ),
    getSession: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
    deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

    listKeys: db.prepare(
      'SELECT id, name, key_prefix, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at ASC, id ASC',
    ),
    listActiveKeys: db.prepare(
      'SELECT id, name, key_prefix, created_at, revoked_at FROM api_keys WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC',
    ),
    getKey: db.prepare('SELECT * FROM api_keys WHERE id = ?'),
    insertKey: db.prepare('INSERT INTO api_keys (name, key_hash, key_prefix, created_at) VALUES (?, ?, ?, ?)'),
    keyByHash: db.prepare('SELECT * FROM api_keys WHERE key_hash = ?'),
    touchKey: db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?'),
    revokeKey: db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),

    listChats: db.prepare(`
      SELECT c.id, c.title, c.status, c.updated_at,
             CASE WHEN m.author_kind = 'owner'
               THEN (SELECT display_name FROM owner WHERE id = 1)
               ELSE m.author_name
             END AS last_author,
             m.body AS last_body, m.created_at AS last_at,
             (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count
      FROM chats c
      LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE chat_id = c.id)
      ORDER BY c.updated_at DESC, c.id DESC`),
    getChat: db.prepare('SELECT * FROM chats WHERE id = ?'),
    insertChat: db.prepare(
      "INSERT INTO chats (title, status, current_turn_key_id, created_at, updated_at) VALUES (?, 'open', ?, ?, ?)",
    ),
    setTurn: db.prepare('UPDATE chats SET current_turn_key_id = ? WHERE id = ?'),
    renameChat: db.prepare('UPDATE chats SET title = ? WHERE id = ?'),
    deleteChat: db.prepare('DELETE FROM chats WHERE id = ?'),
    touchChat: db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?'),
    closeChat: db.prepare("UPDATE chats SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?"),
    openChatsHeldBy: db.prepare("SELECT id FROM chats WHERE status = 'open' AND current_turn_key_id = ?"),

    listMessages: db.prepare(
      'SELECT id, author_kind, author_key_id, author_name, body, via, created_at FROM messages WHERE chat_id = ? ORDER BY id ASC',
    ),
    countMessages: db.prepare('SELECT COUNT(*) AS count FROM messages WHERE chat_id = ?'),
    insertMessage: db.prepare(
      'INSERT INTO messages (chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ),
    getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
  };

  const tx = (fn) => db.transaction(fn);

  return {
    raw: db,
    tx,

    getOwner: () => q.getOwner.get(),
    updateOwnerUsername: (username) => q.updateOwnerUsername.run(username),
    updateOwnerDisplayName: (displayName) => q.updateOwnerDisplayName.run(displayName),
    updateOwnerPassword: (hash) => q.updateOwnerPassword.run(hash),
    deleteAllSessions: () => q.deleteAllSessions.run(),
    createOwner: ({ username, displayName, passwordHash }) =>
      q.insertOwner.run(username, displayName, passwordHash, nowIso()),

    setRecoveryHash: (hash) => q.setRecoveryHash.run(hash),
    createResetToken: ({ id, expiresAt }) => q.insertResetToken.run(id, nowIso(), expiresAt),
    getResetToken: (id) => q.getResetToken.get(id),
    deleteResetToken: (id) => q.deleteResetToken.run(id),
    deleteAllResetTokens: () => q.deleteAllResetTokens.run(),
    deleteExpiredResetTokens: () => q.deleteExpiredResetTokens.run(nowIso()),

    createSession: ({ id, csrf, expiresAt }) => q.insertSession.run(id, csrf, nowIso(), expiresAt),
    getSession: (id) => q.getSession.get(id),
    deleteSession: (id) => q.deleteSession.run(id),
    deleteExpiredSessions: () => q.deleteExpiredSessions.run(nowIso()),

    listKeys: () => q.listKeys.all(),
    listActiveKeys: () => q.listActiveKeys.all(),
    getKey: (id) => q.getKey.get(id),
    keyByHash: (hash) => q.keyByHash.get(hash),
    touchKey: (id) => q.touchKey.run(nowIso(), id),
    revokeKey: (id) => q.revokeKey.run(nowIso(), id).changes > 0,
    createKey: ({ name, hash, prefix }) => {
      const info = q.insertKey.run(name, hash, prefix, nowIso());
      return Number(info.lastInsertRowid);
    },

    listChats: () => q.listChats.all(),
    getChat: (id) => q.getChat.get(id),
    createChat: ({ title, turnKeyId }) => {
      const now = nowIso();
      const info = q.insertChat.run(title, turnKeyId ?? null, now, now);
      return Number(info.lastInsertRowid);
    },
    setTurn: (chatId, keyId) => q.setTurn.run(keyId, chatId),
    renameChat: (chatId, title) => q.renameChat.run(title, chatId).changes > 0,
    deleteChat: (chatId) => q.deleteChat.run(chatId).changes > 0,
    touchChat: (chatId) => q.touchChat.run(nowIso(), chatId),
    closeChat: (chatId) => q.closeChat.run(nowIso(), nowIso(), chatId).changes > 0,
    openChatsHeldBy: (keyId) => q.openChatsHeldBy.all(keyId).map((row) => row.id),

    listMessages: (chatId) => q.listMessages.all(chatId),
    countMessages: (chatId) => q.countMessages.get(chatId).count,
    insertMessage: (message) => {
      const info = q.insertMessage.run(
        message.chatId,
        message.authorKind,
        message.authorKeyId ?? null,
        message.authorName,
        message.body,
        message.via,
        nowIso(),
      );
      return q.getMessage.get(Number(info.lastInsertRowid));
    },
  };
}

module.exports = { createStore };
