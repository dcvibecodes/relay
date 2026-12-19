'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { orderKeys, activeKeys, nextKeyId, nextKeyIdAfterRemoval, resolveTurn, canPost } = require('./turn');

const keys = [
  { id: 3, name: 'Coding Agent', created_at: '2026-12-18T08:00:02.000Z', revoked_at: null },
  { id: 1, name: 'Muse', created_at: '2026-12-18T08:00:00.000Z', revoked_at: null },
  { id: 2, name: 'Instinct', created_at: '2026-12-18T08:00:01.000Z', revoked_at: null },
];

test('keys keep a stable order by creation time, then id', () => {
  assert.deepEqual(orderKeys(keys).map((key) => key.name), ['Muse', 'Instinct', 'Coding Agent']);
});

test('revoked keys drop out of the rotation', () => {
  const withRevoked = keys.map((key) => (key.id === 2 ? { ...key, revoked_at: '2026-12-18T09:00:00.000Z' } : key));
  assert.deepEqual(activeKeys(withRevoked).map((key) => key.name), ['Muse', 'Coding Agent']);
});

test('the turn moves to the next key and wraps', () => {
  const ordered = activeKeys(keys);
  assert.equal(nextKeyId(ordered, 1), 2);
  assert.equal(nextKeyId(ordered, 2), 3);
  assert.equal(nextKeyId(ordered, 3), 1);
});

test('the author is never handed the turn back to itself while another key exists', () => {
  const ordered = activeKeys(keys);
  for (const key of ordered) {
    assert.notEqual(nextKeyId(ordered, key.id), key.id);
  }
});

test('a single key cannot hold a turn', () => {
  const single = activeKeys([keys[1]]);
  assert.equal(nextKeyId(single, 1), null);
  assert.equal(resolveTurn({ status: 'open', current_turn_key_id: 1 }, single), null);
});

test('an unknown current key falls back to the first active key', () => {
  assert.equal(nextKeyId(activeKeys(keys), 99), 1);
});

test('no keys means no turn', () => {
  assert.equal(nextKeyId([], 1), null);
  assert.equal(resolveTurn({ status: 'open', current_turn_key_id: 1 }, []), null);
});

test('the stored field decides who holds the move', () => {
  const chat = { status: 'open', current_turn_key_id: 2 };
  assert.deepEqual(resolveTurn(chat, activeKeys(keys)), { key_id: 2, name: 'Instinct', holder_id: 2, holder_revoked: false });
  assert.equal(canPost(chat, activeKeys(keys), 2), true);
  assert.equal(canPost(chat, activeKeys(keys), 1), false);
});

test('a revoked holder stops the move instead of passing it on', () => {
  const withRevoked = keys.map((key) => (key.id === 2 ? { ...key, revoked_at: '2026-12-18T09:00:00.000Z' } : key));
  const chat = { status: 'open', current_turn_key_id: 2 };
  const turn = resolveTurn(chat, activeKeys(withRevoked));
  assert.equal(turn.key_id, null, 'no key holds the move');
  assert.equal(turn.name, null, 'no name is borrowed from another key');
  assert.equal(turn.holder_revoked, true);
  assert.equal(turn.holder_id, 2);
  assert.equal(canPost(chat, activeKeys(withRevoked), 1), false, 'nobody can post until the move is handed over');
  assert.equal(canPost(chat, activeKeys(withRevoked), 2), false);
});

test('a closed chat gives nobody the move', () => {
  const chat = { status: 'closed', current_turn_key_id: 1 };
  assert.equal(resolveTurn(chat, activeKeys(keys)), null);
  assert.equal(canPost(chat, activeKeys(keys), 1), false);
});

test('removing the current holder hands the move to the next remaining participant', () => {
  const ordered = activeKeys(keys); // Muse (1), Instinct (2), Coding Agent (3)
  assert.equal(nextKeyIdAfterRemoval(ordered, 2, ordered.filter((key) => key.id !== 2)), 3);
  assert.equal(nextKeyIdAfterRemoval(ordered, 3, ordered.filter((key) => key.id !== 3)), 1, 'wraps round');
  assert.equal(
    nextKeyIdAfterRemoval(ordered, 2, ordered.filter((key) => key.id !== 2 && key.id !== 3)),
    1,
    'skips another removed participant and wraps to Muse',
  );
  assert.equal(nextKeyIdAfterRemoval(ordered, 1, []), null, 'no participants leaves no holder');
});
