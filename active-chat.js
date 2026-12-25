'use strict';

/**
 * Tiny in-memory "which chat is this device viewing?" tracker used to skip
 * push notifications for a chat that the owner is actively looking at on any
 * device. Expires stale entries so a backgrounded/killed app never suppresses
 * notifications for long.
 */
function createActiveChatPresence({ ttlMs = 45000, now = () => Date.now() } = {}) {
  const owners = new Map();

  function ownerKey(ownerId) {
    return String(ownerId);
  }

  function viewsFor(ownerId, create) {
    const key = ownerKey(ownerId);
    let views = owners.get(key);
    if (!views && create) {
      views = new Map();
      owners.set(key, views);
    }
    return { key, views: views || null };
  }

  return {
    ttlMs,
    set(ownerId, clientId, state = {}) {
      if (ownerId === null || ownerId === undefined || !clientId) return;
      const { views } = viewsFor(ownerId, true);
      const rawChat = state.chatId;
      let chatId = null;
      if (rawChat !== null && rawChat !== undefined && rawChat !== '') {
        const parsed = Number(rawChat);
        chatId = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
      }
      const visible = Boolean(chatId) && Boolean(state.visible);
      const focused = visible && Boolean(state.focused);
      views.set(String(clientId), { chatId, visible, focused, updatedAt: now() });
    },
    clear(ownerId, clientId) {
      if (ownerId === null || ownerId === undefined || !clientId) return;
      const { key, views } = viewsFor(ownerId, false);
      if (!views) return;
      views.delete(String(clientId));
      if (!views.size) owners.delete(key);
    },
    isViewing(ownerId, chatId, at = now()) {
      if (ownerId === null || ownerId === undefined || chatId === null || chatId === undefined || chatId === '') return false;
      const { key, views } = viewsFor(ownerId, false);
      if (!views) return false;
      const wanted = String(chatId);
      let viewing = false;
      for (const [clientId, view] of views) {
        if (!view || at - view.updatedAt > ttlMs) {
          views.delete(clientId);
          continue;
        }
        if (view.visible && view.focused && view.chatId !== null && String(view.chatId) === wanted) viewing = true;
      }
      if (!views.size) owners.delete(key);
      return viewing;
    },
  };
}

const ACTIVE_CHAT_TTL_MS = 45000;

module.exports = { createActiveChatPresence, ACTIVE_CHAT_TTL_MS };
