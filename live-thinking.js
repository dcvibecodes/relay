'use strict';

// Live-only Harness thinking relay. Reasoning text is held in memory for the
// current reply attempt and is never written to SQLite, files or logs.
const THINKING_MAX_BYTES = 16 * 1024;

function appendCappedText(text, delta, maxBytes = THINKING_MAX_BYTES) {
  let out = String(text || '');
  let used = Buffer.byteLength(out, 'utf8');
  const incoming = String(delta || '');
  if (!incoming) return { text: out, added: '', capped: false };
  let added = '';
  let capped = false;
  for (const ch of incoming) {
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > maxBytes) {
      capped = true;
      break;
    }
    out += ch;
    added += ch;
    used += bytes;
  }
  return { text: out, added, capped };
}

function thinkingShape(entry) {
  return {
    key_id: entry.keyId,
    agent_name: entry.agentName,
    block_id: entry.blockId,
    text: entry.text,
    started_at: new Date(entry.startedAt).toISOString(),
    updated_at: new Date(entry.updatedAt).toISOString(),
  };
}

function createLiveThinking(options = {}) {
  const maxBytes = Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
    ? Math.floor(Number(options.maxBytes))
    : THINKING_MAX_BYTES;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const streams = new Map();

  function keyOf(ownerId, chatId, keyId) {
    return `${Number(ownerId)}:${Number(chatId)}:${Number(keyId)}`;
  }

  function append({ ownerId, chatId, keyId, agentName, blockId, seq, delta }) {
    const oid = Number(ownerId);
    const cid = Number(chatId);
    const kid = Number(keyId);
    const bid = String(blockId || '').trim().slice(0, 120);
    const textDelta = String(delta || '');
    if (!Number.isInteger(oid) || !Number.isInteger(cid) || !Number.isInteger(kid) || !bid) {
      return { ignored: true, entry: null, added: '', capped: false, replaced: null, duplicate: false };
    }
    const key = keyOf(oid, cid, kid);
    let entry = streams.get(key) || null;
    let replaced = null;
    if (entry && entry.blockId !== bid) {
      streams.delete(key);
      replaced = entry;
      entry = null;
    }
    if (!entry) {
      if (!textDelta.trim()) return { ignored: true, entry: null, added: '', capped: false, replaced, duplicate: false };
      entry = {
        ownerId: oid,
        chatId: cid,
        keyId: kid,
        agentName: String(agentName || '').trim().slice(0, 80),
        blockId: bid,
        text: '',
        startedAt: now(),
        updatedAt: now(),
        seq: 0,
      };
    }
    const parsedSeq = Number(seq);
    if (Number.isFinite(parsedSeq) && parsedSeq > 0) {
      if (entry.seq && parsedSeq <= entry.seq) {
        return { entry, added: '', capped: false, replaced, duplicate: true };
      }
      entry.seq = parsedSeq;
    } else {
      entry.seq += 1;
    }
    const applied = appendCappedText(entry.text, textDelta, maxBytes);
    entry.text = applied.text;
    entry.updatedAt = now();
    streams.set(key, entry);
    return { entry, added: applied.added, capped: applied.capped, replaced, duplicate: false };
  }

  function clear(ownerId, chatId, keyId, blockId = '') {
    const key = keyOf(ownerId, chatId, keyId);
    const entry = streams.get(key) || null;
    if (!entry) return null;
    if (blockId && entry.blockId !== String(blockId)) return null;
    streams.delete(key);
    return entry;
  }

  function clearKey(ownerId, keyId, chatId = null) {
    const oid = Number(ownerId);
    const kid = Number(keyId);
    const cid = chatId === null || chatId === undefined || chatId === '' ? null : Number(chatId);
    const removed = [];
    for (const [key, entry] of streams) {
      if (entry.ownerId !== oid || entry.keyId !== kid) continue;
      if (cid !== null && entry.chatId !== cid) continue;
      streams.delete(key);
      removed.push(entry);
    }
    return removed;
  }

  function clearChat(ownerId, chatId, keepKeyIds = null) {
    const oid = Number(ownerId);
    const cid = Number(chatId);
    const keep = keepKeyIds ? new Set(keepKeyIds.map(Number)) : null;
    const removed = [];
    for (const [key, entry] of streams) {
      if (entry.ownerId !== oid || entry.chatId !== cid) continue;
      if (keep && keep.has(entry.keyId)) continue;
      streams.delete(key);
      removed.push(entry);
    }
    return removed;
  }

  function clearOwner(ownerId) {
    const oid = Number(ownerId);
    const removed = [];
    for (const [key, entry] of streams) {
      if (entry.ownerId !== oid) continue;
      streams.delete(key);
      removed.push(entry);
    }
    return removed;
  }

  function forChat(ownerId, chatId) {
    const oid = Number(ownerId);
    const cid = Number(chatId);
    const entries = [];
    for (const entry of streams.values()) {
      if (entry.ownerId === oid && entry.chatId === cid) entries.push(entry);
    }
    entries.sort((a, b) => a.startedAt - b.startedAt || a.keyId - b.keyId);
    return entries.map(thinkingShape);
  }

  function forOwner(ownerId) {
    const oid = Number(ownerId);
    const entries = [];
    for (const entry of streams.values()) {
      if (entry.ownerId === oid) entries.push(entry);
    }
    entries.sort((a, b) => a.startedAt - b.startedAt || a.chatId - b.chatId || a.keyId - b.keyId);
    return entries.map((entry) => ({ chat_id: entry.chatId, ...thinkingShape(entry) }));
  }

  function count() {
    return streams.size;
  }

  function totalBytes() {
    let total = 0;
    for (const entry of streams.values()) total += Buffer.byteLength(entry.text, 'utf8');
    return total;
  }

  return { maxBytes, append, clear, clearKey, clearChat, clearOwner, forChat, forOwner, count, totalBytes };
}

module.exports = { THINKING_MAX_BYTES, appendCappedText, createLiveThinking, thinkingShape };
