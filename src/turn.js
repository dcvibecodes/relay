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

/** The key after `currentId`, skipping it. Null when no key can hold a turn. */
function nextKeyId(keys, currentId) {
  if (keys.length === 0) return null;
  if (keys.length === 1) return keys[0].id;
  const index = keys.findIndex((key) => key.id === currentId);
  if (index === -1) return keys[0].id;
  return keys[(index + 1) % keys.length].id;
}

/**
 * Who holds the move. This is the chat's stored current_turn_key_id, repaired to
 * the first active key when that key has been revoked. Nothing here reads the
 * text of any message: the field is the only source of truth.
 */
function resolveTurn(chat, keys) {
  if (!chat || chat.status !== 'open' || keys.length === 0) return null;
  const stored = keys.find((key) => key.id === chat.current_turn_key_id);
  const holder = stored || keys[0];
  return { key_id: holder.id, name: holder.name };
}

function canPost(chat, keys, keyId) {
  const turn = resolveTurn(chat, keys);
  return Boolean(turn && turn.key_id === keyId);
}

module.exports = { orderKeys, activeKeys, nextKeyId, resolveTurn, canPost };
