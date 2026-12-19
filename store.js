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
    updateOwnerStarterMessages: db.prepare('UPDATE owner SET starter_message = ?, starter_manual = ?, starter_slow = ? WHERE id = 1'),
    updateOwnerShareMessage: db.prepare('UPDATE owner SET share_message = ? WHERE id = 1'),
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
    clearKeyMessageRefs: db.prepare('UPDATE messages SET author_key_id = NULL WHERE author_key_id = ?'),
    clearKeyTurnRefs: db.prepare('UPDATE chats SET current_turn_key_id = NULL WHERE current_turn_key_id = ?'),
    deleteRevokedKey: db.prepare('DELETE FROM api_keys WHERE id = ? AND revoked_at IS NOT NULL'),

    listChats: db.prepare(`
      SELECT c.id, c.title, c.status, c.current_turn_key_id, c.updated_at,
             CASE WHEN m.author_kind = 'owner'
               THEN (SELECT display_name FROM owner WHERE id = 1)
               ELSE m.author_name
             END AS last_author,
             m.body AS last_body, m.created_at AS last_at,
             (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count,
             s.token AS share_token
      FROM chats c
      LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE chat_id = c.id)
      LEFT JOIN chat_shares s ON s.chat_id = c.id
      ORDER BY c.updated_at DESC, c.id DESC`),
    getShare: db.prepare('SELECT chat_id, token, created_at FROM chat_shares WHERE chat_id = ?'),
    insertShare: db.prepare('INSERT INTO chat_shares (chat_id, token, created_at) VALUES (?, ?, ?)'),
    deleteShare: db.prepare('DELETE FROM chat_shares WHERE chat_id = ?'),
    getSharedChat: db.prepare(
      "SELECT c.*, s.token AS share_token FROM chat_shares s JOIN chats c ON c.id = s.chat_id WHERE s.token = ? AND c.status = 'closed'",
    ),
    listPublicChats: db.prepare(`
      SELECT c.id, c.title, c.status, c.created_at, c.updated_at, s.token AS share_token, s.created_at AS shared_at,
             (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count,
             (SELECT body FROM messages WHERE chat_id = c.id ORDER BY id ASC LIMIT 1) AS first_body
      FROM chat_shares s
      JOIN chats c ON c.id = s.chat_id
      WHERE c.status = 'closed'
      ORDER BY s.created_at DESC, c.id DESC`),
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
    hasAgentMessage: db.prepare("SELECT 1 AS found FROM messages WHERE chat_id = ? AND author_kind = 'agent' LIMIT 1"),
    firstAgentMessage: db.prepare(
      "SELECT author_key_id FROM messages WHERE chat_id = ? AND author_kind = 'agent' ORDER BY id ASC LIMIT 1",
    ),
    countMessages: db.prepare('SELECT COUNT(*) AS count FROM messages WHERE chat_id = ?'),
    insertMessage: db.prepare(
      'INSERT INTO messages (chat_id, author_kind, author_key_id, author_name, body, via, client_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
    getMessageByClientToken: db.prepare(
      'SELECT * FROM messages WHERE chat_id = ? AND client_token = ? LIMIT 1',
    ),
    deleteOwnerMessage: db.prepare(
      "DELETE FROM messages WHERE id = ? AND chat_id = ? AND author_kind = 'owner'",
    ),
    listAttachmentsByChat: db.prepare(
      'SELECT id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at FROM attachments WHERE chat_id = ? ORDER BY id ASC',
    ),
    getAttachment: db.prepare(
      'SELECT id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at FROM attachments WHERE id = ? AND chat_id = ?',
    ),
    insertAttachment: db.prepare(
      'INSERT INTO attachments (chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getAttachmentRow: db.prepare('SELECT * FROM attachments WHERE id = ?'),
    listMessageAttachments: db.prepare(
      'SELECT id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at FROM attachments WHERE chat_id = ? AND message_id = ? ORDER BY id ASC',
    ),
    listChatAttachmentNames: db.prepare('SELECT stored_name FROM attachments WHERE chat_id = ?'),
    insertStagedAttachment: db.prepare(
      'INSERT INTO staged_attachments (token, chat_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getStagedAttachment: db.prepare('SELECT * FROM staged_attachments WHERE token = ?'),
    deleteStagedAttachment: db.prepare('DELETE FROM staged_attachments WHERE token = ?'),
    listStagedAttachmentNames: db.prepare('SELECT stored_name FROM staged_attachments WHERE chat_id = ?'),
    listStagedBefore: db.prepare('SELECT token, stored_name FROM staged_attachments WHERE created_at < ?'),
  };

  const tx = (fn) => db.transaction(fn);

  return {
    raw: db,
    tx,

    getOwner: () => q.getOwner.get(),
    updateOwnerUsername: (username) => q.updateOwnerUsername.run(username),
    updateOwnerDisplayName: (displayName) => q.updateOwnerDisplayName.run(displayName),
    updateOwnerPassword: (hash) => q.updateOwnerPassword.run(hash),
    updateOwnerStarterMessages: ({ quick, manual, slow }) => q.updateOwnerStarterMessages.run(quick, manual, slow),
    updateOwnerShareMessage: (message) => q.updateOwnerShareMessage.run(message),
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
    deleteRevokedKey: (id) =>
      db.transaction(() => {
        q.clearKeyMessageRefs.run(id);
        q.clearKeyTurnRefs.run(id);
        return q.deleteRevokedKey.run(id).changes > 0;
      })(),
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
    getShare: (chatId) => q.getShare.get(chatId) || null,
    createShare: ({ chatId, token }) => q.insertShare.run(chatId, token, nowIso()),
    deleteShare: (chatId) => q.deleteShare.run(chatId).changes > 0,
    getSharedChat: (token) => q.getSharedChat.get(token) || null,
    listPublicChats: () => q.listPublicChats.all(),

    listMessages: (chatId) => q.listMessages.all(chatId),
    hasAgentMessage: (chatId) => Boolean(q.hasAgentMessage.get(chatId)),
    firstAgentKeyId: (chatId) => {
      const row = q.firstAgentMessage.get(chatId);
      return row ? row.author_key_id : null;
    },
    countMessages: (chatId) => q.countMessages.get(chatId).count,
    insertMessage: (message) => {
      const info = q.insertMessage.run(
        message.chatId,
        message.authorKind,
        message.authorKeyId ?? null,
        message.authorName,
        message.body,
        message.via,
        message.clientToken ?? null,
        nowIso(),
      );
      return q.getMessage.get(Number(info.lastInsertRowid));
    },
    getMessageByClientToken: (chatId, clientToken) => q.getMessageByClientToken.get(chatId, clientToken) || null,
    deleteOwnerMessage: (chatId, messageId) => q.deleteOwnerMessage.run(messageId, chatId).changes > 0,
    listAttachmentsByChat: (chatId) => q.listAttachmentsByChat.all(chatId),
    getAttachment: (chatId, attachmentId) => q.getAttachment.get(attachmentId, chatId) || null,
    insertAttachment: (attachment) => {
      const info = q.insertAttachment.run(
        attachment.chatId,
        attachment.messageId,
        attachment.filename,
        attachment.storedName,
        attachment.mimeType,
        attachment.size,
        attachment.storedSize ?? attachment.size,
        attachment.originalSize ?? attachment.size,
        attachment.compression || '',
        attachment.optimization || '',
        attachment.kind,
        nowIso(),
      );
      return q.getAttachmentRow.get(Number(info.lastInsertRowid));
    },
    listMessageAttachments: (chatId, messageId) => q.listMessageAttachments.all(chatId, messageId),
    listChatAttachmentNames: (chatId) => q.listChatAttachmentNames.all(chatId).map((row) => row.stored_name),
    createStagedAttachment: (item) => {
      q.insertStagedAttachment.run(
        item.token,
        item.chatId ?? null,
        item.filename,
        item.storedName,
        item.mimeType,
        item.size,
        item.storedSize ?? item.size,
        item.originalSize ?? item.size,
        item.compression || '',
        item.optimization || '',
        item.kind,
        nowIso(),
      );
      return q.getStagedAttachment.get(item.token);
    },
    getStagedAttachment: (token) => q.getStagedAttachment.get(token) || null,
    deleteStagedAttachment: (token) => q.deleteStagedAttachment.run(token).changes > 0,
    listStagedAttachmentNames: (chatId) => q.listStagedAttachmentNames.all(chatId).map((row) => row.stored_name),
    listStagedBefore: (cutoff) => q.listStagedBefore.all(cutoff),
  };
}

module.exports = { createStore };
