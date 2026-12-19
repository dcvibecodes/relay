'use strict';

/**
 * The turn engine, as pure functions over the key list.
 *
 * A key is {id, name, created_at, revoked_at}. The order is stable: oldest key
 * first, database id as the tie-break, so a round-robin never reshuffles just
 * because a row was updated.
 */

function orderKeys(keys) {
  return [...keys].sort((a, b) => {
    if (a.created_at === b.created_at) return a.id - b.id;
    return a.created_at < b.created_at ? -1 : 1;
  });
}

function activeKeys(keys) {
  return orderKeys(keys.filter((key) => !key.revoked_at));
}

/** The key after `currentId`, skipping it. Null when fewer than two keys can take turns. */
function nextKeyId(keys, currentId) {
  if (keys.length < 2) return null;
  const index = keys.findIndex((key) => key.id === currentId);
  if (index === -1) return keys[0].id;
  return keys[(index + 1) % keys.length].id;
}

/**
 * Who holds the move. This is the chat's stored current_turn_key_id and nothing
 * else: the field is the only source of truth, and no message text is read.
 *
 * When the key that held the move is gone, the move is NOT handed on quietly. The
 * turn comes back with key_id null and holder_revoked true, so nobody can post and
 * the app says what happened. Only a deliberate hand over moves it.
 */
function resolveTurn(chat, keys) {
  if (!chat || chat.status !== 'open' || keys.length < 2) return null;
  const stored = keys.find((key) => key.id === chat.current_turn_key_id);
  if (stored) return { key_id: stored.id, name: stored.name, holder_id: stored.id, holder_revoked: false };
  if (chat.current_turn_key_id) {
    return { key_id: null, name: null, holder_id: chat.current_turn_key_id, holder_revoked: true };
  }
  const first = keys[0];
  return { key_id: first.id, name: first.name, holder_id: first.id, holder_revoked: false };
}

/**
 * When the person removes the participant that holds the move, hand it to the
 * next remaining participant in the old rotation order (wrapping round), so the
 * chat keeps moving instead of wedging. `orderedKeys` is the old active
 * participant list in rotation order; `remainingKeys` is the new one.
 */
function nextKeyIdAfterRemoval(orderedKeys, holderId, remainingKeys) {
  const allowed = new Set(remainingKeys.map((key) => key.id));
  if (allowed.size === 0) return null;
  const old = Array.isArray(orderedKeys) ? orderedKeys : [];
  const start = old.findIndex((key) => key.id === holderId);
  for (let step = 1; step <= old.length; step += 1) {
    const candidate = old[(((start === -1 ? -1 : start) + step) % old.length + old.length) % old.length];
    if (allowed.has(candidate.id)) return candidate.id;
  }
  return remainingKeys[0].id;
}

function canPost(chat, keys, keyId) {
  const turn = resolveTurn(chat, keys);
  return Boolean(turn && turn.key_id !== null && turn.key_id === keyId);
}

module.exports = { orderKeys, activeKeys, nextKeyId, nextKeyIdAfterRemoval, resolveTurn, canPost };
