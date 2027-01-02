'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createLiveThinking, retainedShape, THINKING_MAX_BYTES } = require('./live-thinking');

test('retained reasoning promotes on reply and is discarded by the next reply', () => {
  let clock = 1000;
  const hub = createLiveThinking({ now: () => clock++ });
  hub.append({ ownerId: 1, chatId: 5, keyId: 2, agentName: 'Dev', blockId: 'b1', seq: 1, delta: 'First thought' });
  const promoted = hub.promoteOnReply({ ownerId: 1, chatId: 5, keyId: 2, messageId: 10 });
  assert.equal(promoted.live.blockId, 'b1');
  assert.equal(promoted.live.text, 'First thought');
  assert.equal(promoted.retained.messageId, 10);
  assert.equal(promoted.retained.text, 'First thought');
  assert.equal(hub.count(), 0, 'active stream is cleared after promotion');
  assert.equal(hub.retainedCount(), 1);
  assert.equal(hub.retainedForChat(1, 5).message_id, 10);
  assert.equal(hub.retainedForChat(1, 5).text, 'First thought');
  assert.equal(retainedShape(promoted.retained).chat_id, 5);
  assert.deepEqual(hub.forChat(1, 5), []);

  // A later clear from the finished Harness block must not remove the retained copy.
  assert.equal(hub.clear(1, 5, 2, 'b1'), null);
  assert.equal(hub.retainedCount(), 1);

  // The next reply discards the old retained block even when the new reply has no reasoning.
  const next = hub.promoteOnReply({ ownerId: 1, chatId: 5, keyId: 3, messageId: 11 });
  assert.equal(next.replaced.messageId, 10);
  assert.equal(next.retained, null);
  assert.equal(hub.retainedCount(), 0);
  assert.equal(hub.retainedForChat(1, 5), null);

  // Another agent's live block is untouched when a different key replies without active reasoning.
  hub.append({ ownerId: 1, chatId: 5, keyId: 3, agentName: 'Muse', blockId: 'b2', seq: 1, delta: 'Keep streaming' });
  hub.promoteOnReply({ ownerId: 1, chatId: 5, keyId: 2, messageId: 12 });
  assert.equal(hub.count(), 1);
  assert.equal(hub.forChat(1, 5)[0].text, 'Keep streaming');
  assert.equal(hub.retainedForChat(1, 5), null);
});

test('retained reasoning is capped and bounded globally', () => {
  let clock = 500;
  const hub = createLiveThinking({ maxBytes: 16, maxRetainedEntries: 2, maxRetainedBytes: 24, now: () => clock++ });
  hub.append({ ownerId: 1, chatId: 1, keyId: 2, agentName: 'A', blockId: 'b1', seq: 1, delta: 'a'.repeat(100) });
  const first = hub.promoteOnReply({ ownerId: 1, chatId: 1, keyId: 2, messageId: 101 });
  assert.equal(Buffer.byteLength(first.retained.text, 'utf8'), 16);
  assert.ok(hub.retainedBytes() <= 24);

  hub.append({ ownerId: 1, chatId: 2, keyId: 2, agentName: 'A', blockId: 'b2', seq: 1, delta: 'b'.repeat(12) });
  const second = hub.promoteOnReply({ ownerId: 1, chatId: 2, keyId: 2, messageId: 102 });
  assert.equal(second.retained.text, 'b'.repeat(12));
  assert.ok(hub.retainedBytes() <= 24);
  assert.equal(hub.retainedCount(), 1, 'oldest retained entry is evicted to stay inside the global byte limit');
  assert.equal(hub.retainedForChat(1, 1), null);
  assert.equal(hub.retainedForChat(1, 2).text, 'b'.repeat(12));

  // Entry-count bound with a generous byte limit.
  const byCount = createLiveThinking({ maxRetainedEntries: 2, maxRetainedBytes: 1024, now: () => clock++ });
  for (let chatId = 1; chatId <= 3; chatId += 1) {
    byCount.append({ ownerId: 1, chatId, keyId: 2, agentName: 'A', blockId: `c${chatId}`, seq: 1, delta: `thought ${chatId}` });
    byCount.promoteOnReply({ ownerId: 1, chatId, keyId: 2, messageId: 200 + chatId });
  }
  assert.equal(byCount.retainedCount(), 2);
  assert.equal(byCount.retainedForChat(1, 1), null);
  assert.equal(byCount.retainedForChat(1, 2).text, 'thought 2');
  assert.equal(byCount.retainedForChat(1, 3).text, 'thought 3');
  assert.equal(THINKING_MAX_BYTES, 16 * 1024);
});

test('retained reasoning clears by message, chat, participant and key', () => {
  const hub = createLiveThinking();
  const seed = (chatId, keyId, messageId, text, ownerId = 1) => {
    hub.append({ ownerId, chatId, keyId, agentName: `Agent ${keyId}`, blockId: `b-${chatId}-${keyId}`, seq: 1, delta: text });
    hub.promoteOnReply({ ownerId, chatId, keyId, messageId });
  };

  seed(1, 2, 10, 'chat one');
  assert.equal(hub.clearRetainedMessage(1, 1, 99), null);
  assert.equal(hub.retainedForChat(1, 1).text, 'chat one');
  assert.equal(hub.clearRetainedMessage(1, 1, 10).messageId, 10);
  assert.equal(hub.retainedForChat(1, 1), null);

  seed(2, 2, 20, 'keep participant');
  assert.equal(hub.clearRetainedChat(1, 2, [2]), null, 'participant still in chat keeps the block');
  assert.equal(hub.retainedForChat(1, 2).text, 'keep participant');
  assert.equal(hub.clearRetainedChat(1, 2, [3]).messageId, 20, 'removed participant clears the block');
  assert.equal(hub.retainedForChat(1, 2), null);

  seed(3, 2, 30, 'remove key');
  seed(4, 3, 40, 'keep key');
  const removed = hub.clearRetainedKey(1, 2);
  assert.equal(removed.length, 1);
  assert.equal(hub.retainedForChat(1, 3), null);
  assert.equal(hub.retainedForChat(1, 4).text, 'keep key');

  seed(5, 4, 50, 'owner scoped', 2);
  assert.equal(hub.retainedForChat(2, 5).text, 'owner scoped');
  assert.equal(hub.clearRetainedOwner(1).length, 1);
  assert.equal(hub.retainedForChat(1, 4), null);
  assert.equal(hub.retainedForChat(2, 5).text, 'owner scoped', 'other owners are isolated');
});
