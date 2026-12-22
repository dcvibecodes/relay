'use strict';

/**
 * Resolve @mentions in a message body against the active participants of a chat.
 *
 * A mention is "@" followed by a participant's display name (names may contain
 * spaces). It only counts when the "@" is not part of an earlier word (so an
 * email address never mentions anyone) and the name is not extended by extra
 * letters or digits (so "@Muse2" is not "@Muse"). Names are matched
 * case-insensitively, longest name first, and each participant is returned once
 * in order of first appearance. Unknown @text is left alone.
 *
 * @param {string} body
 * @param {Array<{ id: number, name: string }>} participants
 * @returns {Array<{ keyId: number, name: string }>}
 */
function resolveMentions(body, participants = []) {
  const text = String(body ?? '');
  const entries = (Array.isArray(participants) ? participants : [])
    .filter((participant) => participant && participant.id != null && String(participant.name || '').trim() !== '')
    .map((participant) => ({ keyId: participant.id, name: String(participant.name), lower: String(participant.name).toLowerCase() }))
    .sort((a, b) => b.name.length - a.name.length || a.name.localeCompare(b.name));
  if (!text || entries.length === 0) return [];
  const found = [];
  const seen = new Set();
  let index = 0;
  while (index < text.length) {
    if (text.charAt(index) !== '@') {
      index += 1;
      continue;
    }
    const previous = index > 0 ? text.charAt(index - 1) : '';
    if (previous && /[\p{L}\p{N}_]/u.test(previous)) {
      index += 1;
      continue;
    }
    let matched = null;
    for (const entry of entries) {
      const end = index + 1 + entry.name.length;
      if (text.slice(index + 1, end).toLowerCase() !== entry.lower) continue;
      const next = text.charAt(end);
      if (next && /[\p{L}\p{N}_]/u.test(next)) continue;
      matched = { entry, end };
      break;
    }
    if (!matched) {
      index += 1;
      continue;
    }
    if (!seen.has(matched.entry.keyId)) {
      seen.add(matched.entry.keyId);
      found.push({ keyId: matched.entry.keyId, name: matched.entry.name });
    }
    index = matched.end;
  }
  return found;
}

module.exports = { resolveMentions };
