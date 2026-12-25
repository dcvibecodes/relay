'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createActiveChatPresence } = require('./active-chat');

test('active chat presence matches only fresh visible focused same-chat clients and expires stale entries', () => {
  let clock = 1000;
  const presence = createActiveChatPresence({ ttlMs: 45000, now: () => clock });
  presence.set(1, 'client-a', { chatId: 64, visible: true, focused: true });
  assert.equal(presence.isViewing(1, 64), true);
  assert.equal(presence.isViewing(1, 65), false, 'another chat is not matched');
  assert.equal(presence.isViewing(2, 64), false, 'another owner is not matched');
  assert.equal(presence.isViewing(1, '64'), true, 'string/number chat ids match');

  presence.set(1, 'client-b', { chatId: 64, visible: true, focused: false });
  assert.equal(presence.isViewing(1, 64), true, 'any actively viewing device is enough');
  presence.set(1, 'client-a', { chatId: 64, visible: true, focused: false });
  assert.equal(presence.isViewing(1, 64), false, 'blurred clients do not suppress');
  presence.set(1, 'client-a', { chatId: 64, visible: false, focused: true });
  assert.equal(presence.isViewing(1, 64), false, 'hidden clients do not suppress');
  presence.set(1, 'client-a', { chatId: null, visible: true, focused: true });
  assert.equal(presence.isViewing(1, 64), false, 'no active chat does not suppress');

  presence.set(1, 'client-a', { chatId: 64, visible: true, focused: true });
  assert.equal(presence.isViewing(1, 64), true);
  clock += 45000;
  assert.equal(presence.isViewing(1, 64), true, 'exactly at TTL is still fresh');
  clock += 1;
  assert.equal(presence.isViewing(1, 64), false, 'stale presence expires');
  presence.set(1, 'client-a', { chatId: 64, visible: true, focused: true });
  presence.clear(1, 'client-a');
  assert.equal(presence.isViewing(1, 64), false, 'cleanup on SSE close clears presence');
});
