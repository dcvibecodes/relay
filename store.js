'use strict';

const { nowIso } = require('./auth');

/**
 * All SQL lives here, every statement parameterised. Timestamps are ISO strings
 * in UTC; the renderer formats them in the server's local time zone. Every
 * tenant-owned row is scoped by owner_id; callers must pass the signed-in
 * account id and never read across accounts.
 */
function createStore(db) {
  const chatSelect = `
    SELECT c.id, c.owner_id, c.title, c.status, c.current_turn_key_id, c.mode, c.pinned, c.is_quick, c.title_owner_set, c.title_initialized, c.group_id, c.chat_retention_days, c.message_retention_days, c.updated_at,
           c.owner_last_read_message_id, c.owner_prev_read_message_id,
           CASE WHEN m.author_kind = 'owner'
             THEN (SELECT display_name FROM owner WHERE owner.id = c.owner_id)
             ELSE m.author_name
           END AS last_author,
           m.body AS last_body, m.created_at AS last_at,
           COALESCE(m.id, 0) AS latest_message_id,
           (SELECT COUNT(*) FROM messages WHERE chat_id = c.id AND owner_id = c.owner_id) AS message_count,
           (SELECT COUNT(*) FROM messages WHERE chat_id = c.id AND owner_id = c.owner_id AND author_kind = 'agent') AS agent_message_count,
           (SELECT COUNT(*) FROM messages AS unread
             WHERE unread.chat_id = c.id AND unread.owner_id = c.owner_id
               AND unread.author_kind = 'agent' AND unread.id > c.owner_last_read_message_id) AS unread_count,
           s.token AS share_token, s.created_at AS shared_at
    FROM chats c
    LEFT JOIN messages m ON m.id = (SELECT MAX(id) FROM messages WHERE chat_id = c.id AND owner_id = c.owner_id)
    LEFT JOIN chat_shares s ON s.chat_id = c.id`;
  const q = {
    countOwners: db.prepare('SELECT COUNT(*) AS n FROM owner'),
    getOwner: db.prepare('SELECT * FROM owner WHERE id = ?'),
    getOwnerByUsername: db.prepare('SELECT * FROM owner WHERE username = ?'),
    getOwnerByRecoveryHash: db.prepare('SELECT * FROM owner WHERE recovery_hash = ?'),
    insertOwner: db.prepare(
      'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at) VALUES (?, ?, ?, ?, ?)',
    ),
    updateOwnerUsername: db.prepare('UPDATE owner SET username = ? WHERE id = ?'),
    updateOwnerDisplayName: db.prepare('UPDATE owner SET display_name = ? WHERE id = ?'),
    updateOwnerPassword: db.prepare('UPDATE owner SET password_hash = ? WHERE id = ?'),
    updateOwnerStarterMessages: db.prepare(
      'UPDATE owner SET starter_message = ?, starter_manual = ?, starter_slow = ?, starter_free = ? WHERE id = ?',
    ),
    updateOwnerShareMessage: db.prepare('UPDATE owner SET share_message = ? WHERE id = ?'),
    updateOwnerRetention: db.prepare('UPDATE owner SET chat_retention_days = ? WHERE id = ?'),
    updateOwnerMessageRetention: db.prepare('UPDATE owner SET message_retention_days = ? WHERE id = ?'),
    updateOwnerQuickChats: db.prepare('UPDATE owner SET quick_agent_key_id = ?, quick_retention_days = ?, quick_open_on = ? WHERE id = ?'),
    updateOwnerTimezone: db.prepare('UPDATE owner SET timezone = ? WHERE id = ?'),
    retentionCandidates: db.prepare(`
      SELECT c.id FROM chats c
      WHERE c.owner_id = ? AND c.pinned = 0 AND c.is_quick = 0 AND c.chat_retention_days IS NULL AND c.updated_at < ?
        AND NOT EXISTS (SELECT 1 FROM chat_shares s WHERE s.chat_id = c.id)
      ORDER BY c.updated_at ASC`),
    chatRetentionRows: db.prepare(`
      SELECT c.id, c.is_quick, c.chat_retention_days, c.updated_at, c.created_at,
             COALESCE(
               (SELECT MAX(m.created_at) FROM messages m WHERE m.chat_id = c.id AND m.owner_id = c.owner_id),
               c.created_at
             ) AS last_at
      FROM chats c
      WHERE c.owner_id = ? AND c.pinned = 0
        AND NOT EXISTS (SELECT 1 FROM chat_shares s WHERE s.chat_id = c.id)
      ORDER BY c.id ASC`),
    ownersWithQuickChats: db.prepare(`
      SELECT DISTINCT o.id, o.quick_retention_days
      FROM owner o
      JOIN chats c ON c.owner_id = o.id AND c.is_quick = 1 AND c.pinned = 0`),
    ownersWithRetention: db.prepare(`
      SELECT DISTINCT o.id, o.chat_retention_days
      FROM owner o
      LEFT JOIN chats c ON c.owner_id = o.id AND c.is_quick = 0 AND c.chat_retention_days IS NOT NULL
      WHERE o.chat_retention_days IS NOT NULL OR c.id IS NOT NULL`),
    ownersWithMessageRetention: db.prepare(`
      SELECT DISTINCT o.id, o.message_retention_days
      FROM owner o
      LEFT JOIN chats c ON c.owner_id = o.id AND c.message_retention_days IS NOT NULL
      WHERE o.message_retention_days IS NOT NULL OR c.id IS NOT NULL`),
    setChatChatRetention: db.prepare('UPDATE chats SET chat_retention_days = ? WHERE id = ? AND owner_id = ?'),
    setChatMessageRetention: db.prepare('UPDATE chats SET message_retention_days = ? WHERE id = ? AND owner_id = ?'),
    countMessagesOlderThan: db.prepare(
      'SELECT COUNT(*) AS n FROM messages WHERE owner_id = ? AND chat_id = ? AND created_at < ?',
    ),
    countMessagesOlderThanOwner: db.prepare(`
      SELECT COUNT(*) AS n
      FROM messages m
      JOIN chats c ON c.id = m.chat_id AND c.owner_id = m.owner_id
      WHERE m.owner_id = ? AND c.message_retention_days IS NULL AND m.created_at < ?
        AND NOT EXISTS (SELECT 1 FROM chat_shares s WHERE s.chat_id = c.id)`),
    listOldMessageAttachmentNames: db.prepare(`
      SELECT a.stored_name
      FROM attachments a
      JOIN messages m ON m.id = a.message_id AND m.owner_id = a.owner_id
      WHERE a.owner_id = ? AND a.chat_id = ? AND m.created_at < ?`),
    deleteMessagesOlderThan: db.prepare(
      'DELETE FROM messages WHERE owner_id = ? AND chat_id = ? AND created_at < ?',
    ),
    setRecoveryHash: db.prepare('UPDATE owner SET recovery_hash = ? WHERE id = ?'),

    insertResetToken: db.prepare(
      'INSERT INTO reset_tokens (id, owner_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ),
    getResetToken: db.prepare('SELECT * FROM reset_tokens WHERE id = ?'),
    deleteResetToken: db.prepare('DELETE FROM reset_tokens WHERE id = ?'),
    deleteOwnerResetTokens: db.prepare('DELETE FROM reset_tokens WHERE owner_id = ?'),
    deleteAllResetTokens: db.prepare('DELETE FROM reset_tokens'),
    deleteExpiredResetTokens: db.prepare('DELETE FROM reset_tokens WHERE expires_at <= ?'),

    insertSession: db.prepare(
      'INSERT INTO sessions (id, owner_id, csrf, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
    ),
    getSession: db.prepare('SELECT * FROM sessions WHERE id = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE id = ?'),
    deleteOwnerSessions: db.prepare('DELETE FROM sessions WHERE owner_id = ?'),
    deleteAllSessions: db.prepare('DELETE FROM sessions'),
    deleteExpiredSessions: db.prepare('DELETE FROM sessions WHERE expires_at <= ?'),

    listKeys: db.prepare(
      'SELECT id, owner_id, name, key_prefix, can_create_chats, created_at, last_used_at, last_seen_at, revoked_at FROM api_keys WHERE owner_id = ? ORDER BY created_at ASC, id ASC',
    ),
    listActiveKeys: db.prepare(
      'SELECT id, owner_id, name, key_prefix, can_create_chats, created_at, last_seen_at, revoked_at FROM api_keys WHERE owner_id = ? AND revoked_at IS NULL ORDER BY created_at ASC, id ASC',
    ),
    getKey: db.prepare('SELECT * FROM api_keys WHERE id = ? AND owner_id = ?'),
    keyByHash: db.prepare('SELECT * FROM api_keys WHERE key_hash = ?'),
    insertKey: db.prepare(
      'INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, can_create_chats, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    setKeyCanCreateChats: db.prepare(
      'UPDATE api_keys SET can_create_chats = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL',
    ),
    renameKey: db.prepare(
      'UPDATE api_keys SET name = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL',
    ),
    insertKeyRename: db.prepare(
      'INSERT INTO api_key_renames (owner_id, key_id, old_name, new_name, renamed_at) VALUES (?, ?, ?, ?, ?)',
    ),
    listKeyRenames: db.prepare(
      'SELECT id, owner_id, key_id, old_name, new_name, renamed_at FROM api_key_renames WHERE owner_id = ? ORDER BY id DESC',
    ),
    touchKey: db.prepare('UPDATE api_keys SET last_used_at = ?, last_seen_at = ? WHERE id = ?'),
    revokeKey: db.prepare(
      'UPDATE api_keys SET revoked_at = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL',
    ),
    clearKeyMessageRefs: db.prepare('UPDATE messages SET author_key_id = NULL WHERE author_key_id = ?'),
    clearKeyTurnRefs: db.prepare('UPDATE chats SET current_turn_key_id = NULL WHERE current_turn_key_id = ?'),
    deleteRevokedKey: db.prepare(
      'DELETE FROM api_keys WHERE id = ? AND owner_id = ? AND revoked_at IS NOT NULL',
    ),

    listChatGroups: db.prepare(
      'SELECT * FROM chat_groups WHERE owner_id = ? ORDER BY created_at ASC, id ASC',
    ),
    getChatGroup: db.prepare('SELECT * FROM chat_groups WHERE id = ? AND owner_id = ?'),
    findChatGroupByName: db.prepare('SELECT * FROM chat_groups WHERE owner_id = ? AND lower(name) = lower(?) LIMIT 1'),
    insertChatGroup: db.prepare(
      'INSERT INTO chat_groups (owner_id, name, created_tab, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ),
    renameChatGroup: db.prepare(
      'UPDATE chat_groups SET name = ?, updated_at = ? WHERE id = ? AND owner_id = ?',
    ),
    deleteChatGroup: db.prepare('DELETE FROM chat_groups WHERE id = ? AND owner_id = ?'),
    clearChatGroupRefs: db.prepare('UPDATE chats SET group_id = NULL WHERE group_id = ? AND owner_id = ?'),
    setChatGroup: db.prepare('UPDATE chats SET group_id = ? WHERE id = ? AND owner_id = ?'),
    listChats: db.prepare(`${chatSelect}
      WHERE c.owner_id = ? AND c.is_quick = 0
      ORDER BY c.pinned DESC, c.updated_at DESC, c.id DESC`),
    getOwnerUnreadTotal: db.prepare(`
      SELECT COALESCE(SUM((
        SELECT COUNT(*) FROM messages AS unread
        WHERE unread.chat_id = c.id AND unread.owner_id = c.owner_id
          AND unread.author_kind = 'agent' AND unread.id > c.owner_last_read_message_id
      )), 0) AS total
      FROM chats c
      WHERE c.owner_id = ? AND c.is_quick = 0`),
    getChatSummary: db.prepare(`${chatSelect}
      WHERE c.id = ? AND c.owner_id = ?`),
    searchChats: db.prepare(`
      SELECT c.id, c.title,
             CASE
               WHEN c.title LIKE ? ESCAPE '\\' THEN 0
               WHEN CAST(c.id AS TEXT) = ? THEN 1
               ELSE 2
             END AS rank_group,
             (SELECT MAX(m.id) FROM messages m
               WHERE m.chat_id = c.id AND m.owner_id = c.owner_id
                 AND m.deleted_at IS NULL
                 AND m.body LIKE ? ESCAPE '\\') AS matched_message_id,
             c.updated_at
      FROM chats c
      WHERE c.owner_id = ? AND c.is_quick = 0
        AND (
          c.title LIKE ? ESCAPE '\\'
          OR CAST(c.id AS TEXT) = ?
          OR EXISTS (
            SELECT 1 FROM messages m
            WHERE m.chat_id = c.id AND m.owner_id = c.owner_id
              AND m.deleted_at IS NULL
              AND m.body LIKE ? ESCAPE '\\'
          )
        )
      ORDER BY rank_group ASC, matched_message_id DESC, c.updated_at DESC, c.id DESC
      LIMIT ?`),
    searchChatsForKey: db.prepare(`
      SELECT c.id, c.title, c.status, c.mode, c.is_quick, c.updated_at,
             CASE WHEN c.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END AS rank_group,
             (SELECT MAX(m.id) FROM messages m
               WHERE m.chat_id = c.id AND m.owner_id = c.owner_id
                 AND m.deleted_at IS NULL
                 AND m.body LIKE ? ESCAPE '\\') AS matched_message_id,
             (SELECT m.body FROM messages m
               WHERE m.chat_id = c.id AND m.owner_id = c.owner_id
                 AND m.deleted_at IS NULL
                 AND m.body LIKE ? ESCAPE '\\'
               ORDER BY m.id DESC LIMIT 1) AS matched_body
      FROM chats c
      WHERE c.owner_id = ? AND c.is_quick = 0
        AND EXISTS (
          SELECT 1 FROM chat_participants p
          JOIN api_keys k ON k.id = p.key_id
          WHERE p.chat_id = c.id AND p.key_id = ? AND k.revoked_at IS NULL
        )
        AND (
          c.title LIKE ? ESCAPE '\\'
          OR EXISTS (
            SELECT 1 FROM messages m
            WHERE m.chat_id = c.id AND m.owner_id = c.owner_id
              AND m.deleted_at IS NULL
              AND m.body LIKE ? ESCAPE '\\'
          )
        )
      ORDER BY rank_group ASC, matched_message_id DESC, c.updated_at DESC, c.id DESC
      LIMIT ?`),
    listChatsForKey: db.prepare(`${chatSelect}
      LEFT JOIN quick_sessions qs ON qs.chat_id = c.id
      WHERE c.owner_id = ?
        AND (c.is_quick = 0 OR qs.state IN ('starting', 'active'))
        AND EXISTS (
          SELECT 1 FROM chat_participants p
          JOIN api_keys k ON k.id = p.key_id
          WHERE p.chat_id = c.id AND p.key_id = ? AND k.revoked_at IS NULL
        )
      ORDER BY c.pinned DESC, c.updated_at DESC, c.id DESC`),
    getShare: db.prepare(
      'SELECT s.chat_id, s.token, s.created_at FROM chat_shares s JOIN chats c ON c.id = s.chat_id WHERE s.chat_id = ? AND c.owner_id = ?',
    ),
    insertShare: db.prepare(
      'INSERT INTO chat_shares (chat_id, token, created_at) SELECT id, ?, ? FROM chats WHERE id = ? AND owner_id = ?',
    ),
    deleteShare: db.prepare(
      'DELETE FROM chat_shares WHERE chat_id = ? AND EXISTS (SELECT 1 FROM chats WHERE id = ? AND owner_id = ?)',
    ),
    getSharedChat: db.prepare(
      "SELECT c.*, s.token AS share_token FROM chat_shares s JOIN chats c ON c.id = s.chat_id WHERE s.token = ? AND c.status = 'closed'",
    ),
    listPublicChats: db.prepare(`
      SELECT c.id, c.title, c.status, c.created_at, c.updated_at, s.token AS share_token, s.created_at AS shared_at,
             (SELECT COUNT(*) FROM messages WHERE chat_id = c.id) AS message_count,
             (SELECT body FROM messages WHERE chat_id = c.id ORDER BY id ASC LIMIT 1) AS first_body
      FROM chat_shares s
      JOIN chats c ON c.id = s.chat_id
      JOIN owner o ON o.id = c.owner_id
      WHERE c.status = 'closed' AND o.is_admin = 1 AND c.listed = 1 AND c.is_quick = 0
      ORDER BY s.created_at DESC, c.id DESC`),
    getChat: db.prepare('SELECT * FROM chats WHERE id = ? AND owner_id = ?'),
    latestMessageId: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE owner_id = ? AND chat_id = ?'),
    lastMessageAt: db.prepare('SELECT MAX(created_at) AS at FROM messages WHERE owner_id = ? AND chat_id = ?'),
    markChatRead: db.prepare(`
      UPDATE chats
      SET owner_prev_read_message_id = CASE
            WHEN EXISTS (
              SELECT 1 FROM messages AS unread_agent
              WHERE unread_agent.chat_id = chats.id
                AND unread_agent.owner_id = chats.owner_id
                AND unread_agent.author_kind = 'agent'
                AND unread_agent.id > chats.owner_last_read_message_id
            ) THEN owner_last_read_message_id
            ELSE owner_prev_read_message_id
          END,
          owner_last_read_message_id = (
            SELECT COALESCE(MAX(id), 0) FROM messages WHERE chat_id = chats.id AND owner_id = chats.owner_id
          )
      WHERE id = ? AND owner_id = ?
        AND owner_last_read_message_id < (
          SELECT COALESCE(MAX(id), 0) FROM messages WHERE chat_id = chats.id AND owner_id = chats.owner_id
        )`),
    markChatUnread: db.prepare(`
      UPDATE chats
      SET owner_last_read_message_id = CASE
            WHEN owner_prev_read_message_id < owner_last_read_message_id
              AND EXISTS (
                SELECT 1 FROM messages AS prev_unread
                WHERE prev_unread.chat_id = chats.id
                  AND prev_unread.owner_id = chats.owner_id
                  AND prev_unread.author_kind = 'agent'
                  AND prev_unread.id > chats.owner_prev_read_message_id
              )
            THEN owner_prev_read_message_id
            ELSE COALESCE((
              SELECT MAX(m.id) FROM messages AS m
              WHERE m.chat_id = chats.id
                AND m.owner_id = chats.owner_id
                AND m.id < (
                  SELECT MAX(a.id) FROM messages AS a
                  WHERE a.chat_id = chats.id
                    AND a.owner_id = chats.owner_id
                    AND a.author_kind = 'agent'
                )
            ), 0)
          END
      WHERE id = ? AND owner_id = ?
        AND EXISTS (
          SELECT 1 FROM messages AS any_agent
          WHERE any_agent.chat_id = chats.id
            AND any_agent.owner_id = chats.owner_id
            AND any_agent.author_kind = 'agent'
        )`),
    getChatForParticipant: db.prepare(`
      SELECT c.*,
             COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.chat_id = c.id AND m.owner_id = c.owner_id), 0) AS latest_message_id
      FROM chats c
      WHERE c.id = ? AND c.owner_id = ?
        AND EXISTS (
          SELECT 1 FROM chat_participants p
          JOIN api_keys k ON k.id = p.key_id
          WHERE p.chat_id = c.id AND p.key_id = ? AND k.revoked_at IS NULL
        )`),
    listChatParticipantKeys: db.prepare(`
      SELECT k.id, k.owner_id, k.name, k.created_at, k.last_seen_at, k.revoked_at
      FROM chat_participants p
      JOIN chats c ON c.id = p.chat_id AND c.owner_id = ?
      JOIN api_keys k ON k.id = p.key_id AND k.owner_id = c.owner_id
      WHERE p.chat_id = ? AND k.revoked_at IS NULL
      ORDER BY k.created_at ASC, k.id ASC`),
    listChatParticipantKeyIds: db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ?'),
    deleteChatParticipant: db.prepare('DELETE FROM chat_participants WHERE chat_id = ? AND key_id = ?'),
    insertChatParticipantAtLatest: db.prepare(`
      INSERT OR IGNORE INTO chat_participants (chat_id, key_id, added_at, last_seen_message_id)
      VALUES (?, ?, ?, COALESCE((SELECT MAX(id) FROM messages WHERE chat_id = ?), 0))`),
    getKeyChatParticipantCursor: db.prepare(`
      SELECT p.last_seen_message_id
      FROM chat_participants p
      JOIN chats c ON c.id = p.chat_id AND c.owner_id = ?
      WHERE p.chat_id = ? AND p.key_id = ?`),
    setKeyChatCursor: db.prepare(`
      UPDATE chat_participants
      SET last_seen_message_id = ?
      WHERE chat_id = ? AND key_id = ? AND last_seen_message_id < ?`),
    listKeyChatStats: db.prepare(`
      SELECT cp.chat_id,
             cp.last_seen_message_id AS last_seen_message_id,
             COUNT(u.id) AS unread_count,
             COALESCE(SUM(CASE WHEN u.id IS NOT NULL AND (
               EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.message_id = u.id AND mm.key_id = cp.key_id)
               OR EXISTS (SELECT 1 FROM messages rm WHERE rm.id = u.reply_to_message_id AND rm.author_key_id = cp.key_id)
             ) THEN 1 ELSE 0 END), 0) AS attention_count,
             (SELECT COUNT(*) FROM agent_attention att
               WHERE att.owner_id = c.owner_id AND att.chat_id = cp.chat_id
                 AND att.key_id = cp.key_id AND att.resolved_at IS NULL) AS unresolved_attention_count
      FROM chat_participants cp
      JOIN chats c ON c.id = cp.chat_id AND c.owner_id = ?
      LEFT JOIN messages u ON u.chat_id = cp.chat_id AND u.owner_id = c.owner_id
        AND u.id > cp.last_seen_message_id
        AND (u.author_key_id IS NULL OR u.author_key_id <> cp.key_id)
      WHERE cp.key_id = ?
      GROUP BY cp.chat_id`),
    getKeyChatStat: db.prepare(`
      SELECT cp.chat_id,
             cp.last_seen_message_id AS last_seen_message_id,
             COUNT(u.id) AS unread_count,
             COALESCE(SUM(CASE WHEN u.id IS NOT NULL AND (
               EXISTS (SELECT 1 FROM message_mentions mm WHERE mm.message_id = u.id AND mm.key_id = cp.key_id)
               OR EXISTS (SELECT 1 FROM messages rm WHERE rm.id = u.reply_to_message_id AND rm.author_key_id = cp.key_id)
             ) THEN 1 ELSE 0 END), 0) AS attention_count,
             (SELECT COUNT(*) FROM agent_attention att
               WHERE att.owner_id = c.owner_id AND att.chat_id = cp.chat_id
                 AND att.key_id = cp.key_id AND att.resolved_at IS NULL) AS unresolved_attention_count
      FROM chat_participants cp
      JOIN chats c ON c.id = cp.chat_id AND c.owner_id = ?
      LEFT JOIN messages u ON u.chat_id = cp.chat_id AND u.owner_id = c.owner_id
        AND u.id > cp.last_seen_message_id
        AND (u.author_key_id IS NULL OR u.author_key_id <> cp.key_id)
      WHERE cp.chat_id = ? AND cp.key_id = ?
      GROUP BY cp.chat_id`),
    insertChat: db.prepare(
      "INSERT INTO chats (owner_id, title, title_initialized, status, current_turn_key_id, mode, pinned, is_quick, client_token, created_at, updated_at) VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)",
    ),
    getChatByClientToken: db.prepare(
      'SELECT * FROM chats WHERE owner_id = ? AND client_token = ? LIMIT 1',
    ),
    insertChatParticipant: db.prepare(
      'INSERT OR IGNORE INTO chat_participants (chat_id, key_id, added_at) VALUES (?, ?, ?)',
    ),
    deleteChatParticipants: db.prepare(
      'DELETE FROM chat_participants WHERE chat_id = ? AND EXISTS (SELECT 1 FROM chats WHERE id = ? AND owner_id = ?)',
    ),
    setTurn: db.prepare('UPDATE chats SET current_turn_key_id = ? WHERE id = ? AND owner_id = ?'),
    setChatMode: db.prepare('UPDATE chats SET mode = ? WHERE id = ? AND owner_id = ?'),
    setChatPinned: db.prepare('UPDATE chats SET pinned = ? WHERE id = ? AND owner_id = ?'),
    renameChat: db.prepare('UPDATE chats SET title = ?, title_initialized = 1 WHERE id = ? AND owner_id = ?'),
    renameChatByOwner: db.prepare('UPDATE chats SET title = ?, title_owner_set = 1, title_initialized = 1 WHERE id = ? AND owner_id = ?'),
    deleteChat: db.prepare('DELETE FROM chats WHERE id = ? AND owner_id = ?'),
    touchChat: db.prepare('UPDATE chats SET updated_at = ? WHERE id = ? AND owner_id = ?'),
    closeChat: db.prepare(
      "UPDATE chats SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ? AND owner_id = ?",
    ),
    openChatsHeldBy: db.prepare(
      "SELECT id FROM chats WHERE status = 'open' AND owner_id = ? AND current_turn_key_id = ?",
    ),

    listMessages: db.prepare(`
      SELECT m.id, m.owner_id, m.chat_id, m.author_kind, m.author_key_id, m.author_name, m.body, m.via,
             m.deleted_at, m.reply_to_message_id, m.created_at,
             p.id AS reply_id,
             p.author_kind AS reply_author_kind,
             p.author_name AS reply_author_name,
             p.body AS reply_body,
             p.deleted_at AS reply_deleted_at,
             p.created_at AS reply_created_at
      FROM messages m
      LEFT JOIN messages p
        ON p.id = m.reply_to_message_id AND p.chat_id = m.chat_id AND p.owner_id = m.owner_id
      WHERE m.owner_id = ? AND m.chat_id = ?
      ORDER BY m.id ASC`),
    listMessagesLatest: db.prepare(`
      SELECT m.id, m.owner_id, m.chat_id, m.author_kind, m.author_key_id, m.author_name, m.body, m.via,
             m.client_token, m.deleted_at, m.reply_to_message_id, m.created_at,
             p.id AS reply_id,
             p.author_kind AS reply_author_kind,
             p.author_name AS reply_author_name,
             p.body AS reply_body,
             p.deleted_at AS reply_deleted_at,
             p.created_at AS reply_created_at
      FROM messages m
      LEFT JOIN messages p
        ON p.id = m.reply_to_message_id AND p.chat_id = m.chat_id AND p.owner_id = m.owner_id
      WHERE m.owner_id = ? AND m.chat_id = ?
      ORDER BY m.id DESC
      LIMIT ?`),
    listMessagesBefore: db.prepare(`
      SELECT m.id, m.owner_id, m.chat_id, m.author_kind, m.author_key_id, m.author_name, m.body, m.via,
             m.client_token, m.deleted_at, m.reply_to_message_id, m.created_at,
             p.id AS reply_id,
             p.author_kind AS reply_author_kind,
             p.author_name AS reply_author_name,
             p.body AS reply_body,
             p.deleted_at AS reply_deleted_at,
             p.created_at AS reply_created_at
      FROM messages m
      LEFT JOIN messages p
        ON p.id = m.reply_to_message_id AND p.chat_id = m.chat_id AND p.owner_id = m.owner_id
      WHERE m.owner_id = ? AND m.chat_id = ? AND m.id < ?
      ORDER BY m.id DESC
      LIMIT ?`),
    countMessages: db.prepare('SELECT COUNT(*) AS count FROM messages WHERE owner_id = ? AND chat_id = ?'),
    insertMessage: db.prepare(
      'INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, client_token, reply_to_message_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getMessage: db.prepare('SELECT * FROM messages WHERE id = ?'),
    getMessageForOwner: db.prepare('SELECT * FROM messages WHERE id = ? AND chat_id = ? AND owner_id = ?'),
    getMessageByClientToken: db.prepare(
      'SELECT * FROM messages WHERE owner_id = ? AND chat_id = ? AND client_token = ? LIMIT 1',
    ),
    getOwnerMessageByClientToken: db.prepare(
      'SELECT * FROM messages WHERE owner_id = ? AND client_token = ? ORDER BY id ASC LIMIT 1',
    ),
    deleteOwnerMessage: db.prepare(
      "DELETE FROM messages WHERE id = ? AND chat_id = ? AND owner_id = ? AND author_kind = 'owner'",
    ),
    softDeleteAgentMessage: db.prepare(
      "UPDATE messages SET body = ?, deleted_at = ? WHERE id = ? AND chat_id = ? AND owner_id = ? AND author_kind = 'agent' AND deleted_at IS NULL",
    ),
    listMessageReactions: db.prepare(`
      SELECT r.id, r.owner_id, r.chat_id, r.message_id, r.actor_kind, r.actor_key_id, r.reaction, r.created_at, r.updated_at,
             CASE WHEN r.actor_kind = 'owner' THEN o.display_name ELSE r.actor_name END AS display_name
      FROM message_reactions r
      JOIN owner o ON o.id = r.owner_id
      WHERE r.owner_id = ? AND r.chat_id = ?
      ORDER BY r.message_id ASC,
               CASE r.actor_kind WHEN 'owner' THEN 0 ELSE 1 END,
               display_name COLLATE NOCASE ASC,
               r.id ASC`),
    listMessageReactionsForMessage: db.prepare(`
      SELECT r.id, r.owner_id, r.chat_id, r.message_id, r.actor_kind, r.actor_key_id, r.reaction, r.created_at, r.updated_at,
             CASE WHEN r.actor_kind = 'owner' THEN o.display_name ELSE r.actor_name END AS display_name
      FROM message_reactions r
      JOIN owner o ON o.id = r.owner_id
      WHERE r.owner_id = ? AND r.chat_id = ? AND r.message_id = ?
      ORDER BY CASE r.actor_kind WHEN 'owner' THEN 0 ELSE 1 END,
               display_name COLLATE NOCASE ASC,
               r.id ASC`),
    getMessageReaction: db.prepare(
      'SELECT * FROM message_reactions WHERE owner_id = ? AND chat_id = ? AND message_id = ? AND actor_kind = ? AND actor_key_id IS ?',
    ),
    upsertMessageReaction: db.prepare(`
      INSERT INTO message_reactions (owner_id, chat_id, message_id, actor_kind, actor_key_id, actor_name, reaction, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET reaction = excluded.reaction, actor_name = excluded.actor_name, updated_at = excluded.updated_at`),
    deleteMessageReaction: db.prepare(
      'DELETE FROM message_reactions WHERE owner_id = ? AND chat_id = ? AND message_id = ? AND actor_kind = ? AND actor_key_id IS ?',
    ),
    deleteMessageReactionsForMessage: db.prepare(
      'DELETE FROM message_reactions WHERE owner_id = ? AND chat_id = ? AND message_id = ?',
    ),
    listMessageMentions: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, key_id, name, created_at FROM message_mentions WHERE owner_id = ? AND chat_id = ? ORDER BY message_id ASC, id ASC',
    ),
    listMessageMentionsForMessage: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, key_id, name, created_at FROM message_mentions WHERE owner_id = ? AND chat_id = ? AND message_id = ? ORDER BY id ASC',
    ),
    insertMessageMention: db.prepare(
      'INSERT OR IGNORE INTO message_mentions (owner_id, chat_id, message_id, key_id, name, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    deleteMessageMentionsForMessage: db.prepare(
      'DELETE FROM message_mentions WHERE owner_id = ? AND chat_id = ? AND message_id = ?',
    ),
    listChatAttentionForKey: db.prepare(
      'SELECT message_id, source, created_at, resolved_at, resolution, resolution_reason FROM agent_attention WHERE owner_id = ? AND chat_id = ? AND key_id = ? ORDER BY message_id ASC, id ASC',
    ),
    getMessageAttention: db.prepare(
      'SELECT * FROM agent_attention WHERE owner_id = ? AND chat_id = ? AND key_id = ? AND message_id = ?',
    ),
    insertMessageAttention: db.prepare(
      'INSERT OR IGNORE INTO agent_attention (owner_id, chat_id, key_id, message_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ),
    resolveMessageAttention: db.prepare(
      'UPDATE agent_attention SET resolved_at = ?, resolution = ?, resolution_reason = ? WHERE id = ? AND resolved_at IS NULL',
    ),
    resolveMessageAttentionOnReply: db.prepare(
      "UPDATE agent_attention SET resolved_at = ?, resolution = 'replied', resolution_reason = ? WHERE owner_id = ? AND chat_id = ? AND key_id = ? AND message_id = ? AND resolved_at IS NULL",
    ),
    deleteMessageAttentionForMessage: db.prepare(
      'DELETE FROM agent_attention WHERE owner_id = ? AND chat_id = ? AND message_id = ?',
    ),
    deleteChatAttentionForKey: db.prepare(
      'DELETE FROM agent_attention WHERE owner_id = ? AND chat_id = ? AND key_id = ?',
    ),
    listAttachmentsByChat: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, deleted_at, deleted_by_name, created_at FROM attachments WHERE owner_id = ? AND chat_id = ? ORDER BY id ASC',
    ),
    getAttachment: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, deleted_at, deleted_by_name, created_at FROM attachments WHERE id = ? AND chat_id = ? AND owner_id = ? AND deleted_at IS NULL',
    ),
    getAttachmentById: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, deleted_at, deleted_by_name, created_at FROM attachments WHERE id = ? AND owner_id = ? AND deleted_at IS NULL',
    ),
    insertAttachment: db.prepare(
      'INSERT INTO attachments (owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getAttachmentRow: db.prepare('SELECT * FROM attachments WHERE id = ?'),
    listMessageAttachments: db.prepare(
      'SELECT id, owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, deleted_at, deleted_by_name, created_at FROM attachments WHERE owner_id = ? AND chat_id = ? AND message_id = ? ORDER BY id ASC',
    ),
    listChatAttachmentNames: db.prepare('SELECT stored_name FROM attachments WHERE owner_id = ? AND chat_id = ?'),
    deleteAttachment: db.prepare('DELETE FROM attachments WHERE id = ? AND chat_id = ? AND owner_id = ?'),
    softDeleteAttachment: db.prepare(
      'UPDATE attachments SET deleted_at = ?, deleted_by_name = ? WHERE id = ? AND chat_id = ? AND owner_id = ? AND deleted_at IS NULL',
    ),
    listDocsForOwner: db.prepare(`
      SELECT a.id, a.owner_id, a.chat_id, a.message_id, a.filename, a.stored_name, a.mime_type,
             a.size, a.stored_size, a.original_size, a.compression, a.optimization, a.kind, a.created_at,
             c.title AS chat_title, c.status AS chat_status,
             m.author_kind AS author_kind, m.author_name AS author_name,
             o.display_name AS owner_display_name
      FROM attachments a
      JOIN chats c ON c.id = a.chat_id AND c.owner_id = a.owner_id
      JOIN messages m ON m.id = a.message_id AND m.owner_id = a.owner_id
      JOIN owner o ON o.id = a.owner_id
      WHERE a.owner_id = ? AND a.deleted_at IS NULL AND c.is_quick = 0
      ORDER BY a.created_at DESC, a.id DESC`),
    createQuickSession: db.prepare(
      'INSERT INTO quick_sessions(token, owner_id, chat_id, agent_key_id, state, created_at, opened_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getQuickSession: db.prepare('SELECT * FROM quick_sessions WHERE token = ? AND owner_id = ?'),
    getQuickSessionByChat: db.prepare('SELECT * FROM quick_sessions WHERE chat_id = ?'),
    getQuickSessionByChatAndOwner: db.prepare('SELECT * FROM quick_sessions WHERE chat_id = ? AND owner_id = ?'),
    activateQuickSession: db.prepare(
      "UPDATE quick_sessions SET state = 'active', opened_at = COALESCE(opened_at, ?), last_seen_at = ?, expires_at = ? WHERE token = ? AND owner_id = ? AND state IN ('starting', 'invite')",
    ),
    touchQuickSession: db.prepare(
      "UPDATE quick_sessions SET last_seen_at = ?, expires_at = ? WHERE token = ? AND owner_id = ? AND state = 'active'",
    ),
    listOpenQuickSessionsForOwner: db.prepare(
      "SELECT * FROM quick_sessions WHERE owner_id = ? AND state IN ('starting', 'active') ORDER BY created_at ASC",
    ),
    listExpiredQuickSessions: db.prepare(
      "SELECT * FROM quick_sessions WHERE expires_at <= ? ORDER BY expires_at ASC LIMIT 100",
    ),
    setQuickContinueNonce: db.prepare("UPDATE quick_sessions SET continue_nonce = ?, continue_expires_at = ? WHERE token = ? AND owner_id = ? AND state = 'active'"),
    consumeQuickContinueNonce: db.prepare("SELECT * FROM quick_sessions WHERE token = ? AND owner_id = ? AND state = 'active' AND continue_nonce = ? AND continue_expires_at > ?"),
    clearQuickContinueNonce: db.prepare('UPDATE quick_sessions SET continue_nonce = NULL, continue_expires_at = NULL WHERE token = ?'),
    listAllQuickChatIds: db.prepare('SELECT chat_id FROM quick_sessions'),
    insertStagedAttachment: db.prepare(
      'INSERT INTO staged_attachments (token, owner_id, chat_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ),
    getStagedAttachment: db.prepare('SELECT * FROM staged_attachments WHERE token = ?'),
    deleteStagedAttachment: db.prepare('DELETE FROM staged_attachments WHERE token = ? AND owner_id = ?'),
    listStagedAttachmentNames: db.prepare(
      'SELECT stored_name FROM staged_attachments WHERE owner_id = ? AND chat_id = ?',
    ),
    allStoredAttachmentNames: db.prepare('SELECT stored_name FROM attachments UNION SELECT stored_name FROM staged_attachments'),
    listStagedBefore: db.prepare('SELECT token, owner_id, stored_name FROM staged_attachments WHERE created_at < ?'),
    listStagedForOwnerChat: db.prepare(
      'SELECT token, owner_id, stored_name FROM staged_attachments WHERE owner_id = ? AND chat_id IS ?',
    ),

    storageBytesForOwner: db.prepare(`
      SELECT
        (SELECT COALESCE(SUM(LENGTH(CAST(body AS BLOB))), 0) FROM messages WHERE owner_id = ?) +
        (SELECT COALESCE(SUM(COALESCE(stored_size, size)), 0) FROM attachments WHERE owner_id = ? AND deleted_at IS NULL) +
        (SELECT COALESCE(SUM(COALESCE(stored_size, size)), 0) FROM staged_attachments WHERE owner_id = ?)
        AS bytes`),
    listAdminUsers: db.prepare(`
      SELECT o.id, o.username, o.is_admin, o.plan, o.storage_limit_bytes, o.harness_access_override, o.managed_access_override,
             o.trial_started_at, o.trial_ends_at, o.plan_started_at, o.own_model_grandfathered, o.created_at,
             (SELECT COUNT(*) FROM chats c WHERE c.owner_id = o.id) AS chat_count,
             (SELECT COUNT(*) FROM messages m WHERE m.owner_id = o.id) AS message_count,
             ((SELECT COALESCE(SUM(LENGTH(CAST(m.body AS BLOB))), 0) FROM messages m WHERE m.owner_id = o.id) +
              (SELECT COALESCE(SUM(COALESCE(a.stored_size, a.size)), 0) FROM attachments a WHERE a.owner_id = o.id AND a.deleted_at IS NULL) +
              (SELECT COALESCE(SUM(COALESCE(s.stored_size, s.size)), 0) FROM staged_attachments s WHERE s.owner_id = o.id)) AS used_bytes
      FROM owner o
      ORDER BY o.created_at ASC, o.id ASC`),

    getMeta: db.prepare('SELECT value FROM app_meta WHERE key = ?'),
    setMeta: db.prepare(
      'INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ),
    savePushSubscription: db.prepare(`
      INSERT INTO push_subscriptions (owner_id, device_id, endpoint, p256dh, auth, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_id, endpoint) DO UPDATE SET
        device_id = COALESCE(excluded.device_id, push_subscriptions.device_id),
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        updated_at = excluded.updated_at`),
    findPushSubscriptionByDevice: db.prepare('SELECT id FROM push_subscriptions WHERE owner_id = ? AND device_id = ?'),
    findPushSubscriptionByEndpoint: db.prepare('SELECT id FROM push_subscriptions WHERE owner_id = ? AND endpoint = ?'),
    updatePushSubscriptionById: db.prepare(`
      UPDATE push_subscriptions
      SET endpoint = ?, device_id = ?, p256dh = ?, auth = ?, updated_at = ?
      WHERE id = ?`),
    deletePushSubscriptionById: db.prepare('DELETE FROM push_subscriptions WHERE id = ?'),
    listPushSubscriptions: db.prepare(
      'SELECT id, owner_id, device_id, endpoint, p256dh, auth, created_at, updated_at FROM push_subscriptions WHERE owner_id = ? ORDER BY id ASC',
    ),
    deletePushSubscription: db.prepare('DELETE FROM push_subscriptions WHERE owner_id = ? AND endpoint = ?'),
    deletePushSubscriptionByDevice: db.prepare('DELETE FROM push_subscriptions WHERE owner_id = ? AND device_id = ?'),
    deleteOwnerPushSubscriptions: db.prepare('DELETE FROM push_subscriptions WHERE owner_id = ?'),
    setOwnerNotificationsEnabled: db.prepare('UPDATE owner SET notifications_enabled = ? WHERE id = ?'),
    setOwnerMobileNavPill: db.prepare('UPDATE owner SET mobile_nav_pill = ? WHERE id = ?'),
    setOwnerMobileNavPillPosition: db.prepare('UPDATE owner SET mobile_nav_pill_x = ?, mobile_nav_pill_y = ? WHERE id = ?'),

    recordTrafficRow: db.prepare(`
      INSERT INTO traffic_daily (day, bucket, source, count)
      VALUES (?, ?, ?, 1)
      ON CONFLICT(day, bucket, source) DO UPDATE SET count = count + 1`),
    trafficSourceExists: db.prepare(
      'SELECT 1 AS found FROM traffic_daily WHERE day = ? AND bucket = ? AND source = ? LIMIT 1',
    ),
    trafficSourceCount: db.prepare(
      "SELECT COUNT(DISTINCT source) AS n FROM traffic_daily WHERE day = ? AND bucket = ? AND source NOT IN ('direct', 'other')",
    ),
    listTrafficRows: db.prepare(
      'SELECT day, bucket, source, count FROM traffic_daily WHERE day >= ? ORDER BY day ASC, bucket ASC, source ASC',
    ),
    pruneTraffic: db.prepare('DELETE FROM traffic_daily WHERE day < ?'),
    clearTraffic: db.prepare('DELETE FROM traffic_daily'),

    getLinkPreview: db.prepare('SELECT * FROM link_previews WHERE url_key = ?'),
    upsertLinkPreview: db.prepare(`
      INSERT INTO link_previews (url_key, url, status, title, description, site_name, image_url, fetched_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(url_key) DO UPDATE SET
        url = excluded.url,
        status = excluded.status,
        title = excluded.title,
        description = excluded.description,
        site_name = excluded.site_name,
        image_url = excluded.image_url,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at`),
    countLinkPreviews: db.prepare('SELECT COUNT(*) AS n FROM link_previews'),
    pruneOldestLinkPreviews: db.prepare(`
      DELETE FROM link_previews
      WHERE url_key IN (
        SELECT url_key FROM link_previews ORDER BY fetched_at ASC, url_key ASC LIMIT ?
      )`),
  };
  let prunedTrafficDay = '';

  const tx = (fn) => db.transaction(fn);

  return {
    raw: db,
    tx,

    countOwners: () => q.countOwners.get().n,
    getOwner: (id) => q.getOwner.get(id) || null,
    getOwnerByUsername: (username) => q.getOwnerByUsername.get(username) || null,
    getOwnerByRecoveryHash: (hash) => q.getOwnerByRecoveryHash.get(hash) || null,
    updateOwnerUsername: (id, username) => q.updateOwnerUsername.run(username, id),
    updateOwnerDisplayName: (id, displayName) => q.updateOwnerDisplayName.run(displayName, id),
    updateOwnerPassword: (id, hash) => q.updateOwnerPassword.run(hash, id),
    updateOwnerStarterMessages: (id, { quick, manual, slow, free }) => q.updateOwnerStarterMessages.run(quick, manual, slow, free ?? null, id),
    updateOwnerShareMessage: (id, message) => q.updateOwnerShareMessage.run(message, id),
    updateOwnerRetention: (id, days) => q.updateOwnerRetention.run(days, id),
    updateOwnerMessageRetention: (id, days) => q.updateOwnerMessageRetention.run(days, id),
    retentionCandidates: (ownerId, cutoffIso) => q.retentionCandidates.all(ownerId, cutoffIso).map((row) => row.id),
    chatRetentionRows: (ownerId) => q.chatRetentionRows.all(ownerId),
    ownersWithQuickChats: () => q.ownersWithQuickChats.all(),
    updateOwnerQuickChats: ({ ownerId, agentKeyId = null, retentionDays = 7, openOn = false }) =>
      q.updateOwnerQuickChats.run(agentKeyId ?? null, retentionDays, openOn ? 1 : 0, ownerId).changes > 0,
    updateOwnerTimezone: (ownerId, timezone) => q.updateOwnerTimezone.run(timezone || null, ownerId).changes > 0,
    ownersWithRetention: () => q.ownersWithRetention.all(),
    ownersWithMessageRetention: () => q.ownersWithMessageRetention.all(),
    setChatChatRetention: (ownerId, chatId, days) =>
      q.setChatChatRetention.run(days ?? null, chatId, ownerId).changes > 0,
    setChatMessageRetention: (ownerId, chatId, days) =>
      q.setChatMessageRetention.run(days ?? null, chatId, ownerId).changes > 0,
    countMessagesOlderThan: (ownerId, chatId, cutoffIso) =>
      q.countMessagesOlderThan.get(ownerId, chatId, cutoffIso).n,
    countMessagesOlderThanOwner: (ownerId, cutoffIso) =>
      q.countMessagesOlderThanOwner.get(ownerId, cutoffIso).n,
    listOldMessageAttachmentNames: (ownerId, chatId, cutoffIso) =>
      q.listOldMessageAttachmentNames.all(ownerId, chatId, cutoffIso).map((row) => row.stored_name),
    deleteMessagesOlderThan: (ownerId, chatId, cutoffIso) =>
      q.deleteMessagesOlderThan.run(ownerId, chatId, cutoffIso).changes,
    createOwner: ({ username, displayName, passwordHash, isAdmin = false }) => {
      const info = q.insertOwner.run(username, displayName, passwordHash, isAdmin ? 1 : 0, nowIso());
      return Number(info.lastInsertRowid);
    },
    deleteAllSessions: () => q.deleteAllSessions.run(),

    setRecoveryHash: (id, hash) => q.setRecoveryHash.run(hash, id),
    createResetToken: ({ ownerId, id, expiresAt }) => q.insertResetToken.run(id, ownerId, nowIso(), expiresAt),
    getResetToken: (id) => q.getResetToken.get(id) || null,
    deleteResetToken: (id) => q.deleteResetToken.run(id),
    deleteOwnerResetTokens: (ownerId) => q.deleteOwnerResetTokens.run(ownerId),
    deleteAllResetTokens: () => q.deleteAllResetTokens.run(),
    deleteExpiredResetTokens: () => q.deleteExpiredResetTokens.run(nowIso()),

    createSession: ({ id, ownerId, csrf, expiresAt }) => q.insertSession.run(id, ownerId, csrf, nowIso(), expiresAt),
    getSession: (id) => q.getSession.get(id) || null,
    deleteSession: (id) => q.deleteSession.run(id),
    deleteOwnerSessions: (ownerId) => q.deleteOwnerSessions.run(ownerId),
    deleteExpiredSessions: () => q.deleteExpiredSessions.run(nowIso()),

    listKeys: (ownerId) => q.listKeys.all(ownerId),
    listActiveKeys: (ownerId) => q.listActiveKeys.all(ownerId),
    getKey: (ownerId, id) => q.getKey.get(id, ownerId) || null,
    keyByHash: (hash) => q.keyByHash.get(hash) || null,
    touchKey: (id) => q.touchKey.run(nowIso(), nowIso(), id),
    revokeKey: (ownerId, id) => q.revokeKey.run(nowIso(), id, ownerId).changes > 0,
    deleteRevokedKey: (ownerId, id) =>
      db.transaction(() => {
        const key = q.getKey.get(id, ownerId);
        if (!key || !key.revoked_at) return false;
        q.clearKeyMessageRefs.run(id);
        q.clearKeyTurnRefs.run(id);
        return q.deleteRevokedKey.run(id, ownerId).changes > 0;
      })(),
    createKey: ({ ownerId, name, hash, prefix, canCreateChats = false }) => {
      const info = q.insertKey.run(ownerId, name, hash, prefix, canCreateChats ? 1 : 0, nowIso());
      return Number(info.lastInsertRowid);
    },
    setKeyCanCreateChats: (ownerId, keyId, canCreateChats) =>
      q.setKeyCanCreateChats.run(canCreateChats ? 1 : 0, keyId, ownerId).changes > 0,
    listKeyRenames: (ownerId) => q.listKeyRenames.all(ownerId),
    renameKey: ({ ownerId, keyId, name }) =>
      db.transaction(() => {
        const key = q.getKey.get(keyId, ownerId);
        if (!key || key.revoked_at) return null;
        if (key.name === name) return { key, changed: false };
        const renamedAt = nowIso();
        const info = q.renameKey.run(name, keyId, ownerId);
        if (!info.changes) return null;
        q.insertKeyRename.run(ownerId, keyId, key.name, name, renamedAt);
        return { key: q.getKey.get(keyId, ownerId), changed: true, oldName: key.name, renamedAt };
      })(),

    rotateKeySecret: ({ ownerId, keyId, hash, prefix }) =>
      db.prepare('UPDATE api_keys SET key_hash = ?, key_prefix = ? WHERE id = ? AND owner_id = ? AND revoked_at IS NULL').run(hash, prefix, keyId, ownerId).changes > 0,
    getAgentMessageByClientToken: (ownerId, chatId, keyId, clientToken) =>
      db
        .prepare("SELECT * FROM messages WHERE owner_id = ? AND chat_id = ? AND author_key_id = ? AND client_token = ? AND author_kind = 'agent' ORDER BY id LIMIT 1")
        .get(ownerId, chatId, keyId, clientToken) || null,
    listHarnessBindings: (ownerId) => db.prepare('SELECT * FROM harness_bindings WHERE owner_id = ? ORDER BY created_at ASC').all(ownerId),
    getHarnessBindingById: (ownerId, agentId) =>
      db.prepare('SELECT * FROM harness_bindings WHERE owner_id = ? AND harness_agent_id = ?').get(ownerId, agentId) || null,
    getHarnessBindingByKey: (ownerId, keyId) =>
      db.prepare('SELECT * FROM harness_bindings WHERE owner_id = ? AND relay_key_id = ?').get(ownerId, keyId) || null,
    getHarnessBindingByAgent: (agentId) => db.prepare('SELECT * FROM harness_bindings WHERE harness_agent_id = ?').get(agentId) || null,
    createHarnessBinding: ({ ownerId, agentId, relayKeyId, enabled = 1, isDefault = false }) => {
      const now = nowIso();
      db.prepare('INSERT INTO harness_bindings(owner_id, harness_agent_id, relay_key_id, enabled, is_default, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        ownerId,
        agentId,
        relayKeyId,
        enabled ? 1 : 0,
        isDefault ? 1 : 0,
        now,
        now,
      );
      return db.prepare('SELECT * FROM harness_bindings WHERE harness_agent_id = ?').get(agentId);
    },
    getDefaultHarnessBinding: (ownerId) =>
      db.prepare('SELECT * FROM harness_bindings WHERE owner_id = ? AND is_default = 1').get(ownerId) || null,
    listBannerDismissals: (ownerId) =>
      db.prepare('SELECT state, dismissed_at FROM owner_banner_dismissals WHERE owner_id = ?').all(ownerId),
    dismissBanner: (ownerId, state) =>
      db
        .prepare('INSERT INTO owner_banner_dismissals(owner_id, state, dismissed_at) VALUES (?, ?, ?) ON CONFLICT(owner_id, state) DO NOTHING')
        .run(ownerId, String(state || ''), nowIso()).changes > 0,
    startTrial: (ownerId, { startedAt, endsAt, source = 'signup' }) =>
      db
        .prepare(
          'UPDATE owner SET trial_started_at = ?, trial_ends_at = ?, trial_source = ? ' +
            'WHERE id = ? AND trial_started_at IS NULL AND trial_ends_at IS NULL',
        )
        .run(startedAt, endsAt, source, ownerId).changes > 0,
    listOwnerIds: () => db.prepare('SELECT id FROM owner ORDER BY id ASC').all().map((row) => row.id),
    setHarnessBindingEnabled: (ownerId, agentId, enabled) =>
      db.prepare('UPDATE harness_bindings SET enabled = ?, updated_at = ? WHERE owner_id = ? AND harness_agent_id = ?').run(enabled ? 1 : 0, nowIso(), ownerId, agentId).changes > 0,
    deleteHarnessBinding: (ownerId, agentId) =>
      db.prepare('DELETE FROM harness_bindings WHERE owner_id = ? AND harness_agent_id = ?').run(ownerId, agentId).changes > 0,
    listHarnessApprovals: (ownerId) => db.prepare('SELECT * FROM harness_approvals WHERE owner_id = ? ORDER BY id DESC LIMIT 50').all(ownerId),
    createHarnessApproval: ({ ownerId, agentId, action, summary = '', payloadHash = '' }) => {
      const info = db
        .prepare("INSERT INTO harness_approvals(owner_id, harness_agent_id, action, summary, payload_hash, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)")
        .run(ownerId, agentId, action, summary, payloadHash, nowIso());
      return Number(info.lastInsertRowid);
    },
    decideHarnessApproval: (ownerId, id, status) =>
      db.prepare("UPDATE harness_approvals SET status = ?, decided_at = ? WHERE id = ? AND owner_id = ? AND status = 'pending'").run(status, nowIso(), id, ownerId).changes > 0,

    createQuickSession: ({ token, ownerId, chatId, agentKeyId, state = 'starting', expiresAt }) => {
      const now = nowIso();
      q.createQuickSession.run(token, ownerId, chatId, agentKeyId, state, now, state === 'active' ? now : null, now, expiresAt);
      return q.getQuickSession.get(token, ownerId) || null;
    },
    getQuickSession: (token, ownerId) => q.getQuickSession.get(token, ownerId) || null,
    getQuickSessionByChat: (chatId) => q.getQuickSessionByChat.get(chatId) || null,
    getQuickSessionByChatAndOwner: (chatId, ownerId) => q.getQuickSessionByChatAndOwner.get(chatId, ownerId) || null,
    activateQuickSession: ({ token, ownerId, expiresAt }) => q.activateQuickSession.run(nowIso(), nowIso(), expiresAt, token, ownerId).changes > 0,
    touchQuickSession: ({ token, ownerId, expiresAt }) => q.touchQuickSession.run(nowIso(), expiresAt, token, ownerId).changes > 0,
    listOpenQuickSessionsForOwner: (ownerId) => q.listOpenQuickSessionsForOwner.all(ownerId),
    listExpiredQuickSessions: () => q.listExpiredQuickSessions.all(nowIso()),
    setQuickContinueNonce: ({ token, ownerId, nonce, expiresAt }) => q.setQuickContinueNonce.run(nonce, expiresAt, token, ownerId).changes > 0,
    consumeQuickContinueNonce: ({ token, ownerId, nonce }) => {
      const row = q.consumeQuickContinueNonce.get(token, ownerId, nonce, nowIso()) || null;
      if (row) q.clearQuickContinueNonce.run(token);
      return row;
    },
    listAllQuickChatIds: () => q.listAllQuickChatIds.all().map((row) => row.chat_id),
    listChats: (ownerId) => q.listChats.all(ownerId),
    getOwnerUnreadTotal: (ownerId) => {
      const row = q.getOwnerUnreadTotal.get(ownerId);
      return Number(row && row.total) || 0;
    },
    getChatSummary: (ownerId, chatId) => q.getChatSummary.get(chatId, ownerId) || null,
    searchChats: (ownerId, query, limit = 50, scope = 'work') => {
      const raw = String(query || '').trim();
      if (!raw) return [];
      const pattern = `%${raw.replace(/[\\%_]/g, '\\$&')}%`;
      const capped = Math.max(1, Math.min(100, Number(limit) || 50));
      const quick = scope === 'quick' ? 1 : 0;
      return q.searchChats.all(pattern, raw, pattern, ownerId, pattern, raw, pattern, capped);
    },
    listChatsForKey: (ownerId, keyId) => q.listChatsForKey.all(ownerId, keyId),
    searchChatsForKey: (ownerId, keyId, query, limit = 20) => {
      const raw = String(query || '').trim();
      if (!raw) return [];
      const pattern = `%${raw.replace(/[\\%_]/g, '\\$&')}%`;
      const capped = Math.max(1, Math.min(50, Number(limit) || 20));
      return q.searchChatsForKey.all(pattern, pattern, pattern, ownerId, keyId, pattern, pattern, capped);
    },
    listChatGroups: (ownerId) => q.listChatGroups.all(ownerId),
    getChatGroup: (ownerId, id) => q.getChatGroup.get(id, ownerId) || null,
    findChatGroupByName: (ownerId, name) => q.findChatGroupByName.get(ownerId, name) || null,
    createChatGroup: ({ ownerId, name, createdTab = 'chats' }) => {
      const now = nowIso();
      const tab = ['chats', 'closed', 'shared'].includes(createdTab) ? createdTab : 'chats';
      const info = q.insertChatGroup.run(ownerId, name, tab, now, now);
      return q.getChatGroup.get(Number(info.lastInsertRowid), ownerId);
    },
    renameChatGroup: (ownerId, id, name) => q.renameChatGroup.run(name, nowIso(), id, ownerId).changes > 0,
    deleteChatGroup: (ownerId, id) =>
      db.transaction(() => {
        const group = q.getChatGroup.get(id, ownerId);
        if (!group) return false;
        q.clearChatGroupRefs.run(id, ownerId);
        return q.deleteChatGroup.run(id, ownerId).changes > 0;
      })(),
    setChatGroup: (ownerId, chatId, groupId) => q.setChatGroup.run(groupId ?? null, chatId, ownerId).changes > 0,
    getChat: (ownerId, id) => q.getChat.get(id, ownerId) || null,
    latestMessageId: (ownerId, chatId) => Number(q.latestMessageId.get(ownerId, chatId).id) || 0,
    lastMessageAt: (ownerId, chatId) => {
      const row = q.lastMessageAt.get(ownerId, chatId);
      return row && row.at ? row.at : null;
    },
    markChatRead: (ownerId, chatId) => q.markChatRead.run(chatId, ownerId).changes > 0,
    markChatUnread: (ownerId, chatId) => q.markChatUnread.run(chatId, ownerId).changes > 0,
    getChatForParticipant: (ownerId, id, keyId) => q.getChatForParticipant.get(id, ownerId, keyId) || null,
    listChatParticipantKeys: (ownerId, chatId) => q.listChatParticipantKeys.all(ownerId, chatId),
    createChat: ({ ownerId, title, titleInitialized = false, turnKeyId, mode = 'turn', participantKeyIds = [], clientToken = null, isQuick = false }) => {
      const now = nowIso();
      const cleanMode = mode === 'free' ? 'free' : 'turn';
      const info = q.insertChat.run(ownerId, title, titleInitialized || isQuick ? 1 : 0, turnKeyId ?? null, cleanMode, 0, isQuick ? 1 : 0, clientToken, now, now);
      const chatId = Number(info.lastInsertRowid);
      for (const keyId of participantKeyIds) {
        q.insertChatParticipant.run(chatId, keyId, now);
      }
      return chatId;
    },
    getChatByClientToken: (ownerId, clientToken) =>
      q.getChatByClientToken.get(ownerId, clientToken) || null,
    setChatParticipants: (ownerId, chatId, keyIds) => {
      const current = q.listChatParticipantKeyIds.all(chatId).map((row) => row.key_id);
      const currentSet = new Set(current);
      const nextSet = new Set(keyIds);
      for (const keyId of current) {
        if (!nextSet.has(keyId)) {
          q.deleteChatParticipant.run(chatId, keyId);
          q.deleteChatAttentionForKey.run(ownerId, chatId, keyId);
        }
      }
      const now = nowIso();
      for (const keyId of keyIds) {
        if (!currentSet.has(keyId)) q.insertChatParticipantAtLatest.run(chatId, keyId, now, chatId);
      }
    },
    listKeyChatStats: (ownerId, keyId) => {
      const stats = new Map();
      for (const row of q.listKeyChatStats.all(ownerId, keyId)) {
        stats.set(Number(row.chat_id), {
          last_seen_message_id: Number(row.last_seen_message_id) || 0,
          unread_count: Number(row.unread_count) || 0,
          attention_count: Number(row.attention_count) || 0,
          unresolved_attention_count: Number(row.unresolved_attention_count) || 0,
        });
      }
      return stats;
    },
    getKeyChatStat: (ownerId, chatId, keyId) => {
      const row = q.getKeyChatStat.get(ownerId, chatId, keyId);
      if (!row) return null;
      return {
        last_seen_message_id: Number(row.last_seen_message_id) || 0,
        unread_count: Number(row.unread_count) || 0,
        attention_count: Number(row.attention_count) || 0,
        unresolved_attention_count: Number(row.unresolved_attention_count) || 0,
      };
    },
    listChatAttentionForKey: (ownerId, chatId, keyId) => q.listChatAttentionForKey.all(ownerId, chatId, keyId),
    getMessageAttention: (ownerId, chatId, keyId, messageId) =>
      q.getMessageAttention.get(ownerId, chatId, keyId, messageId) || null,
    addMessageAttention: (ownerId, chatId, messageId, entries) => {
      const now = nowIso();
      let added = 0;
      for (const entry of entries || []) {
        if (!entry || entry.keyId == null) continue;
        added += q.insertMessageAttention.run(ownerId, chatId, entry.keyId, messageId, entry.source || '', now).changes;
      }
      return added;
    },
    resolveMessageAttention: ({ ownerId, chatId, keyId, messageId, reason }) =>
      db.transaction(() => {
        const row = q.getMessageAttention.get(ownerId, chatId, keyId, messageId);
        if (!row) return null;
        if (row.resolved_at) return row;
        q.resolveMessageAttention.run(nowIso(), 'resolved', reason, row.id);
        return q.getMessageAttention.get(ownerId, chatId, keyId, messageId);
      })(),
    resolveMessageAttentionOnReply: ({ ownerId, chatId, keyId, messageId }) =>
      q.resolveMessageAttentionOnReply.run(
        nowIso(),
        'Replied directly to the message.',
        ownerId,
        chatId,
        keyId,
        messageId,
      ).changes > 0,
    deleteMessageAttentionForMessage: (ownerId, chatId, messageId) =>
      q.deleteMessageAttentionForMessage.run(ownerId, chatId, messageId).changes > 0,
    deleteChatAttentionForKey: (ownerId, chatId, keyId) =>
      q.deleteChatAttentionForKey.run(ownerId, chatId, keyId).changes > 0,
    ackChatForKey: ({ ownerId, chatId, keyId, upTo }) =>
      db.transaction(() => {
        const chat = q.getChatForParticipant.get(chatId, ownerId, keyId);
        if (!chat) return null;
        const cursor = q.getKeyChatParticipantCursor.get(ownerId, chatId, keyId);
        if (!cursor) return null;
        const latest = Number(chat.latest_message_id) || 0;
        if (upTo > latest) return { error: 'message_id_ahead', latest_message_id: latest };
        const current = Number(cursor.last_seen_message_id) || 0;
        const next = Math.max(current, upTo);
        if (next > current) q.setKeyChatCursor.run(next, chatId, keyId, next);
        const stat = q.getKeyChatStat.get(ownerId, chatId, keyId);
        return {
          last_seen_message_id: next,
          latest_message_id: latest,
          unread_count: Number(stat && stat.unread_count) || 0,
          attention_count: Number(stat && stat.attention_count) || 0,
          unresolved_attention_count: Number(stat && stat.unresolved_attention_count) || 0,
        };
      })(),
    setChatMode: (ownerId, chatId, mode) => q.setChatMode.run(mode === 'free' ? 'free' : 'turn', chatId, ownerId).changes > 0,
    setChatPinned: (ownerId, chatId, pinned) => q.setChatPinned.run(pinned ? 1 : 0, chatId, ownerId).changes > 0,
    setTurn: (ownerId, chatId, keyId) => q.setTurn.run(keyId, chatId, ownerId),
    renameChat: (ownerId, chatId, title) => q.renameChat.run(title, chatId, ownerId).changes > 0,
    renameChatByOwner: (ownerId, chatId, title) => q.renameChatByOwner.run(title, chatId, ownerId).changes > 0,
    deleteChat: (ownerId, chatId) => q.deleteChat.run(chatId, ownerId).changes > 0,
    touchChat: (ownerId, chatId) => q.touchChat.run(nowIso(), chatId, ownerId),
    closeChat: (ownerId, chatId) => q.closeChat.run(nowIso(), nowIso(), chatId, ownerId).changes > 0,
    openChatsHeldBy: (ownerId, keyId) => q.openChatsHeldBy.all(ownerId, keyId).map((row) => row.id),
    getShare: (ownerId, chatId) => q.getShare.get(chatId, ownerId) || null,
    createShare: ({ ownerId, chatId, token }) => q.insertShare.run(token, nowIso(), chatId, ownerId),
    deleteShare: (ownerId, chatId) => q.deleteShare.run(chatId, chatId, ownerId).changes > 0,
    getSharedChat: (token) => q.getSharedChat.get(token) || null,
    listPublicChats: () => q.listPublicChats.all(),

    listMessages: (ownerId, chatId) => q.listMessages.all(ownerId, chatId),
    listMessagesPage: (ownerId, chatId, { before = null, limit = 50 } = {}) => {
      const cap = Math.max(1, Math.min(100, Number(limit) || 50));
      const beforeId = before !== null && before !== undefined && Number.isFinite(Number(before)) && Number(before) > 0 ? Number(before) : null;
      const rows = beforeId
        ? q.listMessagesBefore.all(ownerId, chatId, beforeId, cap + 1)
        : q.listMessagesLatest.all(ownerId, chatId, cap + 1);
      const hasOlder = rows.length > cap;
      const page = rows.slice(0, cap).reverse();
      return {
        messages: page,
        hasOlder,
        oldestId: page.length ? page[0].id : null,
        newestId: page.length ? page[page.length - 1].id : null,
      };
    },
    countMessages: (ownerId, chatId) => q.countMessages.get(ownerId, chatId).count,
    insertMessage: (message) => {
      const info = q.insertMessage.run(
        message.ownerId,
        message.chatId,
        message.authorKind,
        message.authorKeyId ?? null,
        message.authorName,
        message.body,
        message.via,
        message.clientToken ?? null,
        message.replyToMessageId ?? null,
        nowIso(),
      );
      return q.getMessage.get(Number(info.lastInsertRowid));
    },
    getMessageByClientToken: (ownerId, chatId, clientToken) =>
      q.getMessageByClientToken.get(ownerId, chatId, clientToken) || null,
    getOwnerMessageByClientToken: (ownerId, clientToken) =>
      q.getOwnerMessageByClientToken.get(ownerId, clientToken) || null,
    deleteOwnerMessage: (ownerId, chatId, messageId) =>
      q.deleteOwnerMessage.run(messageId, chatId, ownerId).changes > 0,
    getMessageForOwner: (ownerId, chatId, messageId) =>
      q.getMessageForOwner.get(messageId, chatId, ownerId) || null,
    softDeleteAgentMessage: (ownerId, chatId, messageId, tombstone) =>
      q.softDeleteAgentMessage.run(tombstone, nowIso(), messageId, chatId, ownerId).changes > 0,
    listMessageReactions: (ownerId, chatId) => q.listMessageReactions.all(ownerId, chatId),
    listMessageReactionsForMessage: (ownerId, chatId, messageId) =>
      q.listMessageReactionsForMessage.all(ownerId, chatId, messageId),
    getMessageReaction: (ownerId, chatId, messageId, actorKind, actorKeyId) =>
      q.getMessageReaction.get(ownerId, chatId, messageId, actorKind, actorKeyId ?? null) || null,
    setMessageReaction: ({ ownerId, chatId, messageId, actorKind, actorKeyId = null, actorName, reaction }) => {
      const now = nowIso();
      q.upsertMessageReaction.run(
        ownerId,
        chatId,
        messageId,
        actorKind,
        actorKeyId,
        actorName,
        reaction,
        now,
        now,
      );
      return q.getMessageReaction.get(ownerId, chatId, messageId, actorKind, actorKeyId) || null;
    },
    deleteMessageReaction: (ownerId, chatId, messageId, actorKind, actorKeyId) =>
      q.deleteMessageReaction.run(ownerId, chatId, messageId, actorKind, actorKeyId ?? null).changes > 0,
    deleteMessageReactionsForMessage: (ownerId, chatId, messageId) =>
      q.deleteMessageReactionsForMessage.run(ownerId, chatId, messageId).changes > 0,
    listMessageMentions: (ownerId, chatId) => q.listMessageMentions.all(ownerId, chatId),
    listMessageMentionsForMessage: (ownerId, chatId, messageId) =>
      q.listMessageMentionsForMessage.all(ownerId, chatId, messageId),
    addMessageMentions: (ownerId, chatId, messageId, mentions) => {
      const now = nowIso();
      let added = 0;
      for (const mention of mentions || []) {
        if (!mention || mention.keyId == null) continue;
        added += q.insertMessageMention.run(ownerId, chatId, messageId, mention.keyId, mention.name, now).changes;
      }
      return added;
    },
    deleteMessageMentionsForMessage: (ownerId, chatId, messageId) =>
      q.deleteMessageMentionsForMessage.run(ownerId, chatId, messageId).changes > 0,
    listAttachmentsByChat: (ownerId, chatId) => q.listAttachmentsByChat.all(ownerId, chatId),
    getAttachment: (ownerId, chatId, attachmentId) => q.getAttachment.get(attachmentId, chatId, ownerId) || null,
    getAttachmentById: (ownerId, attachmentId) => q.getAttachmentById.get(attachmentId, ownerId) || null,
    insertAttachment: (attachment) => {
      const info = q.insertAttachment.run(
        attachment.ownerId,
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
    listMessageAttachments: (ownerId, chatId, messageId) =>
      q.listMessageAttachments.all(ownerId, chatId, messageId),
    allStoredAttachmentNames: () => q.allStoredAttachmentNames.all().map((row) => row.stored_name),
    listChatAttachmentNames: (ownerId, chatId) =>
      q.listChatAttachmentNames.all(ownerId, chatId).map((row) => row.stored_name),
    deleteAttachment: (ownerId, chatId, attachmentId) =>
      q.deleteAttachment.run(attachmentId, chatId, ownerId).changes > 0,
    softDeleteAttachment: (ownerId, chatId, attachmentId, deletedByName) =>
      q.softDeleteAttachment.run(nowIso(), deletedByName || '', attachmentId, chatId, ownerId).changes > 0,
    listDocsForOwner: (ownerId) => q.listDocsForOwner.all(ownerId),
    createStagedAttachment: (item) => {
      q.insertStagedAttachment.run(
        item.token,
        item.ownerId,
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
    deleteStagedAttachment: (ownerId, token) => q.deleteStagedAttachment.run(token, ownerId).changes > 0,
    listStagedAttachmentNames: (ownerId, chatId) =>
      q.listStagedAttachmentNames.all(ownerId, chatId).map((row) => row.stored_name),
    listStagedBefore: (cutoff) => q.listStagedBefore.all(cutoff),
    listStagedForOwnerChat: (ownerId, chatId) => q.listStagedForOwnerChat.all(ownerId, chatId ?? null),

    storageBytesForOwner: (ownerId) => Number(q.storageBytesForOwner.get(ownerId, ownerId, ownerId).bytes || 0),
    listAdminUsers: () => q.listAdminUsers.all(),

    getMeta: (key) => {
      const row = q.getMeta.get(key);
      return row ? row.value : null;
    },
    setMeta: (key, value) => q.setMeta.run(key, String(value)),
    getLinkPreview: (urlKey) => q.getLinkPreview.get(urlKey) || null,
    saveLinkPreview: (preview, maxRows = 1000) => {
      q.upsertLinkPreview.run(
        preview.url_key,
        preview.url,
        preview.status,
        preview.title || '',
        preview.description || '',
        preview.site_name || '',
        preview.image_url || '',
        preview.fetched_at,
        preview.expires_at,
      );
      const count = Number(q.countLinkPreviews.get().n || 0);
      if (count > maxRows) q.pruneOldestLinkPreviews.run(count - maxRows);
    },
    savePushSubscription: ({ ownerId, deviceId = null, endpoint, p256dh, auth }) => {
      const now = nowIso();
      const device = String(deviceId || '').trim() || null;
      const run = db.transaction(() => {
        if (device) {
          const byDevice = q.findPushSubscriptionByDevice.get(ownerId, device);
          const byEndpoint = q.findPushSubscriptionByEndpoint.get(ownerId, endpoint);
          if (byEndpoint && (!byDevice || byEndpoint.id !== byDevice.id)) q.deletePushSubscriptionById.run(byEndpoint.id);
          if (byDevice) {
            q.updatePushSubscriptionById.run(endpoint, device, p256dh, auth, now, byDevice.id);
            return;
          }
        }
        q.savePushSubscription.run(ownerId, device, endpoint, p256dh, auth, now, now);
      });
      run();
    },
    listPushSubscriptions: (ownerId) => q.listPushSubscriptions.all(ownerId),
    deletePushSubscription: (ownerId, endpoint) => q.deletePushSubscription.run(ownerId, endpoint).changes > 0,
    deletePushSubscriptionForDevice: (ownerId, { endpoint = '', deviceId = '' } = {}) => {
      let changed = 0;
      if (endpoint) changed += q.deletePushSubscription.run(ownerId, endpoint).changes;
      if (deviceId) changed += q.deletePushSubscriptionByDevice.run(ownerId, deviceId).changes;
      return changed > 0;
    },
    deleteOwnerPushSubscriptions: (ownerId) => q.deleteOwnerPushSubscriptions.run(ownerId),
    setOwnerPlanStorage: (ownerId, plan, storageLimitBytes) =>
      db.prepare('UPDATE owner SET plan = ?, storage_limit_bytes = ? WHERE id = ?').run(plan, storageLimitBytes ?? null, ownerId).changes > 0,
    setOwnerAdminControls: (ownerId, { plan, storageLimitBytes = null, harnessOverride = null, managedOverride = null, planStartedAt = undefined }) => {
      const current = db.prepare('SELECT plan, plan_started_at FROM owner WHERE id = ?').get(ownerId);
      const nextPlanStarted = planStartedAt !== undefined
        ? planStartedAt
        : current && current.plan !== plan && plan !== 'free'
          ? nowIso()
          : current
            ? current.plan_started_at
            : null;
      return (
        db
          .prepare(
            'UPDATE owner SET plan = ?, storage_limit_bytes = ?, harness_access_override = ?, managed_access_override = ?, plan_started_at = ? WHERE id = ?',
          )
          .run(plan, storageLimitBytes ?? null, harnessOverride ?? null, managedOverride ?? null, nextPlanStarted ?? null, ownerId)
          .changes > 0
      );
    },
    setOwnerNotificationsEnabled: (ownerId, enabled) =>
      q.setOwnerNotificationsEnabled.run(enabled ? 1 : 0, ownerId).changes > 0,
    setOwnerMobileNavPill: (ownerId, enabled) =>
      q.setOwnerMobileNavPill.run(enabled ? 1 : 0, ownerId).changes > 0,
    setOwnerMobileNavPillPosition: (ownerId, x, y) =>
      q.setOwnerMobileNavPillPosition.run(x == null || y == null ? null : x, x == null || y == null ? null : y, ownerId).changes > 0,

    recordTraffic: ({ day, bucket, source }) => {
      const cleanDay = String(day || '').slice(0, 10);
      const cleanBucket = String(bucket || 'public');
      let cleanSource = String(source || 'direct').toLowerCase().slice(0, 120) || 'direct';
      if (cleanSource !== 'direct' && cleanSource !== 'other') {
        const exists = q.trafficSourceExists.get(cleanDay, cleanBucket, cleanSource);
        if (!exists && q.trafficSourceCount.get(cleanDay, cleanBucket).n >= 50) cleanSource = 'other';
      }
      q.recordTrafficRow.run(cleanDay, cleanBucket, cleanSource);
      if (prunedTrafficDay !== cleanDay) {
        prunedTrafficDay = cleanDay;
        try {
          const cutoff = new Date(`${cleanDay}T00:00:00.000Z`);
          if (!Number.isNaN(cutoff.getTime())) {
            cutoff.setUTCDate(cutoff.getUTCDate() - 90);
            q.pruneTraffic.run(cutoff.toISOString().slice(0, 10));
          }
        } catch {
          /* pruning is best-effort */
        }
      }
    },
    listTrafficRows: (sinceDay) => q.listTrafficRows.all(String(sinceDay || '0000-00-00')),
    clearTraffic: () => q.clearTraffic.run(),
  };
}

module.exports = { createStore };
