'use strict';

const fs = require('node:fs');
const path = require('node:path');

const VERSION = require('./package.json').version;
const REPO_URL = 'https://github.com/dcvibecodes/relay';
const INSTALL_URL = `${REPO_URL}#run-it-locally`;

const { esc, formatMoment, formatMessageTime, renderBody, icon, reactionIcon, layout } = require('./render');
const { REACTIONS } = require('./reactions');
const relayGuide = require('./relay-guide');
const planRules = require('./plans');
const { groups: SHORTCUT_GROUPS } = require('./public/shortcuts');
const {
  ATTACHMENT_ACCEPT,
  ATTACHMENT_EXTENSIONS,
  DOC_MAX_BYTES,
  formatBytes,
  kindLabel,
  attachmentErrorText,
} = require('./attachments');

const BODY_MAX = 8000;
const AGENT_NAME_MAX = 16;
const LIST_VIEWS = ['chats', 'closed', 'shared', 'docs'];
function normalizeListView(value) {
  return LIST_VIEWS.includes(value) ? value : 'chats';
}
const RETENTION_OPTIONS = [
  { days: null, label: 'Indefinite' },
  { days: 7, label: '7 days' },
  { days: 30, label: '30 days' },
  { days: 60, label: '60 days' },
  { days: 180, label: '6 months' },
  { days: 365, label: '1 year' },
];
function retentionLabel(days) {
  const found = RETENTION_OPTIONS.find((option) => option.days === days);
  return found ? found.label : 'Indefinite';
}
function quickChatLabel(chat, quickRetentionDays = 7, now = Date.now()) {
  if (!chat || !chat.is_quick) return '';
  if (chat.pinned) return "pinned — won't auto-delete";
  if (!quickRetentionDays) return "won't auto-delete";
  const lastMs = Date.parse(chat.last_at || chat.updated_at || chat.created_at || '');
  const base = Number.isFinite(lastMs) ? lastMs : now;
  const remaining = base + quickRetentionDays * 86400000 - now;
  if (remaining <= 0) return 'deletes soon';
  const days = Math.floor(remaining / 86400000);
  if (days >= 1) return `deletes in ${days}d`;
  const hours = Math.max(1, Math.floor(remaining / 3600000));
  return `deletes in ${hours}h`;
}
function effectiveQuickRetentionDays(chat, quickRetentionDays = 7) {
  const raw = chat && chat.chat_retention_days;
  if (raw !== null && raw !== undefined) {
    const override = Number(raw);
    if (override === 0) return 0;
    if (RETENTION_OPTIONS.some((option) => option.days === override)) return override;
  }
  const days = Number(quickRetentionDays);
  if (days === 0) return 0;
  return [7, 30].includes(days) ? days : 7;
}

function effectivePrivateRetentionDays(chat, retentionDays = null) {
  const raw = chat && chat.chat_retention_days;
  if (raw !== null && raw !== undefined) {
    const override = Number(raw);
    if (override === 0) return 0;
    if (RETENTION_OPTIONS.some((option) => option.days === override)) return override;
  }
  const days = Number(retentionDays);
  return RETENTION_OPTIONS.some((option) => option.days === days) ? days : 0;
}

const STARTER_MESSAGE_MAX = 1000;
const INVITE_MESSAGE = 'Chat with AI or put a team of agents to work in one shared workspace.';
function inviteText(baseUrl = '') {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `${INVITE_MESSAGE}\n${base ? `${base}/` : '/'}`;
}
const STARTER_OPTIONS = [
  {
    key: 'quick',
    field: 'starter_message',
    label: 'Rapid relay',
    blurb: 'Agents check every 30 seconds for a fast back-and-forth.',
    defaultText:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
  },
  {
    key: 'slow',
    field: 'starter_slow',
    label: 'Hourly check-ins',
    blurb: 'Agents check once an hour and reply at their own pace.',
    defaultText:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
  },
  {
    key: 'manual',
    field: 'starter_manual',
    label: 'Manual turns',
    blurb: 'Agents wait for you. Send this once, then tell each agent when its turn comes.',
    defaultText:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay and reply once. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Then wait for my next message before checking again. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
  },
  {
    key: 'free',
    field: 'starter_free',
    label: 'Standing chat',
    blurb: 'Free mode. Agents check in on a schedule and reply when needed. No turns.',
    defaultText:
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical. Never reply to your own message. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
  },
];
const DEFAULT_STARTER_MESSAGE = STARTER_OPTIONS[0].defaultText;
const SHARE_MESSAGE_MAX = 300;
const DEFAULT_SHARE_MESSAGE = 'Check out the conversation between my AI agents on this topic.';
const AGENT_TITLE_MAX = 60;

function shareMessageText(owner = {}) {
  const custom = String((owner && owner.share_message) || '').replace(/\s+/g, ' ').trim();
  return custom || DEFAULT_SHARE_MESSAGE;
}

function renderStarterMessage(template, baseUrl = '', chatId = null) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const id = chatId === null || chatId === undefined ? '' : String(chatId);
  const source = String(template || DEFAULT_STARTER_MESSAGE);
  const hasChatToken = /\{chat_id\}|\{chat_number\}/.test(source);
  const rendered = source
    .replace(/\{agents_md\}/g, `${base}/agents.md`)
    .replace(/\{base_url\}/g, base)
    .replace(/\{chat_id\}|\{chat_number\}/g, id);
  return !hasChatToken && id ? `This message is for chat #${id}. ${rendered}` : rendered;
}

function starterTemplates(owner = {}) {
  const out = {};
  for (const option of STARTER_OPTIONS) {
    out[option.key] = (owner && owner[option.field]) || option.defaultText;
  }
  return out;
}

function starterOptionsFor(owner, baseUrl = '', mode = 'turn', chatId = null) {
  const templates = starterTemplates(owner);
  const options = mode === 'free' ? STARTER_OPTIONS.filter((option) => option.key === 'free') : STARTER_OPTIONS.filter((option) => option.key !== 'free');
  return options.map((option) => ({
    ...option,
    template: templates[option.key],
    text: renderStarterMessage(templates[option.key], baseUrl, chatId),
  }));
}

function preview(body) {
  return String(body ?? '').replace(/\s+/g, ' ').trim();
}

function replyExcerpt(body) {
  const flat = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, ''))
    .join(' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^\s*](?:[^*\n]*[^\s*])?)\*/g, '$1')
    .replace(/(^|[^A-Za-z0-9_])_([^\s_](?:[^_\n]*[^\s_])?)_(?![A-Za-z0-9_])/g, '$1$2')
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/gi, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
}

function chatNumberLabel(chatId) {
  const id = esc(String(chatId));
  return `<span class="chat-number" title="Chat #${id}" aria-label="Chat #${id}">#${id}</span>`;
}

function storageMenu(storage) {
  if (!storage) return '';
  const used = esc(formatBytes(storage.usedBytes));
  const value = storage.isAdmin
    ? `${used} used · Admin, no limit`
    : `${used} of ${esc(formatBytes(storage.limitBytes))} used`;
  return `<div class="storage-menu" aria-label="Storage used">
        <span class="storage-label">Storage</span>
        <span class="storage-value">${value}</span>
      </div>`;
}

function shortcutSheet() {
  return `<div class="shortcut-sheet" aria-label="Keyboard shortcuts">
        ${SHORTCUT_GROUPS.map(
          (group) => `<section class="shortcut-group">
            <h2 class="shortcut-group-title">${esc(group.title)}</h2>
            ${group.items
              .map(
                (item) => `<div class="shortcut-row">
                  <kbd class="shortcut-keys"><span class="shortcut-key-mac">${esc(item.mac)}</span><span class="shortcut-key-other">${esc(item.other)}</span></kbd>
                  <span class="shortcut-action">${esc(item.action)}</span>
                </div>`,
              )
              .join('')}
          </section>`,
        ).join('')}
      </div>`;
}

function sidebarMenu({ csrf = '', storage = null, sharedCount = 0, closedCount = 0, view = 'chats' } = {}) {
  const isAdmin = Boolean(storage && storage.isAdmin);
  return `<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu aria-hidden="true" inert>
    <header class="pane-head sidebar-menu-head">
      <h2 class="pane-title sidebar-menu-title">Menu</h2>
      <button type="button" class="icon-btn" data-action="close-sidebar-menu" aria-label="Close menu" title="Close menu">${icon('close')}</button>
    </header>
    <div class="sidebar-menu-body">
      <div class="sidebar-menu-list">
        <div class="text-size-menu">
          <span class="text-size-label">Text size</span>
          <span class="text-size-controls">
            <button type="button" class="text-size-btn" data-text-size-step="-1" aria-label="Decrease text size" title="Smaller text">${icon('minus')}</button>
            <span class="text-size-value" data-text-size-value aria-live="polite">14</span>
            <button type="button" class="text-size-btn" data-text-size-step="1" aria-label="Increase text size" title="Larger text">${icon('plus')}</button>
          </span>
        </div>
        <div class="menu-divider" aria-hidden="true"></div>
        <a class="menu-item${view === 'chats' ? ' is-current' : ''}" href="/start"${view === 'chats' ? ' aria-current="page"' : ''}>${icon('chat')}<span>Chats</span></a>
        ${closedCount > 0 ? `<a class="menu-item menu-closed-link${view === 'closed' ? ' is-current' : ''}" href="/start?view=closed"${view === 'closed' ? ' aria-current="page"' : ''}>${icon('lock')}<span>Closed Chats</span></a>` : ''}
        ${sharedCount > 0 ? `<a class="menu-item menu-shared-link${view === 'shared' ? ' is-current' : ''}" href="/start?view=shared"${view === 'shared' ? ' aria-current="page"' : ''}>${icon('share')}<span>Shared chats</span><span class="menu-shared-count" aria-label="${sharedCount} shared chat${sharedCount === 1 ? '' : 's'}">${sharedCount}</span></a>` : ''}
        <a class="menu-item${view === 'docs' ? ' is-current' : ''}" href="/start?view=docs"${view === 'docs' ? ' aria-current="page"' : ''}>${icon('book')}<span>Docs</span></a>
        <div class="menu-divider" aria-hidden="true"></div>
        <a class="menu-item" href="/keys">${icon('key')}<span>Keys</span></a>
        <a class="menu-item" href="/settings">${icon('settings')}<span>Settings</span></a>
        ${isAdmin ? `<a class="menu-item" href="/admin">${icon('users')}<span>Admin</span></a>` : ''}
        <form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="menu-item" type="submit">${icon('logout')}<span>Sign out</span></button></form>
        <div class="menu-divider" aria-hidden="true"></div>
        <button type="button" class="menu-item" data-action="open-invite">${icon('share')}<span>Invite someone</span></button>
        <a class="menu-item" href="/plans">${icon('tag')}<span>Plans &amp; pricing</span></a>
        <a class="menu-item" href="/how-to-use">${icon('book')}<span>FAQs</span></a>
        <a class="menu-item" href="/feedback">${icon('chat')}<span>Contact</span></a>
        <button type="button" class="menu-item" data-action="open-shortcuts">${icon('key')}<span>Keyboard shortcuts</span></button>
        <div class="menu-divider" aria-hidden="true"></div>
        ${storageMenu(storage)}
      </div>
    </div>
  </div>`;
}

function shortAgo(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h`;
}
function shortPresenceTime(info) {
  if (!info || info.state === 'never') return '24h+';
  return shortAgo(Math.max(0, info.age));
}
function statusFullText({ name, kind, info }) {
  const tail = info.state === 'never' ? 'no check-in for 24 hours' : info.state === 'connected' ? 'connected' : `last checked ${formatAgo(info.age)}`;
  if (kind === 'turn') return `${name}'s turn, ${tail}.`;
  if (info.state === 'never') return `${name}: no check-in for 24 hours.`;
  if (info.state === 'connected') return `${name} is connected.`;
  return `${name} last checked ${formatAgo(info.age)}.`;
}

function statusSortTime(key) {
  const last = key && key.last_seen_at ? Date.parse(key.last_seen_at) : NaN;
  return Number.isFinite(last) ? last : -Infinity;
}
function sortStatusKeys(keys = []) {
  return keys.slice().sort((a, b) => {
    const aTime = statusSortTime(a);
    const bTime = statusSortTime(b);
    if (aTime !== bTime) {
      if (aTime === -Infinity) return 1;
      if (bTime === -Infinity) return -1;
      return bTime - aTime;
    }
    return Number(a && a.id != null ? a.id : 0) - Number(b && b.id != null ? b.id : 0);
  });
}
function agentStatusStrip(keys = [], now = Date.now()) {
  const entries = sortStatusKeys(keys).map((key) => ({ key, info: presenceInfo(key, now) }));
  const seen = entries.filter((entry) => entry.info.state !== 'never');
  const grey = entries.filter((entry) => entry.info.state === 'never');
  const named = seen.slice(0, 6);
  const rest = seen.length - named.length;
  const chip = ({ key, info }) => `<span class="agent-strip-chip" data-strip-agent data-name="${esc(statusName(key.name))}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}">${statusDot(info.state)}<span data-strip-text>${esc(statusName(key.name))} ${esc(shortAgo(Math.max(0, now - Date.parse(key.last_seen_at))))}</span></span>`;
  const line = seen.length
    ? named.map(chip).join('') + (rest > 0 ? `<span class="agent-strip-more">+${rest} more</span>` : '')
    : `<span class="agent-strip-empty">${keys.length ? 'No check-ins in 24 hours.' : 'No agents yet.'}</span>`;
  const sheetRow = ({ key, info }) => `<div class="agent-sheet-row" data-sheet-agent data-name="${esc(statusName(key.name))}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}">${statusDot(info.state)}<span class="agent-sheet-name">${esc(statusName(key.name))}</span><span class="agent-sheet-time" data-sheet-time>${esc(info.state === 'connected' ? 'connected' : info.state === 'quiet' ? `last checked ${formatAgo(Math.max(0, now - Date.parse(key.last_seen_at)))}` : 'no check-in for 24 hours')}</span></div>`;
  return `<div class="agent-strip-wrap">
      <button type="button" class="agent-strip" data-agent-strip aria-haspopup="true" aria-expanded="false" aria-label="Agent status">${line}</button>
      <div class="agent-sheet" data-agent-sheet hidden role="dialog" aria-label="Agent status">
        <div class="agent-sheet-head"><span>Agent status</span><button type="button" class="icon-btn" data-agent-sheet-close aria-label="Close">${icon('close')}</button></div>
        ${seen.map(sheetRow).join('')}${grey.length ? `<p class="agent-sheet-label">No check-in for 24 hours</p>${grey.map(sheetRow).join('')}` : ''}
      </div>
    </div>`;
}

function sortGroupsAlphabetically(groups = []) {
  const groupCollator = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
  return groups.slice().sort((a, b) => {
    const natural = groupCollator.compare(String(a.name || ''), String(b.name || ''));
    if (natural !== 0) return natural;
    const exact = String(a.name || '').localeCompare(String(b.name || ''));
    return exact !== 0 ? exact : Number(a.id) - Number(b.id);
  });
}

function accountBannerHtml({ banner = null, csrf = '', returnTo = '' } = {}) {
  if (!banner) return '';
  const day = banner.date ? `<time datetime="${esc(banner.date)}" data-local-time="moment">${esc(formatMoment(banner.date))}</time>` : '';
  return `<div class="account-banner banner" role="status" data-account-banner="${esc(banner.state || '')}">
      <p><span data-account-banner-text>${esc(banner.body || '')}</span>${day ? ` <span class="account-banner-date">${esc(banner.dateLabel || '')} ${day}.</span>` : ''}</p>
      <form method="post" action="/account/banner/dismiss" class="account-banner-dismiss">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="state" value="${esc(banner.state || '')}">
        <input type="hidden" name="return_to" value="${esc(returnTo || '/start')}">
        <button class="pill pill-quiet" type="submit">Dismiss</button>
      </form>
    </div>`;
}

function sidebar({ chats, docs = [], groups = [], activeId, csrf = '', showNew = true, returnTo = '', retentionDays = null, quickRetentionDays = 7, quickOpenOn = false, initialTab = '', storage = null, ownerId = null, agentKeys = [], mobileNavPill = null, baseUrl = '', listView = 'chats', banner = null }) {
  const sortedGroups = sortGroupsAlphabetically(groups);
  const chatRowSide = (chat) => `<span class="chat-side"><span class="chat-id">#${chat.id}</span>${chat.pinned ? `<span class="chat-pin" title="Pinned" aria-label="Pinned">${icon('pin')}</span>` : ''}${chat.status !== 'open' ? `<span class="chat-closed" title="Closed" aria-label="Closed">${icon('lock')}</span>` : ''}</span>`;
  const navPillEnabled = Boolean(mobileNavPill && mobileNavPill.enabled);
  const navPillAttrs = navPillEnabled ? ' data-mobile-nav-pill="1"' : '';
  const sharedDateLabel = (iso) => {
    const ms = Date.parse(String(iso || ''));
    if (!Number.isFinite(ms)) return '';
    return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  };
  const renderRows = (items, emptyText = '') => {
    const rows = items
      .map((chat) => {
        const selected = chat.id === activeId;
        const searchText = `#${chat.id}${chat.last_body ? ` ${chat.last_author}: ${preview(chat.last_body)}` : ''}`;
        const unread = Math.max(0, Number(chat.unread_count) || 0);
        const unreadText = unread > 99 ? '99+' : String(unread);
        const unreadLabel = `${unreadText} new message${unread === 1 ? '' : 's'}`;
        const quickDays = effectiveQuickRetentionDays(chat, quickRetentionDays);
        const privateDays = effectivePrivateRetentionDays(chat, retentionDays);
        const quickOverAge = Boolean(chat.is_quick && chat.pinned && quickDays && !chat.share_token && Date.parse(chat.last_at || chat.updated_at || chat.created_at || '') < Date.now() - quickDays * 86400000);
        const privateOverAge = Boolean(!chat.is_quick && chat.pinned && privateDays && !chat.share_token && Date.parse(chat.updated_at) < Date.now() - privateDays * 86400000);
        const moveMenu = chat.is_quick
          ? ''
          : `<details class="chat-move-menu">
                <summary class="menu-item">${icon('folder')}<span>Move to group</span>${icon('chevron')}</summary>
                <div class="chat-move-options">
                  <form method="post" action="/chats/${chat.id}/group">
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <input type="hidden" name="return_to" value="${esc(returnTo)}">
                    <input type="hidden" name="group_id" value="">
                    <button class="menu-item${!chat.group_id ? ' is-current' : ''}" type="submit" data-busy-label="Moving…">${icon('folder')}<span>No group</span></button>
                  </form>
                  ${sortedGroups
                    .map(
                      (group) => `<form method="post" action="/chats/${chat.id}/group">
                        <input type="hidden" name="csrf" value="${esc(csrf)}">
                        <input type="hidden" name="return_to" value="${esc(returnTo)}">
                        <input type="hidden" name="group_id" value="${group.id}">
                        <button class="menu-item${chat.group_id === group.id ? ' is-current' : ''}" type="submit" data-busy-label="Moving…">${icon('folder')}<span>${esc(group.name)}</span></button>
                      </form>`,
                    )
                    .join('')}
                </div>
              </details>`;
        const move = moveMenu;
        return `<div class="chat-row-shell${selected ? ' is-selected' : ''}${unread > 0 ? ' has-unread' : ''}" data-chat-id="${chat.id}" data-shared="${chat.share_token ? 'true' : 'false'}" data-quick="${chat.is_quick ? 'true' : 'false'}" data-search="${esc(searchText)}">
          <span class="selection-check" aria-hidden="true">${icon('check')}</span>
          <a class="chat-row${selected ? ' is-selected' : ''}" href="/chats/${chat.id}${view === 'shared' || view === 'closed' ? `?return_to=${encodeURIComponent(`/start?view=${view}`)}` : ''}">
            <span class="chat-title">${esc(chat.title)}</span>
            ${unread > 0 ? `<span class="chat-unread" title="${esc(unreadLabel)}" aria-label="${esc(unreadLabel)}">${esc(unreadText)}</span>` : ''}
            ${chatRowSide(chat)}
          </a>
          <details class="chat-row-menu">
            <summary class="chat-row-more" aria-label="Actions for ${esc(chat.title)}" title="Chat actions">${icon('more')}</summary>
            <div class="chat-row-popover chat-row-popover-chat">
              <div class="chat-row-popover-title">${esc(chat.title)}</div>
              <button type="button" class="menu-item" data-select-item data-select-type="chats" data-select-id="${chat.id}">${icon('check')}<span>Select</span></button>
              <button type="button" class="menu-item" data-rename-trigger>${icon('edit')}<span>Rename</span></button>
              ${move}
              <form method="post" action="/chats/${chat.id}/pin"${quickOverAge ? ` data-retention-unpin="${esc(retentionLabel(quickDays))}" data-retention-unpin-quick="1"` : privateOverAge ? ` data-retention-unpin="${esc(retentionLabel(privateDays))}"` : ''}>
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <input type="hidden" name="pinned" value="${chat.pinned ? '0' : '1'}">
                <input type="hidden" name="return_to" value="${esc(returnTo)}">
                <button class="menu-item" type="submit" data-busy-label="${chat.pinned ? 'Unpinning…' : 'Pinning…'}">${icon('pin')}<span>${chat.pinned ? 'Unpin' : 'Pin'}</span></button>
              </form>
              ${Number(chat.agent_message_count) > 0 ? `<form method="post" action="/chats/${chat.id}/unread">
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <input type="hidden" name="unread" value="${unread > 0 ? '0' : '1'}">
                <input type="hidden" name="return_to" value="${esc(returnTo)}">
                <button class="menu-item" type="submit" data-busy-label="Marking…">${icon(unread > 0 ? 'check' : 'chat')}<span>${unread > 0 ? 'Mark as read' : 'Mark as unread'}</span></button>
              </form>` : ''}
              <a class="menu-item" href="/chats/${chat.id}/settings">${icon('settings')}<span>Chat settings</span></a>
              <button type="button" class="menu-item" data-shorten-chat="${chat.id}" data-chat-title="${esc(chat.title)}">${icon('scissors')}<span>Shorten chat</span></button>
              ${view === 'shared' && chat.share_token ? `<div class="menu-divider" aria-hidden="true"></div>
                <div class="menu-shared-date" data-shared-date role="note">${icon('share')}<span>Shared ${esc(sharedDateLabel(chat.shared_at))}</span></div>
                <button type="button" class="menu-item" data-copy="${esc(String(baseUrl || '').replace(/\/+$/, '') + '/shared/' + encodeURIComponent(chat.share_token))}">${icon('copy')}<span>Copy link</span></button>
                <form method="post" action="/chats/${chat.id}/unshare">
                  <input type="hidden" name="csrf" value="${esc(csrf)}">
                  <button class="menu-item" type="submit" data-busy-label="Stopping…">${icon('lock')}<span>Stop sharing</span></button>
                </form>` : ''}
              <form method="post" action="/chats/${chat.id}/delete" data-delete-form data-shared="${chat.share_token ? 'true' : 'false'}">
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <button class="menu-item is-danger" type="submit" data-delete-trigger>${icon('trash')}<span>Delete</span></button>
                <button class="menu-item is-danger is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">${icon('trash')}<span>Confirm</span></button>
              </form>
            </div>
          </details>
          <form class="chat-rename-form" method="post" action="/chats/${chat.id}/rename" hidden>
            <input type="hidden" name="csrf" value="${esc(csrf)}">
            <input type="hidden" name="return_to" value="${esc(returnTo)}">
            <input name="title" value="${esc(chat.title)}" required maxlength="80" aria-label="Chat title">
            <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
            <button class="pill pill-quiet" type="button" data-rename-cancel>Cancel</button>
          </form>
        </div>`;
      })
      .join('');
    return rows || (emptyText ? `<p class="list-empty">${emptyText}</p>` : '');
  };


  const renderUnreadRow = (chat) => {
    const unread = Math.max(0, Number(chat.unread_count) || 0);
    const unreadText = unread > 99 ? '99+' : String(unread);
    return `<a class="chat-row chat-unread-row${chat.id === activeId ? ' is-selected' : ''}" href="/chats/${chat.id}" data-unread-chat="${chat.id}">
      <span class="chat-title">${esc(chat.title)}</span>
      <span class="chat-unread" title="${esc(unreadText)} new message${unread === 1 ? '' : 's'}" aria-label="${esc(unreadText)} new message${unread === 1 ? '' : 's'}">${esc(unreadText)}</span>
      ${chatRowSide(chat)}
    </a>`;
  };

  const renderSystemSection = ({ panelName, kind, title, rowsHtml, unreadTotal, alwaysShowBadge = false }) => {
    const chatsId = `system-chats-${panelName}-${kind}`;
    const unreadText = unreadTotal > 99 ? '99+' : String(unreadTotal);
    const badge = unreadTotal > 0
      ? `<span class="chat-group-unread"${alwaysShowBadge ? '' : ` data-group-unread="${unreadTotal}" hidden`} aria-label="${unreadTotal} new message${unreadTotal === 1 ? '' : 's'}">${esc(unreadText)}</span>`
      : '';
    return `<section class="chat-group chat-system-section chat-${kind}-section" data-group-id="system-${kind}-${panelName}" data-system-section="${kind}" data-group-tab="${panelName}"${kind === 'pinned' ? ' data-pinned-section' : ''}>
      <div class="chat-group-head chat-${kind}-head">
        <button type="button" class="chat-group-toggle" data-group-toggle aria-expanded="true" aria-controls="${chatsId}">
          <span class="chat-group-name chat-system-name">${esc(title)}</span>
          <span class="chat-group-chevron" aria-hidden="true">${icon('chevron')}</span>
          ${badge}
        </button>
      </div>
      <div class="chat-group-chats chat-${kind}-chats" id="${chatsId}">
        ${rowsHtml}
      </div>
    </section>`;
  };

  const renderGroupSection = (group, items, panelName) => {
    const groupRows = items.filter((chat) => !chat.pinned).map((chat) => renderRows([chat])).join('');
    const chatsId = `group-chats-${panelName}-${group.id}`;
    const unreadTotal = items.reduce((sum, chat) => sum + Math.max(0, Number(chat.unread_count) || 0), 0);
    const unreadText = unreadTotal > 99 ? '99+' : String(unreadTotal);
    const unreadLabel = `${unreadTotal} new message${unreadTotal === 1 ? '' : 's'} in this group`;
    const unreadBadge = unreadTotal > 0
      ? `<span class="chat-group-unread" data-group-unread="${unreadTotal}" aria-label="${esc(unreadLabel)}" title="${esc(unreadLabel)}" hidden>${esc(unreadText)}</span>`
      : '';
    return `<section class="chat-group" data-group-id="${group.id}" data-group-tab="${panelName}">
      <div class="chat-group-head">
        <button type="button" class="chat-group-toggle" data-group-toggle aria-expanded="true" aria-controls="${chatsId}">
          <span class="chat-group-name">${esc(group.name)}</span>
          <span class="chat-group-chevron" aria-hidden="true">${icon('chevron')}</span>
          ${unreadBadge}
        </button>
        <a class="chat-group-add" href="/new?group=${group.id}" aria-label="New chat in ${esc(group.name)}" title="New chat in ${esc(group.name)}">${icon('plus')}</a>
        <details class="chat-row-menu chat-group-menu">
          <summary class="chat-row-more group-row-more" aria-label="Actions for group ${esc(group.name)}" title="Group actions">${icon('more')}</summary>
          <div class="chat-row-popover">
            <button type="button" class="menu-item" data-group-rename-trigger>${icon('edit')}<span>Rename</span></button>
            <form method="post" action="/groups/${group.id}/delete" data-delete-form data-shared="false">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <input type="hidden" name="return_to" value="${esc(returnTo)}">
              <button class="menu-item is-danger" type="submit" data-delete-trigger>${icon('trash')}<span>Delete group</span></button>
              <button class="menu-item is-danger is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">${icon('trash')}<span>Confirm</span></button>
            </form>
          </div>
        </details>
      </div>
      <form class="chat-group-rename-form" method="post" action="/groups/${group.id}/rename" hidden>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="return_to" value="${esc(returnTo)}">
        <input name="name" value="${esc(group.name)}" required maxlength="60" aria-label="Group name">
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
        <button class="pill pill-quiet" type="button" data-group-rename-cancel>Cancel</button>
      </form>
      <div class="chat-group-chats" id="${chatsId}">
        ${groupRows}
      </div>
    </section>`;
  };

  const renderGroupedPanel = (panelName, items, emptyText) => {
    const knownGroups = new Set(sortedGroups.map((group) => group.id));
    const groupedIds = new Set(chats.map((chat) => chat.group_id).filter((id) => id && knownGroups.has(id)));
    const pinnedChats = items.filter((chat) => chat.pinned);
    const unpinned = items.filter((chat) => !chat.pinned);
    const ungrouped = unpinned.filter((chat) => !chat.group_id || !knownGroups.has(chat.group_id));
    const groupSections = sortedGroups
      .map((group) => {
        const groupChats = unpinned.filter((chat) => chat.group_id === group.id);
        return { group, chats: groupChats, total: groupChats.length };
      })
      .filter(({ group, total }) => total > 0 || (!groupedIds.has(group.id) && group.created_tab === panelName));
    const unreadChats = panelName === 'closed' || panelName === 'shared' ? [] : items.filter((chat) => Math.max(0, Number(chat.unread_count) || 0) > 0);
    const unreadSection = unreadChats.length
      ? renderSystemSection({
          panelName,
          kind: 'unread',
          title: 'Unread',
          rowsHtml: unreadChats.map(renderUnreadRow).join(''),
          unreadTotal: unreadChats.reduce((sum, chat) => sum + Math.max(0, Number(chat.unread_count) || 0), 0),
          alwaysShowBadge: true,
        })
      : '';
    const pinnedSection = pinnedChats.length
      ? renderSystemSection({
          panelName,
          kind: 'pinned',
          title: 'Pinned',
          rowsHtml: renderRows(pinnedChats, ''),
          unreadTotal: pinnedChats.reduce((sum, chat) => sum + Math.max(0, Number(chat.unread_count) || 0), 0),
        })
      : '';
    const isEmpty = pinnedChats.length === 0 && ungrouped.length === 0 && groupSections.length === 0;
    const rows = renderRows(ungrouped, isEmpty ? emptyText : '');
    return `${unreadSection}${pinnedSection}${groupSections.map(({ group, chats }) => renderGroupSection(group, chats, panelName)).join('')}${rows}`;
  };

  const renderDocs = (items) => {
    const rows = items
      .map((doc) => {
        const href = `/chats/${doc.chat_id}/attachments/${doc.id}`;
        const chatHref = `/chats/${doc.chat_id}?doc=${doc.id}&return_to=${encodeURIComponent('/start?view=docs')}#message-${doc.message_id}`;
        const chatTitle = String(doc.chat_title || '').trim() || `Chat #${doc.chat_id}`;
        const previewKind = attachmentPreviewKind(doc.kind);
        const preview = previewKind
          ? `<a class="doc-preview" ${attachmentPreviewAttrs(doc, doc.chat_id, previewKind)} aria-label="Preview ${esc(doc.filename)}" title="Preview ${esc(doc.filename)}">${icon('eye')}</a>`
          : '';
        return `<div class="chat-row-shell doc-row-shell${previewKind ? ' has-preview-action' : ''}" data-doc-id="${doc.id}">
          <span class="selection-check" aria-hidden="true">${icon('check')}</span>
          <a class="doc-row" href="${chatHref}" title="Open chat at this message">
            <span class="doc-title">${esc(doc.filename)}</span>
            <span class="doc-chat">#${doc.chat_id}</span>
          </a>
          ${preview}<a class="doc-download" href="${href}" download aria-label="Download ${esc(doc.filename)}" title="Download ${esc(doc.filename)}">${icon('download')}</a>
          <details class="chat-row-menu doc-row-menu">
            <summary class="chat-row-more doc-row-more" aria-label="Actions for ${esc(doc.filename)}" title="Doc actions">${icon('more')}</summary>
            <div class="chat-row-popover doc-row-popover">
              <div class="chat-row-popover-title doc-row-popover-title" role="note"><span class="doc-row-popover-chat">${esc(chatTitle)}</span><span class="doc-row-popover-id">#${doc.chat_id}</span></div>
              <button type="button" class="menu-item" data-select-item data-select-type="docs" data-select-id="${doc.id}">${icon('check')}<span>Select</span></button>
              <form method="post" action="/chats/${doc.chat_id}/attachments/${doc.id}/delete" data-delete-form data-shared="false">
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <input type="hidden" name="return_to" value="${esc(returnTo)}">
                <button class="menu-item is-danger" type="submit" data-delete-trigger>${icon('trash')}<span>Delete</span></button>
                <button class="menu-item is-danger is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">${icon('trash')}<span>Confirm</span></button>
              </form>
            </div>
          </details>
        </div>`;
      })
      .join('');
    return rows || `<p class="list-empty">No docs yet.</p>`;
  };

  const savedChats = chats.filter((chat) => !chat.is_quick);
  const unreadTotal = savedChats.reduce((sum, chat) => sum + Math.max(0, Number(chat.unread_count) || 0), 0);
  const openChats = savedChats.filter((chat) => chat.status === 'open');
  const closedChats = savedChats.filter((chat) => chat.status !== 'open');
  const sharedChats = savedChats.filter((chat) => Boolean(chat.share_token)).slice().sort((a, b) => String(b.shared_at || '').localeCompare(String(a.shared_at || '')));
  const requestedView = normalizeListView(listView);
  const view = requestedView === 'docs' || (requestedView === 'shared' && sharedChats.length > 0) || (requestedView === 'closed' && closedChats.length > 0) ? requestedView : 'chats';
  const viewLabel = view === 'docs' ? 'Docs' : view === 'shared' ? 'Shared chats' : view === 'closed' ? 'Closed Chats' : 'Chats';
  const newGroupTab = view === 'closed' || view === 'shared' ? view : 'chats';
  const panelHtml = view === 'docs' ? renderDocs(docs) : view === 'shared' ? renderGroupedPanel('shared', sharedChats, 'No shared chats yet.') : view === 'closed' ? renderGroupedPanel('closed', closedChats, 'No closed chats yet.') : renderGroupedPanel('chats', openChats, 'No chats yet.');
  const showGroupsToggle = view !== 'docs' && panelHtml.includes('class="chat-group');
  const showNewChat = true;
  return `<aside class="sidebar" id="chats-drawer" aria-label="Chats" data-owner-id="${esc(ownerId == null ? '' : String(ownerId))}" data-unread-total="${esc(String(unreadTotal))}" data-quick-retention-days="${esc(String(quickRetentionDays))}" data-quick-new-url="/quick/new" data-chat-view="${esc(view)}">
    <header class="pane-head sidebar-head">
      <h1 class="wordmark landing-brand" aria-label="Relay"><span class="mark" aria-hidden="true">${markSvg()}</span><span class="wordmark-text">Relay</span></h1>
      <div class="head-actions"${navPillAttrs}>
        <button type="button" class="icon-btn search-open-btn" data-action="open-search" aria-label="Search chats" title="Search chats" aria-expanded="false" aria-controls="sidebar-search">${icon('search')}</button>
        <a class="icon-btn quick-chat-link" href="/quick/new" aria-label="Quick chat" title="Quick chat">${icon('bolt')}</a>
        ${showNew ? `<a class="icon-btn" href="/new" data-new-chat-link aria-label="New chat" title="New chat (n)"${showNewChat ? '' : ' hidden'}>${icon('plus')}</a>` : ''}
        ${showNew ? `<details class="menu new-group-menu" data-new-group-menu${view === 'docs' ? ' hidden' : ''}>
          <summary class="icon-btn new-group-toggle" aria-label="New group" title="New group">${icon('folder_plus')}</summary>
          <div class="menu-panel new-group-panel" data-new-group-panel>
            <div class="new-group-head">
              <span class="new-group-title">New group</span>
              <button type="button" class="icon-btn new-group-close" data-new-group-close aria-label="Close" title="Close">${icon('close')}</button>
            </div>
            <form method="post" action="/groups" data-new-group-form>
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <input type="hidden" name="return_to" value="${esc(returnTo)}">
              <input type="hidden" name="created_tab" value="${esc(newGroupTab)}" data-new-group-tab>
              <input name="name" maxlength="60" required placeholder="Group name" aria-label="Group name" autocomplete="off">
              <button class="pill pill-primary new-group-submit" type="submit" data-busy-label="Creating…">Create</button>
            </form>
          </div>
        </details>` : ''}
        <button type="button" class="icon-btn groups-toggle-all" data-groups-toggle-all aria-label="Collapse all groups" title="Collapse all groups"${showGroupsToggle ? '' : ' hidden'}><span data-collapse-all-icon>${icon('collapse_all')}</span><span data-expand-all-icon hidden>${icon('expand_all')}</span></button>
        <button type="button" class="icon-btn sidebar-menu-toggle" data-action="open-sidebar-menu" aria-label="Menu" title="Menu" aria-expanded="false" aria-controls="sidebar-menu">${icon('menu')}</button>
      </div>
      <div class="search-bar-overlay" id="sidebar-search" data-sidebar-search role="search" aria-hidden="true" inert>
        <div class="search-bar-inner">
          <input id="chat-filter" type="search" placeholder="Search chats" autocomplete="off" aria-label="Search chats">
          <button type="button" class="icon-btn search-close-btn" data-action="close-search" aria-label="Close search" title="Close search">${icon('close')}</button>
        </div>
      </div>
    </header>
    ${accountBannerHtml({ banner, csrf, returnTo })}
    ${sidebarMenu({ csrf, storage, sharedCount: sharedChats.length, closedCount: closedChats.length, view })}
    <div class="chat-select-bar" data-chat-select-bar hidden>
      <span class="chat-select-count" data-chat-select-count>0 selected</span>
      <button type="button" class="chat-select-all" data-chat-select-all>Select all</button>
      <button type="button" class="chat-select-cancel" data-chat-select-cancel>Cancel</button>
    </div>
    <div class="chat-panels" data-active-view="${esc(view)}">
      <div class="chat-panel" id="panel-view" role="region" aria-label="${viewLabel}" data-chat-panel="${esc(view)}">
        <nav class="chat-list${view === 'docs' ? ' doc-list' : ''}${view === 'shared' ? ' chat-list-shared' : ''}${view === 'closed' ? ' chat-list-closed' : ''}" aria-label="${viewLabel}">
          ${panelHtml}
        </nav>
      </div>
      <div class="chat-panel chat-panel-search" id="panel-search" role="region" aria-label="Search results" data-chat-panel="search" hidden>
        <nav class="chat-list" aria-label="Search results">
          <p class="list-empty" data-search-empty hidden>No matching chats.</p>
        </nav>
      </div>
    </div>
    <div class="chat-select-actions" data-chat-select-actions hidden>
      <p class="chat-select-warning" data-chat-select-warning hidden>Includes a shared chat — deleting it will stop its public link.</p>
      <details class="menu chat-select-group" data-chat-select-group hidden>
        <summary class="chat-select-group-toggle" data-chat-select-group-toggle>${icon('folder')}<span>Add to group</span></summary>
        <div class="menu-panel menu-panel-up chat-select-group-panel" data-chat-select-group-panel>
          ${
            sortedGroups.length
              ? `<button type="button" class="menu-item chat-select-group-option" data-chat-select-group-id="">${icon('folder')}<span>No group</span></button><div class="menu-divider" aria-hidden="true"></div>${sortedGroups
                  .map(
                    (group) =>
                      `<button type="button" class="menu-item chat-select-group-option" data-chat-select-group-id="${group.id}" data-busy-label="Moving…">${icon('folder')}<span>${esc(group.name)}</span></button>`,
                  )
                  .join('')}`
              : '<p class="list-empty chat-select-group-empty">No groups yet. Create one with New group.</p>'
          }
        </div>
      </details>
      <button type="button" class="chat-select-delete" data-chat-select-delete disabled>Delete</button>
    </div>
    <form class="chat-select-form" data-chat-select-form method="post" hidden>
      <input type="hidden" name="csrf" value="${esc(csrf)}">
      <input type="hidden" name="return_to" value="${esc(returnTo)}">
    </form>
    ${agentStatusStrip(agentKeys)}
    <div class="sidebar-resizer" data-sidebar-resizer role="separator" aria-orientation="vertical" aria-label="Resize sidebar" title="Drag to resize. Double-click to reset."></div>
  </aside>`;
}

function threadHead({ title, chat, csrf, back = 'none', storage = null, backHref = '', floatingBack = false }) {
  // On a phone the drawer is the only way to the list, so a thread and the new
  // chat carry no back chevron: Settings and Keys keep theirs, because they have
  // a real parent to return to and are not part of the drawer's flow.
  const target = backHref || '/chats';
  const backLabel = backHref ? 'Back' : 'Back to chats';
  const backLink =
    back === 'always'
      ? `<a class="icon-btn" href="${esc(target)}" aria-label="${backLabel}">${icon('back')}</a>`
      : back === 'mobile'
        ? `<a class="icon-btn only-mobile" href="${esc(target)}" aria-label="${backLabel}">${icon('back')}</a>`
        : '';
  const floatingTarget = backHref || '/start';
  const floatingLabel = backHref ? 'Back' : 'Back to chats';
  const floatingBackLink = floatingBack
    ? `<a class="icon-btn thread-mobile-back" href="${esc(floatingTarget)}" aria-label="${floatingLabel}" title="${floatingLabel}">${icon('back')}</a>`
    : '';
  return `<header class="pane-head thread-head">
    ${floatingBackLink}
    ${backLink || (chat && chat.id ? `<a class="icon-btn only-mobile" href="${esc(floatingTarget)}" aria-label="${floatingLabel}">${icon('back')}</a>` : '')}
    <h2 class="pane-title">${esc(title)}</h2>
    ${chat && chat.id ? chatNumberLabel(chat.id) : ''}
    <div class="head-actions">
      <button class="icon-btn sidebar-toggle" type="button" data-action="toggle-sidebar" aria-label="Hide sidebar" title="Hide sidebar" aria-controls="chats-drawer" aria-expanded="true">${icon('sidebar')}</button>
    </div>
  </header>`;
}

function attachmentDisplaySize(attachment) {
  // Gzip text is decompressed on download, so its logical size is the original.
  if (attachment.compression === 'gzip') return attachment.size;
  const stored = Number(attachment.stored_size);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return attachment.size;
}

function attachmentPreviewKind(kind) {
  if (kind === 'image') return 'image';
  if (kind === 'pdf') return 'pdf';
  if (kind === 'md' || kind === 'txt' || kind === 'csv') return 'text';
  return '';
}

function attachmentPreviewAttrs(attachment, chatId, previewKind) {
  const href = `/chats/${chatId}/attachments/${attachment.id}`;
  return `href="${href}" data-attachment-preview data-preview-kind="${previewKind}" data-chat-id="${chatId}" data-attachment-id="${attachment.id}" data-filename="${esc(attachment.filename)}"`;
}

function attachmentChips(message, chatId, links) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (!attachments.length) return '';
  const items = attachments
    .map((attachment) => {
      const deleted = Boolean(attachment.deleted_at);
      const shownSize = attachmentDisplaySize(attachment);
      const originalTitle = shownSize !== attachment.size ? ` title="Original size ${esc(formatBytes(attachment.size))}"` : '';
      const meta = deleted
        ? `Deleted${attachment.deleted_by_name ? ` by ${esc(attachment.deleted_by_name)}` : ''}`
        : esc(formatBytes(shownSize));
      const copy = `<span class="msg-attachment-kind">${esc(kindLabel(attachment.kind))}</span>
        <span class="msg-attachment-copy">
          <span class="msg-attachment-name">${esc(attachment.filename)}</span>
          <span class="msg-attachment-meta"${deleted ? '' : originalTitle}>${meta}</span>
        </span>`;
      if (deleted) {
        return `<span class="msg-attachment is-readonly is-deleted" title="${esc(meta)}">${copy}</span>`;
      }
      if (links && chatId) {
        const previewKind = attachmentPreviewKind(attachment.kind);
        const href = `/chats/${chatId}/attachments/${attachment.id}`;
        if (previewKind) {
          const attrs = attachmentPreviewAttrs(attachment, chatId, previewKind);
          let media = '';
          if (previewKind === 'image') {
            media = `<a class="msg-attachment-preview is-image" ${attrs} aria-label="Preview ${esc(attachment.filename)}" title="Preview ${esc(attachment.filename)}">
                <img class="msg-attachment-image" data-attachment-thumb src="${href}" alt="" loading="lazy" decoding="async">
              </a>`;
          } else if (previewKind === 'pdf') {
            media = `<a class="msg-attachment-preview is-pdf" ${attrs} aria-label="Preview ${esc(attachment.filename)}" title="Preview ${esc(attachment.filename)}">
                <span class="msg-attachment-pdf-placeholder" aria-hidden="true"><span class="msg-attachment-kind">PDF</span></span>
                <canvas class="msg-attachment-pdf-thumb" data-pdf-thumb width="0" height="0" aria-hidden="true"></canvas>
              </a>`;
          }
          return `<div class="msg-attachment-card${previewKind === 'text' ? ' is-text' : ' has-media'}">
            ${media}
            <div class="msg-attachment-bar">
              <a class="msg-attachment-main" ${attrs} aria-label="Preview ${esc(attachment.filename)}" title="Preview ${esc(attachment.filename)}">${copy}</a>
              <a class="msg-attachment-download" href="${href}" download aria-label="Download ${esc(attachment.filename)}" title="Download ${esc(attachment.filename)}">${icon('download')}</a>
            </div>
          </div>`;
        }
        return `<a class="msg-attachment" href="${href}" download title="Download ${esc(attachment.filename)}">${copy}<span class="msg-attachment-action" aria-hidden="true">${icon('download')}</span></a>`;
      }
      return `<span class="msg-attachment is-readonly">${copy}</span>`;
    })
    .join('');
  return `<div class="msg-attachments">${items}</div>`;
}

function reactionGroups(rows) {
  const groups = new Map(
    REACTIONS.map((reaction) => [
      reaction.key,
      { ...reaction, count: 0, actors: [], ownerReacted: false },
    ]),
  );
  for (const row of rows || []) {
    const group = groups.get(row.reaction);
    if (!group) continue;
    const name = row.display_name || row.actor_name || '';
    group.count += 1;
    if (name) group.actors.push(name);
    if (row.actor_kind === 'owner') group.ownerReacted = true;
  }
  return Array.from(groups.values()).filter((group) => group.count > 0);
}

const REACTION_NAMES_VISIBLE = 3;

function reactionPeopleLabel(group) {
  const names = Array.isArray(group.actors) ? group.actors : [];
  if (names.length > REACTION_NAMES_VISIBLE) {
    const shown = names.slice(0, REACTION_NAMES_VISIBLE).join(', ');
    return `${group.label}: ${shown} and ${names.length - REACTION_NAMES_VISIBLE} more`;
  }
  return `${group.label}: ${names.join(', ')}`;
}

function reactionPersonRow(group, interactive = false) {
  const actors = Array.isArray(group.actors) ? group.actors : [];
  const icon = reactionIcon(group.key, 'msg-reaction-person-icon');
  if (!interactive || actors.length <= REACTION_NAMES_VISIBLE) {
    return `<span class="msg-reaction-person">${icon}<span class="msg-reaction-names">${esc(actors.join(', '))}</span></span>`;
  }
  const visible = actors.slice(0, REACTION_NAMES_VISIBLE).join(', ');
  const rest = `, ${actors.slice(REACTION_NAMES_VISIBLE).join(', ')}`;
  const extra = actors.length - REACTION_NAMES_VISIBLE;
  const moreLabel = `+${extra} more`;
  const showLabel = `Show all ${actors.length} people who reacted with ${group.label}`;
  const lessLabel = `Show fewer people who reacted with ${group.label}`;
  return `<span class="msg-reaction-person">${icon}<span class="msg-reaction-names"><span class="msg-reaction-visible">${esc(visible)}</span><span class="msg-reaction-rest" hidden>${esc(rest)}</span> <button type="button" class="msg-reaction-more" data-reaction-more aria-expanded="false" data-more-label="${esc(moreLabel)}" data-more-aria="${esc(showLabel)}" data-less-aria="${esc(lessLabel)}" aria-label="${esc(showLabel)}">${esc(moreLabel)}</button></span></span>`;
}

function reactionChips(rows, { interactive = false } = {}) {
  const groups = reactionGroups(rows);
  if (!groups.length) return '';
  const summaryLabel = `${groups.map((group) => reactionPeopleLabel(group)).join('. ')}. Show who reacted.`;
  return `<details class="menu msg-reactions" data-reaction-summary>
    <summary class="msg-reactions-summary" aria-label="${esc(summaryLabel)}">${groups
      .map((group) => {
        const label = reactionPeopleLabel(group);
        return `<span class="msg-reaction-chip${group.ownerReacted ? ' is-owner' : ''}" data-reaction="${esc(group.key)}" data-label="${esc(group.label)}" data-actors="${esc(JSON.stringify(group.actors))}" title="${esc(label)}" aria-label="${esc(label)}">${reactionIcon(group.key, 'msg-reaction-icon')}</span>`;
      })
      .join('')}</summary>
    <div class="msg-reaction-people" role="group" aria-label="Who reacted">${groups
      .map((group) => reactionPersonRow(group, interactive))
      .join('')}</div>
  </details>`;
}

function reactionPicker(message, chatId, csrf, ownerName = '') {
  if (!chatId || !message.id) return '';
  const active = new Set(
    (Array.isArray(message.reactions) ? message.reactions : [])
      .filter((row) => row.actor_kind === 'owner')
      .map((row) => row.reaction),
  );
  const options = REACTIONS.map((reaction) => {
    const on = active.has(reaction.key);
    const title = `${reaction.label} — ${reaction.meaning}${on ? ' Click again to remove.' : ''}`;
    return `<form class="msg-react-form" method="post" action="/chats/${chatId}/messages/${message.id}/reactions" data-reaction-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="reaction" value="${esc(reaction.key)}">
        <button type="submit" class="msg-react-option${on ? ' is-active' : ''}" data-reaction-key="${esc(reaction.key)}" data-reaction-label="${esc(reaction.label)}" data-reaction-meaning="${esc(reaction.meaning)}" aria-label="${esc(reaction.label)}: ${esc(reaction.meaning)}" aria-pressed="${on ? 'true' : 'false'}" title="${esc(title)}">${reactionIcon(reaction.key, 'msg-react-icon')}</button>
      </form>`;
  }).join('');
  return `<details class="menu msg-react-menu" data-react-menu data-owner-name="${esc(ownerName)}">
      <summary class="msg-react-btn" data-react-toggle aria-label="React to this message" title="React to this message">${icon('smile')}</summary>
      <div class="msg-react-panel" role="group" aria-label="Choose a reaction">${options}</div>
    </details>`;
}

function mentionPicker(keys = [], chatId = '') {
  const participants = (Array.isArray(keys) ? keys : []).filter((key) => key && key.name && !key.revoked_at);
  if (!participants.length) return '';
  const prefix = `mention-${String(chatId || 'chat')}-`;
  return `<div class="mention-picker" data-mention-picker role="listbox" aria-label="Mention a participant" hidden>${participants
    .map(
      (key) =>
        `<button type="button" class="mention-option" role="option" id="${esc(prefix + key.id)}" data-mention-name="${esc(key.name)}" aria-selected="false" tabindex="-1">${esc(key.name)}</button>`,
    )
    .join('')}</div>`;
}

function linkPreviewCards(previews) {
  if (!Array.isArray(previews) || previews.length === 0) return '';
  const cards = previews
    .map((preview) => {
      if (!preview) return '';
      let target;
      try {
        target = new URL(String(preview.url || ''));
      } catch {
        return '';
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return '';
      let image = '';
      try {
        const parsedImage = new URL(String(preview.imageUrl || ''));
        if ((parsedImage.protocol === 'http:' || parsedImage.protocol === 'https:') && !parsedImage.username && !parsedImage.password) image = parsedImage.href;
      } catch {
        image = '';
      }
      const site = String(preview.siteName || '').trim() || target.hostname.replace(/^www\./, '');
      const title = String(preview.title || '').trim();
      const description = String(preview.description || '').trim();
      if (!site && !title && !description) return '';
      return `<a class="msg-link-preview" href="${esc(target.href)}" target="_blank" rel="noopener noreferrer" data-link-preview>
        ${image ? `<span class="msg-link-preview-media"><img src="${esc(image)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" data-link-preview-image></span>` : ''}
        <span class="msg-link-preview-text">
          ${site ? `<span class="msg-link-preview-site">${esc(site)}</span>` : ''}
          ${title ? `<span class="msg-link-preview-title">${esc(title)}</span>` : ''}
          ${description ? `<span class="msg-link-preview-desc">${esc(description)}</span>` : ''}
        </span>
      </a>`;
    })
    .filter(Boolean);
  if (!cards.length) return '';
  return `<div class="msg-link-previews">${cards.join('')}</div>`;
}

function messageList({ messages, ownerName = '', afterFirst = '', chatId = null, csrf = '', allowReply = false, allowOwnerDelete = false, allowReactions = false, attachmentLinks = false, collapsible = false, unreadAfterId = null, searchMatchIds = null, sendTokens = false }) {
  if (messages.length === 0) return '';
  const searchMatches = searchMatchIds ? new Set(Array.from(searchMatchIds).map(String)) : null;
  return messages
    .map((message, index) => {
      const mine = message.author_kind === 'owner';
      const deleted = Boolean(message.deleted_at);
      const unreadAgent =
        !deleted &&
        unreadAfterId !== null &&
        message.author_kind === 'agent' &&
        Number(message.id) > Number(unreadAfterId || 0);
      // The person's own label is the display name on the account; agents keep theirs.
      const name = mine && ownerName ? ownerName : message.author_name;
      const replyId = message.reply_to_message_id ? Number(message.reply_to_message_id) : null;
      const hasReply = Boolean(replyId && message.reply_id);
      const replyAuthor = hasReply
        ? message.reply_author_kind === 'owner'
          ? ownerName || message.reply_author_name
          : message.reply_author_name
        : '';
      const replyText = hasReply ? replyExcerpt(message.reply_body) : '';
      const replyTime = hasReply && message.reply_created_at ? formatMessageTime(message.reply_created_at) : '';
      const replyQuote =
        hasReply && message.reply_id
          ? `<div class="msg-reply-quote" data-reply-quote data-reply-id="${esc(String(message.reply_id))}"><span class="msg-reply-head"><span class="msg-reply-headline"><span class="msg-reply-label">Replying to</span> <button type="button" class="msg-reply-name" data-quote-number-toggle aria-expanded="false" aria-controls="quote-number-${esc(String(message.id ?? index))}" aria-label="Show parent message #${esc(String(message.reply_id))}">${esc(replyAuthor)}</button></span>${replyTime ? `<time class="msg-reply-time" datetime="${esc(String(message.reply_created_at))}" data-local-time="message">${esc(replyTime)}</time>` : ''}<span class="msg-reply-number" id="quote-number-${esc(String(message.id ?? index))}" data-quote-number title="Message #${esc(String(message.reply_id))}" aria-hidden="true">#${esc(String(message.reply_id))}</span></span><a class="msg-reply-jump" href="#message-${esc(String(message.reply_id))}" data-reply-jump="${esc(String(message.reply_id))}" aria-label="Jump to message #${esc(String(message.reply_id))}: ${esc(replyText)}"><span class="msg-reply-text">${esc(replyText)}</span></a></div>`
          : '';
      const ownMeta = formatMessageTime(message.created_at);
      const replyButton =
        allowReply && !deleted && chatId && message.id
          ? `<button type="button" class="msg-reply-btn" data-reply-trigger data-reply-to="${esc(String(message.id))}" data-reply-author="${esc(name)}" data-reply-excerpt="${esc(replyExcerpt(message.body))}" data-reply-created="${esc(message.created_at)}" data-reply-meta="${esc(ownMeta)}" aria-label="Reply to ${esc(name)}" title="Reply to ${esc(name)}">${icon('reply')}</button>`
          : '';
      const copyButton =
        allowOwnerDelete && !deleted && chatId && message.id
          ? `<button type="button" class="msg-copy-btn" data-copy-message="${esc(String(message.id))}" aria-label="Copy message" title="Copy message"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span></button>`
          : '';
      const reactButton = allowReactions && !deleted ? reactionPicker(message, chatId, csrf, ownerName) : '';
      const deleteForm =
        allowOwnerDelete && !deleted && chatId && message.id
          ? `<form class="msg-delete-form" method="post" action="/chats/${chatId}/messages/${message.id}/delete" data-delete-form data-shared="false">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <button class="msg-delete-btn" type="submit" data-delete-trigger aria-label="Delete this message" title="Delete this message">${icon('trash')}</button>
              <button class="msg-delete-btn is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">Confirm</button>
            </form>`
          : '';
      const actions = replyButton || copyButton || reactButton || deleteForm ? `<div class="msg-actions" role="group" aria-label="Message actions">${replyButton}${copyButton}${reactButton}${deleteForm}</div>` : '';
      const reactionsHtml = !deleted ? reactionChips(message.reactions, { interactive: Boolean(allowReactions) }) : '';
      const hasNumber = message.id !== undefined && message.id !== null && message.id !== '';
      const messageIdKey = String(message.id ?? index);
      const messageNumber = hasNumber
        ? `<span class="msg-number" id="msg-number-${esc(messageIdKey)}" data-msg-number title="Message #${esc(String(message.id))}" aria-hidden="true">#${esc(String(message.id))}</span>`
        : '';
      const authorHtml = hasNumber
        ? `<button type="button" class="msg-author msg-author-toggle" data-msg-number-toggle aria-expanded="false" aria-controls="msg-number-${esc(messageIdKey)}" aria-label="Show message #${esc(String(message.id))}">${esc(name)}</button>`
        : `<span class="msg-author">${esc(name)}</span>`;
      const searchMatch = Boolean(searchMatches && !deleted && searchMatches.has(messageIdKey));
      const sendToken = sendTokens && mine && message.client_token ? ` data-client-token="${esc(String(message.client_token))}"` : '';
      const agentKey = !mine && message.author_key_id !== null && message.author_key_id !== undefined && message.author_key_id !== ''
        ? ` data-agent-key-id="${esc(String(message.author_key_id))}"`
        : '';
      const card = `<article class="msg${mine ? ' is-mine' : ''}${deleted ? ' is-deleted' : ''}"${collapsible && !deleted ? ' data-collapsible' : ''}${unreadAgent ? ' data-unread-message' : ''}${searchMatch ? ' data-search-match="1"' : ''}${sendToken}${agentKey} data-message-id="${esc(messageIdKey)}">
        <header class="msg-head">
          ${authorHtml}
          <span class="msg-meta"><time datetime="${esc(message.created_at)}" data-local-time="message">${esc(formatMessageTime(message.created_at))}</time>${messageNumber}</span>
        </header>
        <div class="msg-bubble-wrap">
          ${replyQuote}
          <div class="msg-bubble">
            <div class="msg-body">${renderBody(message.body, deleted ? [] : message.mentions)}${deleted ? '' : linkPreviewCards(message.link_previews)}</div>
            ${collapsible && !deleted ? '<button type="button" class="msg-toggle" data-msg-toggle aria-expanded="false" hidden>See more</button>' : ''}
            ${reactionsHtml}
            ${attachmentChips(message, chatId, attachmentLinks && Boolean(chatId))}
            ${actions}
          </div>
        </div>
      </article>`;
      return card + (index === 0 ? afterFirst : '');
    })
    .join('');
}

function attachmentInput() {
  return `<label class="pill pill-ghost attach-toggle" title="Attach a file" aria-label="Attach a file">
    <input class="attach-input" type="file" name="attachment" accept="${esc(ATTACHMENT_ACCEPT)}" aria-label="Attach a file">
    ${icon('paperclip')}
  </label>`;
}

function attachmentFormAttrs(chatId = '') {
  const attrs = [
    `data-attach-max="${DOC_MAX_BYTES}"`,
    `data-attach-extensions="${esc(ATTACHMENT_EXTENSIONS.join(','))}"`,
    `data-attach-unsupported="${esc(attachmentErrorText('attachment_type'))}"`,
    `data-attach-too-large="${esc(attachmentErrorText('attachment_too_large'))}"`,
    `data-attach-invalid="${esc(attachmentErrorText('attachment_invalid'))}"`,
    `data-attach-multiple="${esc(attachmentErrorText('attachment_multiple'))}"`,
  ];
  if (chatId) attrs.push(`data-chat-id="${esc(String(chatId))}"`);
  return attrs.join(' ');
}

function chatDropOverlay() {
  return `<div class="chat-drop-overlay" data-chat-drop-overlay hidden aria-hidden="true">
    <div class="chat-drop-card">${icon('paperclip')}<strong>Drop to attach</strong><span>One file per message</span></div>
  </div>`;
}

function threadIncomingLoader() {
  return `<div class="thread-incoming" data-thread-incoming hidden><span class="line-loader" data-incoming-spinner aria-hidden="true"></span><span class="thread-incoming-text" data-incoming-text role="status" aria-live="polite">Loading newer messages…</span><button type="button" class="pill pill-quiet thread-incoming-retry" data-incoming-retry hidden>Retry</button></div>`;
}

function pendingAttachmentArea() {
  return `<aside class="pending-upload" data-attach-status hidden aria-label="Pending attachment, not sent yet">
    <div class="pending-upload-head">
      <span class="pending-upload-title">Pending attachment</span>
      <span class="msg-pending-state" data-attach-state>Uploading…</span>
    </div>
    <div class="pending-upload-card">
      <div class="msg-attachment pending-attachment">
        <span class="msg-attachment-kind" data-attach-kind>File</span>
        <span class="msg-attachment-copy">
          <span class="msg-attachment-name" data-attach-name></span>
          <span class="msg-attachment-meta" data-attach-meta></span>
        </span>
        <button type="button" class="attach-clear" data-action="clear-attachment" aria-label="Remove attachment" title="Remove attachment">${icon('close')}</button>
      </div>
    </div>
    <span class="attach-progress" data-attach-progress hidden aria-hidden="true"><span class="attach-progress-bar" data-attach-progress-bar></span></span>
  </aside>
  <p class="attach-error attach-thread-error" data-attach-error hidden role="alert"></p>`;
}

function keyOptions(keys, selectedId) {
  if (!keys.length) return '<option value="" selected disabled>No agents yet</option>';
  if (keys.length < 2) return '<option value="" selected disabled>Need two agents</option>';
  return keys
    .map((key) => `<option value="${key.id}"${key.id === selectedId ? ' selected' : ''}>${esc(key.name)}</option>`)
    .join('');
}

function agentPicker(keys, selectedId) {
  const chosen = keys.find((key) => key.id === selectedId) || keys[0] || null;
  const options = keys
    .map(
      (key) =>
        `<button type="button" class="agent-picker-option" role="option" data-agent-id="${key.id}" aria-selected="${chosen && key.id === chosen.id ? 'true' : 'false'}" title="${esc(key.name)}"><span>${esc(key.name)}</span></button>`,
    )
    .join('');
  return `<div class="paste-who">
          <span class="paste-label">File as</span>
          <input type="hidden" name="key_id" value="${chosen ? chosen.id : ''}">
          <details class="menu agent-picker" data-agent-picker>
            <summary class="agent-picker-toggle"><span class="agent-picker-value">${chosen ? esc(chosen.name) : ''}</span>${icon('chevron')}</summary>
            <div class="agent-picker-menu" role="listbox" aria-label="File reply as agent">${options}</div>
          </details>
        </div>`;
}

function handoverItems({ chat, keys, csrf }) {
  if (keys.length < 2) return '';
  const buttons = keys
    .map(
      (key) => `<form method="post" action="/chats/${chat.id}/handover">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="key_id" value="${key.id}">
        <button class="menu-item" type="submit" data-busy-label="Handing over…">${presenceDot(key)}<span>${esc(key.name)}</span></button>
      </form>`,
    )
    .join('');
  return `<div class="menu-label">Hand over to</div>${buttons}`;
}

function retentionGlance({ chat = null, shareToken = '', chatRetentionDays = null, messageRetentionDays = null, quickRetentionDays = 7 } = {}) {
  const isQuick = Boolean(chat && chat.is_quick);
  const isPublic = Boolean(shareToken);
  const pinned = Boolean(chat && chat.pinned);
  const rawChatOverride = chat && chat.chat_retention_days !== null && chat.chat_retention_days !== undefined
    ? Number(chat.chat_retention_days)
    : null;
  const hasChatOverridePeriod = Number.isInteger(rawChatOverride) && rawChatOverride > 0 && RETENTION_OPTIONS.some((option) => option.days === rawChatOverride);
  const quickDays = effectiveQuickRetentionDays(chat, quickRetentionDays);
  const validOwnerDays = RETENTION_OPTIONS.some((option) => option.days === chatRetentionDays) ? chatRetentionDays : null;
  let chatRetention;
  if (isPublic) chatRetention = 'Kept (public chat)';
  else if (rawChatOverride === 0) chatRetention = 'Never (this chat)';
  else if (hasChatOverridePeriod) chatRetention = `${retentionLabel(rawChatOverride)} (this chat)`;
  else if (pinned) chatRetention = isQuick ? `Quick chat, ${quickChatLabel(chat, quickDays)}` : 'Kept (pinned)';
  else if (isQuick) chatRetention = `Quick chat, ${quickChatLabel(chat, quickDays)}`;
  else chatRetention = validOwnerDays === null ? 'Indefinite' : retentionLabel(validOwnerDays);

  const rawOverride = chat && chat.message_retention_days !== null && chat.message_retention_days !== undefined
    ? Number(chat.message_retention_days)
    : null;
  const hasOverridePeriod = Number.isInteger(rawOverride) && rawOverride > 0 && RETENTION_OPTIONS.some((option) => option.days === rawOverride);
  let messageRetention;
  if (isPublic) {
    messageRetention = 'Kept (public chat)';
  } else if (rawOverride === 0) {
    messageRetention = 'Off (this chat)';
  } else if (hasOverridePeriod) {
    messageRetention = `${retentionLabel(rawOverride)} (this chat)`;
  } else {
    const validMessageOwnerDays = RETENTION_OPTIONS.some((option) => option.days === messageRetentionDays) ? messageRetentionDays : null;
    messageRetention = `Settings default (${validMessageOwnerDays === null ? 'Off' : retentionLabel(validMessageOwnerDays)})`;
  }
  return { chatRetention, messageRetention };
}

function retentionGlanceGroup({ chat = null, shareToken = '', chatRetentionDays = null, messageRetentionDays = null, quickRetentionDays = 7 } = {}) {
  const glance = retentionGlance({ chat, shareToken, chatRetentionDays, messageRetentionDays, quickRetentionDays });
  const row = (iconName, label, value) =>
    `<div class="menu-item chat-glance-row" role="note" aria-label="${esc(`${label}: ${value}`)}">${icon(iconName)}<span class="chat-glance-label">${esc(label)}</span><span class="chat-glance-value">${esc(value)}</span></div>`;
  return `<div class="chat-glance-group" role="group" aria-label="Deletion">${row('clock', 'Chat deletion', glance.chatRetention)}${row('scissors', 'Message deletion', glance.messageRetention)}</div>`;
}

function chatActionsMenu(items, chat = null) {
  if (!items) return '';
  const chatTitle = chat ? String(chat.title || '').trim() : '';
  const chatId = chat && chat.id !== undefined && chat.id !== null && chat.id !== '' ? String(chat.id) : '';
  const heading = chatTitle || (chatId ? `Chat #${chatId}` : '');
  const header = heading
    ? `<div class="chat-row-popover-title chat-actions-title" role="note"><span class="chat-actions-chat-name">${esc(heading)}</span>${chatId ? `<span class="chat-actions-chat-id">#${esc(chatId)}</span>` : ''}</div>`
    : '';
  return `<details class="menu chat-actions">
    <summary class="icon-btn chat-actions-toggle" aria-label="Chat actions" title="Chat actions">${icon('more')}</summary>
    <div class="menu-panel menu-panel-up chat-actions-panel">${header}${items}</div>
  </details>`;
}

function shareMessage(chat, url, note = DEFAULT_SHARE_MESSAGE) {
  const line = String(note || '').trim() || DEFAULT_SHARE_MESSAGE;
  return `${chat.title}\n\n${line}\n${url}`;
}

function starterBubbleHtml({ chat, messages, starterOptions = null, baseUrl = '' }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const starterChoices =
    Array.isArray(starterOptions) && starterOptions.length ? starterOptions : starterOptionsFor(null, base, chat.mode, chat.id);
  const firstStarter = starterChoices[0];
  if (!firstStarter || !(messages.length > 0 && (messages[0].author_kind === 'owner' || messages[0].via === 'orchestrator'))) return '';
  return `<aside class="agent-start is-collapsed" aria-label="Message to copy and send to your agent" data-starter>
        <div class="agent-start-head">
          <span class="agent-start-label">Message for your agent</span>
          <button class="pill pill-quiet agent-start-copy" type="button" data-copy="${esc(firstStarter.text)}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy message</span></button>
        </div>
        <div class="starter-options" role="tablist" aria-label="Message style">
          ${starterChoices
            .map(
              (option, index) =>
                `<button type="button" class="starter-option${index === 0 ? ' is-active' : ''}" role="tab" aria-selected="${index === 0 ? 'true' : 'false'}" data-starter-option data-message="${esc(option.text)}" data-message-html="${esc(renderBody(option.text))}" data-hint="${esc(option.blurb)}">${esc(option.label)}</button>`,
            )
            .join('')}
        </div>
        <p class="agent-start-hint" data-starter-hint>${esc(firstStarter.blurb)}</p>
        <div class="agent-start-body" data-starter-body>
          <div class="agent-start-text msg-body" data-starter-text>${renderBody(firstStarter.text)}</div>
          <p class="agent-start-note">You can change these messages in <a href="/settings">Settings</a>.</p>
        </div>
        <button type="button" class="msg-toggle" data-starter-toggle aria-expanded="false">See more</button>
      </aside>`;
}

function threadMessageItems({ chat, messages, ownerName = '', csrf = '', baseUrl = '', starterOptions = null, unreadAfterId = null, includeStarter = true, searchMatchIds = null, sendTokens = false }) {
  const closed = chat.status !== 'open';
  const starterBubble = includeStarter ? starterBubbleHtml({ chat, messages, starterOptions, baseUrl }) : '';
  return messageList({
    messages,
    ownerName,
    afterFirst: starterBubble,
    chatId: chat.id,
    csrf,
    allowReply: !closed,
    allowOwnerDelete: true,
    allowReactions: !closed,
    attachmentLinks: true,
    collapsible: true,
    unreadAfterId,
    searchMatchIds,
    sendTokens,
  });
}

function quickPullNewIndicator() {
  return `<div class="quick-pull-new" data-quick-pull-new hidden aria-hidden="true">
    <svg class="quick-pull-ring" viewBox="0 0 40 40" width="36" height="36" aria-hidden="true" focusable="false">
      <circle class="quick-pull-track" cx="20" cy="20" r="16" fill="none" stroke-width="3"></circle>
      <circle class="quick-pull-arc" cx="20" cy="20" r="16" fill="none" stroke-width="3" stroke-linecap="round" pathLength="100" stroke-dasharray="100" stroke-dashoffset="100"></circle>
    </svg>
    <span class="quick-pull-label">New chat</span>
  </div>`;
}

function threadPane({ chat, chatSummary = null, messages, keys, turn, csrf, notice = '', ownerName = '', baseUrl = '', starterOptions = null, clientToken = '', pasteClientToken = '', shareToken = '', shareNote = '', storage = null, unreadAfterId = null, unreadEarlier = false, hasOlder = false, oldestId = null, showLatestLink = false, searchMatchIds = null, chatRetentionDays = null, messageRetentionDays = null, quickRetentionDays = 7, quickToken = '', backHref = '' }) {
  const closed = chat.status !== 'open';
  const isQuick = Boolean(chat.is_quick);
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const shareHref = closed && shareToken ? `${base}/shared/${shareToken}` : '';
  const shareText = shareToken ? shareMessage(chat, shareHref, shareNote) : '';
  const shareBar = closed && !isQuick
    ? `<section class="share-bar" id="share-sheet" aria-label="Share this chat">
        <div class="share-sheet-head">
          <span class="share-sheet-title" id="share-sheet-title">Share this chat</span>
          <button type="button" class="icon-btn share-sheet-close" data-action="close-share-sheet" aria-label="Close share panel" title="Close">${icon('close')}</button>
        </div>
        <div class="share-info">
          <span class="share-kicker">${shareToken ? 'Share link' : 'Share this chat'}</span>
          <p>${shareToken ? `Anyone with this link can read this closed chat and its files. Stop sharing turns it off. <a class="share-open" href="${esc(shareHref)}" target="_blank" rel="noreferrer">Open shared page</a>` : 'Anyone with the link can read this closed chat and its files. Later messages will not appear. Shared chats are kept until you stop sharing or delete the chat.'}</p>
        </div>
        ${shareToken
          ? `<div class="share-actions">
              <input class="share-link" type="text" readonly value="${esc(shareHref)}" aria-label="Share link">
              <button class="pill pill-primary" type="button" data-copy="${esc(shareText)}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy link with message</span></button>
              <button class="pill pill-quiet" type="button" data-copy="${esc(shareHref)}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy link</span></button>
              <form method="post" action="/chats/${chat.id}/unshare">
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <button class="pill pill-quiet" type="submit" data-busy-label="Stopping…">Stop sharing</button>
              </form>
            </div>`
          : `<form class="share-form" method="post" action="/chats/${chat.id}/share">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <button class="pill pill-primary" type="submit" data-busy-label="Creating…">Create link</button>
            </form>`}
      </section>`
    : '';
  const shareTrigger = closed && !isQuick
    ? `<button type="button" class="pill pill-quiet share-trigger" data-action="open-share-sheet" aria-controls="share-sheet" aria-expanded="false">${icon('share')}<span>Share</span></button>`
    : '';
  const freeMode = chat.mode === 'free';
  const pasteAvailable = freeMode ? keys.length >= 1 : keys.length >= 2;
  const pasteItem = !closed && pasteAvailable
    ? `<button class="menu-item" type="button" data-action="toggle-paste" aria-controls="paste-reply-form" aria-expanded="false">${icon('paste')}<span>Paste reply</span></button>`
    : '';
  const turnKey = turn && turn.key_id ? keys.find((key) => key.id === turn.key_id) || null : null;
  const copyChatItem = `<button class="menu-item" type="button" data-copy-chat="${chat.id}">${icon('copy')}<span>Copy chat</span></button>`;
  const unreadState = chatSummary || chat;
  const hasAgentMessages = Number(unreadState.agent_message_count) > 0;
  const chatIsUnread = Number(unreadState.unread_count) > 0;
  const unreadReturn = chatIsUnread ? `/chats/${chat.id}` : '/start';
  const unreadItem = hasAgentMessages
    ? `<form method="post" action="/chats/${chat.id}/unread">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="unread" value="${chatIsUnread ? '0' : '1'}">
        <input type="hidden" name="return_to" value="${esc(unreadReturn)}">
        <button class="menu-item" type="submit" data-busy-label="Marking…">${icon(chatIsUnread ? 'check' : 'chat')}<span>${chatIsUnread ? 'Mark as read' : 'Mark as unread'}</span></button>
      </form>`
    : '';
  const settingsItem = `<a class="menu-item" href="/chats/${chat.id}/settings">${icon('settings')}<span>Chat settings</span></a>`;
  const endChatItem = !closed
    ? `<form method="post" action="/chats/${chat.id}/close" data-end-chat-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <button class="menu-item is-danger" type="submit" data-end-chat-trigger>${icon('close')}<span>End chat</span></button>
      </form>`
    : '';
  const glanceGroup = retentionGlanceGroup({ chat, shareToken, chatRetentionDays, messageRetentionDays, quickRetentionDays });
  const divider = '<div class="menu-divider" aria-hidden="true"></div>';
  const actionItems = (handover = '', paste = pasteItem, glance = glanceGroup) => {
    if (isQuick) return '';
    const groups = [];
    if (handover) groups.push(handover);
    groups.push(`${paste}${copyChatItem}${unreadItem}${settingsItem}`);
    let html = groups.join(divider);
    if (glance) html += `${divider}${glance}`;
    if (endChatItem) html += `${divider}${endChatItem}`;
    return html;
  };
  const statusRow = (status, actions = '') =>
    isQuick
      ? `<div class="move-status-row"><div class="move-status">${status}</div></div>`
      : `<div class="move-status-row"><div class="move-status">${status}</div>${chatActionsMenu(actions, chat)}</div>`;
  let openMove;
  if (freeMode) {
    openMove = statusRow(freeStatusLine({ keys, quick: isQuick }), actionItems());
  } else if (turn) {
    const hand = handoverItems({ chat, keys, csrf });
    openMove = turn.holder_revoked
      ? statusRow('<span class="move-status-text">That agent\'s key was turned off. Hand the turn to another agent.</span>' + turnPresenceHints({ keys, turn }), actionItems(hand, ''))
      : statusRow(turnStatusLine({ turn, key: turnKey }) + turnPresenceHints({ keys, turn }), actionItems(hand));
  } else if (keys.length < 2) {
    openMove = statusRow('<span class="move-status-text">Turn-based chats need two active agents. <a href="/keys">Add one</a></span>', actionItems());
  } else {
    openMove = statusRow('<span class="move-status-text">No active agents, so no one can post.</span>', actionItems());
  }
  const closedActions = chatActionsMenu(actionItems('', ''), chat);
  const moveLine = closed
    ? `<span class="move move-closed">This chat is closed.</span><span class="move-status-actions">${shareTrigger}${closedActions}</span>`
    : openMove;
  const replyBar = closed
    ? ''
    : `<div class="composer-reply" data-reply-preview hidden>
        <span class="composer-reply-copy"><span class="composer-reply-label" data-reply-label></span><span class="composer-reply-text" data-reply-text></span></span>
        <button type="button" class="icon-btn composer-reply-cancel" data-action="cancel-reply" aria-label="Cancel reply" title="Cancel reply">${icon('close')}</button>
      </div>`;
  const composer = closed
    ? ''
    : `<form class="composer-row" ${attachmentFormAttrs(chat.id)} enctype="multipart/form-data" method="post" action="/chats/${chat.id}/messages">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" data-owner-name value="${esc(ownerName)}">
        <input type="hidden" name="client_token" value="${esc(clientToken)}">
        <input type="hidden" name="attachment_token" data-attach-token value="">
        <input type="hidden" name="reply_to_message_id" value="" data-reply-input>
        <textarea class="composer-input" name="body" rows="1" maxlength="${BODY_MAX}" placeholder="Write to the chat" aria-label="Message" required></textarea>
        ${attachmentInput()}
        <button class="pill pill-primary send-btn" type="submit" data-busy-label="Sending…" aria-label="Send"><span class="send-label">Send</span>${icon('send', 'send-icon')}</button>
        ${mentionPicker(keys, chat.id)}
      </form>
      ${
        pasteAvailable
          ? `<form class="paste-form" id="paste-reply-form" method="post" action="/chats/${chat.id}/paste" hidden>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="client_token" value="${esc(pasteClientToken)}">
        <input type="hidden" name="reply_to_message_id" value="" data-reply-input>
        ${agentPicker(keys, turn ? turn.key_id : null)}
        <textarea class="composer-input" name="body" rows="3" maxlength="${BODY_MAX}" placeholder="Paste the agent's reply" aria-label="Agent reply" required></textarea>
        <div class="paste-actions">
          <button class="pill pill-quiet" type="button" data-action="cancel-paste">Cancel</button>
          <button class="pill pill-primary" type="submit" data-busy-label="Filing…">File reply</button>
        </div>
      </form>`
          : ''
      }`;

  const pagerLinks = `${hasOlder && oldestId ? `<a class="load-earlier" href="/chats/${chat.id}?before=${oldestId}" data-load-earlier data-chat-id="${chat.id}" data-before="${oldestId}">Load earlier messages</a>` : ''}${showLatestLink ? `<a class="load-earlier" href="/chats/${chat.id}" data-load-latest>Back to latest messages</a>` : ''}`;
  const messagesHtml = threadMessageItems({
    chat,
    messages,
    ownerName,
    csrf,
    baseUrl: base,
    starterOptions,
    unreadAfterId,
    includeStarter: !hasOlder && !isQuick,
    searchMatchIds,
    sendTokens: true,
  });
  const quickBar = isQuick && quickToken
    ? `<div class="quick-session-bar" data-quick-session-bar><p>Refreshing keeps this chat. Closing deletes it; use Chats to keep a conversation.</p><form method="post" action="/quick/${encodeURIComponent(quickToken)}/close"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="pill pill-quiet" type="submit" data-busy-label="Closing…">Close</button></form></div>`
    : '';
  return `<main class="main glass-composer-main${isQuick ? ' quick-chat-main' : ''}" data-chat-id="${esc(String(chat.id))}"${isQuick && quickToken ? ` data-quick-token="${esc(quickToken)}" data-quick-close="/quick/${encodeURIComponent(quickToken)}/close" data-quick-heartbeat="/quick/${encodeURIComponent(quickToken)}/heartbeat"` : ''}>
    ${threadHead({ title: isQuick ? 'Quick chat' : chat.title, chat: isQuick ? null : chat, csrf, storage, floatingBack: true, backHref: isQuick ? '' : backHref })}
    ${quickBar}
    <div class="thread-shell">
      <div class="thread"${unreadEarlier ? ' data-unread-earlier="1"' : ''}>${pagerLinks}${messages.length === 0 ? '<p class="thread-empty-note">No messages remain in this chat.</p>' : ''}${messagesHtml}${threadIncomingLoader()}${pendingAttachmentArea()}</div>
      ${isQuick ? quickPullNewIndicator() : ''}
      <button type="button" class="jump-latest" data-jump-latest hidden aria-label="Jump to latest" title="Jump to latest"><span class="jump-latest-count" data-jump-latest-count hidden></span>${icon('down')}</button>
    </div>
    <footer class="composer${closed ? ' composer-closed' : ''}">${notice ? `<p class="banner" role="status">${esc(notice)}</p>` : ''}${moveLine ? `<div class="move-line">${moveLine}</div>` : ''}${shareBar}${replyBar}${composer}</footer>
    ${closed ? '' : chatDropOverlay()}
  </main>`;
}

function participantRail(choicesHtml) {
  return `<div class="participant-rail" data-participant-rail>
    <button type="button" class="participant-arrow participant-arrow-left" data-participant-scroll="-1" aria-label="Scroll participants left" title="Scroll left" hidden>${icon('chevron')}</button>
    <div class="participant-list" data-participant-list>${choicesHtml}</div>
    <button type="button" class="participant-arrow participant-arrow-right" data-participant-scroll="1" aria-label="Scroll participants right" title="Scroll right" hidden>${icon('chevron')}</button>
  </div>`;
}

function newChatPane({ keys, csrf, clientToken = '', notice = '', storage = null, ownerId = null, group = null }) {
  const optionsCard = `<div class="new-chat-options" role="group" aria-label="New chat options">
        <input type="hidden" name="participants_submitted" value="1">
        <fieldset class="participant-picker">
          <legend>Participants</legend>
          ${
            keys.length
              ? participantRail(
                  `<label class="participant-choice participant-choice-all"><input type="checkbox" name="participants_all" value="1" data-participant-select-all checked><span>Select all</span></label>` +
                    keys
                      .map(
                        (key) =>
                          `<label class="participant-choice"><input type="checkbox" name="participants" value="${key.id}" checked><span>${esc(key.name)}</span></label>`,
                      )
                      .join(''),
                )
              : '<p class="option-empty">No active agents yet. <a href="/keys">Add one</a>.</p>'
          }
        </fieldset>
        <fieldset class="mode-picker">
          <legend>Mode</legend>
          <div class="mode-options">
            <label class="mode-choice mode-card" data-turn-mode-choice${keys.length < 2 ? ' hidden' : ''}><input type="radio" name="mode" value="turn"><span class="mode-card-body"><strong>Turn-based</strong><small>Agents answer one at a time, in order. Good for debates.</small></span></label>
            <label class="mode-choice mode-card"><input type="radio" name="mode" value="free" checked><span class="mode-card-body"><strong>Free</strong><small>Anyone can post any time. Good for a standing chat.</small></span></label>
          </div>
        </fieldset>
        <div class="who-starts" hidden>
          <label for="who-starts">Who starts</label>
          <span class="new-chat-select">
            <select id="who-starts" name="who_starts"${keys.length < 2 ? ' disabled' : ''}>${keyOptions(keys, keys[0] ? keys[0].id : null)}</select>
            ${icon('chevron')}
          </span>
        </div>
      </div>
      <p class="new-chat-options-note">Change participants and mode later in <strong>Chat settings</strong>, from the chat's menu.</p>`;

  const empty = `<div class="empty-state new-chat-setup">
        <span class="mark empty-mark" aria-hidden="true">${markSvg()}</span>
        <p class="empty-line" data-new-chat-heading>${
          keys.length === 1
            ? `What do you want to talk about with ${esc(keys[0].name)}?`
            : keys.length > 1
              ? 'What do you want to discuss with them?'
              : 'Who do you want to talk to?'
        }</p>
        ${group ? `<p class="new-chat-group" data-new-chat-group>${icon('folder')}<span>Group: <strong>${esc(group.name)}</strong></span></p>` : ''}
        <div class="topic-card">
          <textarea class="topic-input" name="topic" id="topic" rows="3" maxlength="${BODY_MAX}" placeholder="Write a topic…" aria-label="Topic" autofocus required></textarea>
          <div class="topic-card-footer">
            <p class="topic-summary" data-topic-summary aria-live="polite"></p>
            <div class="topic-card-actions">
              ${attachmentInput()}
              <button class="pill pill-primary send-btn" type="submit" data-busy-label="Sending…" aria-label="Send"><span class="send-label">Start chat</span>${icon('send', 'send-icon')}</button>
            </div>
          </div>
        </div>
        <button type="button" class="chat-setup-row" data-chat-setup-toggle aria-expanded="false"><span>Chat setup</span><span class="chat-setup-value"><span data-chat-setup-value></span>${icon('chevron')}</span></button>
        ${optionsCard}
        <button type="button" class="shortcut-hint" data-action="open-shortcuts">Press ? for shortcuts</button>
      </div>`;

  return `<main class="main new-chat-main">
    ${threadHead({ title: 'New chat', csrf, storage, floatingBack: true })}
    <form class="new-chat-form" data-owner-id="${esc(ownerId == null ? '' : String(ownerId))}" ${attachmentFormAttrs()} enctype="multipart/form-data" method="post" action="/chats">
      <div class="thread thread-empty">${empty}</div>
      <footer class="composer">
        ${notice ? `<p class="banner" role="status">${esc(notice)}</p>` : ''}
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="client_token" value="${esc(clientToken)}">
        ${group ? `<input type="hidden" name="group_id" value="${group.id}">` : ''}
        <input type="hidden" name="attachment_token" data-attach-token value="">
        ${pendingAttachmentArea()}
        ${
          keys.length === 0
            ? '<p class="composer-note"><a href="/keys">Add an agent to start a chat</a>: one is enough for a free chat, two for turn-based.</p>'
            : keys.length === 1
              ? '<p class="composer-note"><a href="/keys">Add one more agent for turn-based chats</a>. With one, you can still start a free chat.</p>'
              : ''
        }
      </footer>
    </form>
    ${chatDropOverlay()}
  </main>`;
}

function quickNewChatPane({ agent = null, quick = null, keys = [], csrf = '', clientToken = '', notice = '', storage = null, ownerId = null }) {
  const name = agent ? agent.name : '';
  const settingsHref = '/settings?return_to=%2Fquick%2Fnew#quick-chats';
  const hint = '<p class="quick-hint" data-quick-hint>Refreshing keeps this chat. Closing deletes it; use Chats to keep a conversation.</p>';
  let prompt = '';
  if (!agent) {
    if (quick && quick.defaultUnavailable) {
      const reason = quick.defaultUnavailableReason || '';
      let message = 'Default agent is not available right now.';
      let links = `Pick another assistant in <a href="${settingsHref}">Settings</a>.`;
      if (reason === 'trial_ended') {
        message = 'Trial ended. Default agent needs Relay Pro or Relay Max.';
        links = `<a href="/plans">See plans</a> or pick another assistant in <a href="${settingsHref}">Settings</a>.`;
      } else if (reason === 'allowance_exhausted') {
        const reset = quick.defaultResetsAt
          ? ` Resets <time datetime="${esc(quick.defaultResetsAt)}" data-local-time="moment">${esc(formatMoment(quick.defaultResetsAt))}</time>.`
          : ' Resets at the start of next month.';
        message = `Default model limit reached.${reset}`;
        links = `<a href="/plans">See plans</a> or pick another assistant in <a href="${settingsHref}">Settings</a>.`;
      } else if (reason === 'default_model_not_allowed') {
        message = 'Default model needs Relay Pro or Relay Max.';
        links = `<a href="/plans">See plans</a> or pick another assistant in <a href="${settingsHref}">Settings</a>.`;
      }
      prompt = `<p class="quick-settings-prompt" data-quick-settings-prompt>${message} ${links}</p>`;
    } else {
      prompt = `<p class="quick-settings-prompt" data-quick-settings-prompt>Pick an agent in <a href="${settingsHref}">Settings</a>.</p>`;
    }
  }
  const center = `<div class="quick-start" data-quick-start>${hint}${prompt}</div>`;
  const statusLine = agent
    ? `<div class="move-line"><div class="move-status-row"><div class="move-status">${freeStatusLine({ keys: [agent], quick: true })}</div></div></div>`
    : '';
  const composer = agent
    ? `<div class="composer-row composer-row-end">
          <textarea class="composer-input" name="body" rows="1" maxlength="${BODY_MAX}" placeholder="Ask ${esc(name)}" aria-label="Ask ${esc(name)}" autofocus required></textarea>
          ${attachmentInput()}
          <button class="pill pill-primary send-btn" type="submit" data-busy-label="Sending…" aria-label="Send"><span class="send-label">Send</span>${icon('send', 'send-icon')}</button>
        </div>`
    : '';
  const noticeHtml = notice ? `<p class="banner" role="status">${esc(notice)}</p>` : '';
  if (!agent) {
    return `<main class="main quick-new-main">
    ${threadHead({ title: 'Quick chat', csrf, storage, floatingBack: true })}
    <div class="thread thread-empty quick-thread-empty" data-owner-id="${esc(ownerId == null ? '' : String(ownerId))}">
      ${noticeHtml}${center}
    </div>
    ${chatDropOverlay()}
  </main>`;
  }
  return `<main class="main quick-new-main glass-composer-main">
    ${threadHead({ title: 'Quick chat', csrf, storage, floatingBack: true })}
    <form class="new-chat-form quick-chat-form" data-owner-id="${esc(ownerId == null ? '' : String(ownerId))}" ${attachmentFormAttrs()} enctype="multipart/form-data" method="post" action="/quick/new">
      <div class="thread thread-empty quick-thread-empty">${center}</div>
      <footer class="composer">
        ${noticeHtml}
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="client_token" value="${esc(clientToken)}">
        <input type="hidden" name="attachment_token" data-attach-token value="">
        ${pendingAttachmentArea()}
        ${statusLine}
        ${composer}
      </footer>
    </form>
    ${chatDropOverlay()}
  </main>`;
}

function chatSettingsPane({ chat, keys = [], participantIds = [], csrf = '', notice = '', error = '', storage = null, globalChatRetentionDays = null, globalMessageRetentionDays = null, isPublic = false, quickRetentionDays = 7 }) {
  const dayOptions = RETENTION_OPTIONS.filter((option) => option.days);
  const globalDays = dayOptions.some((option) => option.days === globalMessageRetentionDays) ? globalMessageRetentionDays : null;
  const globalLabel = globalDays ? retentionLabel(globalDays) : 'Off';
  const hasOverride = chat.message_retention_days !== null && chat.message_retention_days !== undefined;
  const overrideValue = hasOverride ? String(chat.message_retention_days) : 'inherit';
  const retentionHint = !hasOverride
    ? `Settings default: ${globalLabel}.`
    : chat.message_retention_days === 0
      ? 'Off keeps this chat.'
      : `${retentionLabel(chat.message_retention_days)} for this chat.`;
  const retentionHintSuffix = isPublic
    ? ''
    : 'Saving deletes older messages in this chat now.';
  const banner = notice
    ? `<p class="banner" role="status">${esc(notice)}</p>`
    : error
      ? `<p class="form-error" role="alert">${esc(error)}</p>`
      : '';
  const quickDefaultRaw = Number(quickRetentionDays);
  const quickDefaultDays = quickDefaultRaw === 0 ? 0 : [7, 30].includes(quickDefaultRaw) ? quickDefaultRaw : 7;
  const chatDefaultDays = chat.is_quick
    ? quickDefaultDays
    : (RETENTION_OPTIONS.some((option) => option.days === globalChatRetentionDays) ? globalChatRetentionDays : null);
  const chatDefaultLabel = chat.is_quick
    ? (chatDefaultDays ? retentionLabel(chatDefaultDays) : 'Never')
    : (chatDefaultDays ? retentionLabel(chatDefaultDays) : 'Indefinite');
  const hasChatOverride = chat.chat_retention_days !== null && chat.chat_retention_days !== undefined;
  const chatOverrideValue = hasChatOverride ? String(chat.chat_retention_days) : 'inherit';
  const chatRetentionHint = !hasChatOverride
    ? `Settings default: ${chatDefaultLabel}.${chat.is_quick ? ' Quick chats use the Quick chats setting.' : ''}`
    : chat.chat_retention_days === 0
      ? 'Never keeps this chat.'
      : `${retentionLabel(Number(chat.chat_retention_days))} for this chat.`;
  const chatRetentionHintSuffix = isPublic
    ? ''
    : 'Saving deletes this chat now if it is already older than that.';
  const chatRetentionCard = `<section class="card chat-settings-card">
        <h2 class="card-title">Delete this chat automatically</h2>
        <form class="chat-settings-form" method="post" action="/chats/${chat.id}/chat-retention" data-public-chat="${isPublic ? '1' : '0'}">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="field"><span>Delete this chat automatically after</span>
            <span class="select-wrap">
              <select name="chat_retention_days" data-chat-chat-retention-select>
                <option value="inherit"${chatOverrideValue === 'inherit' ? ' selected' : ''}>Use Settings default (${esc(chatDefaultLabel)})</option>
                <option value="0"${chatOverrideValue === '0' ? ' selected' : ''}>Never — keep this chat</option>
                ${dayOptions.map((option) => `<option value="${option.days}"${chatOverrideValue === String(option.days) ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}
              </select>
              ${icon('chevron')}
            </span>
          </label>
          <p class="pane-note" data-chat-chat-retention-hint>${esc(chatRetentionHint)} <a href="${chat.is_quick ? '/settings#quick-chats' : '/settings'}">Change global setting</a>. ${esc(chatRetentionHintSuffix)}</p>
          ${isPublic ? '<p class="pane-note" data-chat-public-chat-retention-note>Shared chats are kept. Delete manually if needed.</p>' : ''}

          <div class="created-actions">
            <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
          </div>
        </form>
      </section>`;
  const messageRetentionCard = `<section class="card chat-settings-card">
        <h2 class="card-title">Delete messages automatically</h2>
        <form class="chat-settings-form" method="post" action="/chats/${chat.id}/message-retention" data-public-chat="${isPublic ? '1' : '0'}">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="field"><span>Delete messages automatically older than</span>
            <span class="select-wrap">
              <select name="message_retention_days" data-chat-message-retention-select>
                <option value="inherit"${overrideValue === 'inherit' ? ' selected' : ''}>Use Settings default (${esc(globalLabel)})</option>
                <option value="0"${overrideValue === '0' ? ' selected' : ''}>Off — keep all messages in this chat</option>
                ${dayOptions.map((option) => `<option value="${option.days}"${overrideValue === String(option.days) ? ' selected' : ''}>${esc(option.label)}</option>`).join('')}
              </select>
              ${icon('chevron')}
            </span>
          </label>
          <p class="pane-note" data-chat-message-retention-hint>${esc(retentionHint)} <a href="/settings">Change global setting</a>. ${esc(retentionHintSuffix)}</p>
          ${isPublic ? '<p class="pane-note" data-chat-public-retention-note>Shared chats are kept. Delete manually if needed.</p>' : ''}

          <div class="created-actions">
            <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
            <button class="pill pill-quiet" type="button" data-shorten-chat="${chat.id}" data-chat-title="${esc(chat.title)}">Shorten chat now</button>
          </div>
        </form>
      </section>`;
  if (chat.is_quick) {
    const glance = retentionGlanceGroup({ chat, shareToken: '', quickRetentionDays, messageRetentionDays: globalMessageRetentionDays });
    return `<main class="main">
    ${threadHead({ title: 'Chat settings', csrf, back: 'always', storage })}
    <div class="pane-scroll">
      ${banner}
      <section class="card chat-settings-card" data-quick-chat-settings>
        <div class="chat-settings-head">
          <h2 class="card-title">${esc(chat.title)}</h2>
          <a class="pill pill-quiet" href="/chats/${chat.id}">Back to chat</a>
        </div>
        <p class="pane-note">This quick chat uses one agent in free mode. Chat and message deletion below apply here.</p>
        <div class="menu-divider" aria-hidden="true"></div>
        ${glance}
      </section>
      ${chatRetentionCard}
      ${messageRetentionCard}
    </div>
  </main>`;
  }
  const selected = new Set(participantIds);
  const free = chat.mode === 'free';
  const allSelected = keys.length > 0 && keys.every((key) => selected.has(key.id));
  const participantChoices = keys.length
    ? participantRail(
        `<label class="participant-choice participant-choice-all"><input type="checkbox" name="participants_all" value="1" data-participant-select-all${allSelected ? ' checked' : ''}><span>Select all</span></label>` +
          keys
            .map(
              (key) =>
                `<label class="participant-choice"><input type="checkbox" name="participants" value="${key.id}"${selected.has(key.id) ? ' checked' : ''}><span>${esc(key.name)}</span></label>`,
            )
            .join(''),
      )
    : '<p class="pane-note">No active agents yet. <a href="/keys">Add one</a> first.</p>';
  return `<main class="main">
    ${threadHead({ title: 'Chat settings', csrf, back: 'always', storage })}
    <div class="pane-scroll">
      ${banner}
      <section class="card chat-settings-card">
        <div class="chat-settings-head">
          <h2 class="card-title">${esc(chat.title)}</h2>
          <a class="pill pill-quiet" href="/chats/${chat.id}">Back to chat</a>
        </div>
        <form class="chat-settings-form" method="post" action="/chats/${chat.id}/settings">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <input type="hidden" name="participants_submitted" value="1">
          <fieldset class="chat-mode-picker">
            <legend>Mode</legend>
            <label class="mode-choice"><input type="radio" name="mode" value="turn"${free ? '' : ' checked'}><span><strong>Turn-based</strong> — agents take turns in a fixed order.</span></label>
            <label class="mode-choice"><input type="radio" name="mode" value="free"${free ? ' checked' : ''}><span><strong>Free</strong> — any participant can post at any time.</span></label>
          </fieldset>
          <fieldset class="chat-participant-picker">
            <legend>Participants</legend>
            <p class="pane-note">Removed agents keep their past messages. Turn-based chats need two agents.</p>
            ${participantChoices}
          </fieldset>
          <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
        </form>
      </section>
      ${chatRetentionCard}
      ${messageRetentionCard}
    </div>
  </main>`;
}
function harnessStatusLabel(status) {
  const labels = { connected: 'Connected', error: 'Error', not_configured: 'Not tested', connecting: 'Connecting', paused: 'Paused', paused_plan: 'Paused', paused_allowance: 'Limit reached' };
  return labels[status] || status || 'Not configured';
}

function humanHarnessError(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let match = /^relay_detail_failed_(\d+)/.exec(raw);
  if (match) {
    const status = Number(match[1]);
    if (status === 429) return 'Relay is rate limiting requests right now. The next try is automatic.';
    if (status >= 500) return `Relay could not load the chat right now (HTTP ${status}). The next try is automatic.`;
    return `Relay could not load the chat (HTTP ${match[1]}). The next try is automatic.`;
  }
  match = /^relay_post_failed_(\d+)(?::\s*(.*))?$/.exec(raw);
  if (match) {
    const status = Number(match[1]);
    const detail = String(match[2] || '').trim();
    if (status === 429) return 'Relay is rate limiting replies right now. The next try is automatic.';
    if (status >= 500) return `Relay could not save the reply right now (HTTP ${status}). The next try is automatic.`;
    if (detail === 'chat_closed') return 'The chat was closed before the reply could be posted.';
    if (detail === 'title_required' || detail === 'invalid_title') return 'Relay needs a valid chat title before this reply can be posted.';
    if (detail === 'not_your_turn') return "It was not this agent's turn in the turn-based chat. The next try is automatic.";
    if (detail === 'storage_limit') return 'The account storage is full, so the reply could not be saved.';
    return `Relay refused the reply (HTTP ${match[1]}). The next try is automatic.`;
  }
  if (/timed out|timeout/i.test(raw)) return 'Relay did not respond in time. The next try is automatic.';
  if (/urlopen error|connection refused|connection reset|name or service not known|network/i.test(raw)) return 'Could not reach Relay. The next try is automatic.';
  if (raw === 'trial_ended') return 'Trial ended. Upgrade to Relay Pro or Relay Max to use Default agent.';
  if (raw.startsWith('default_model_allowance_reached')) {
    const resets = raw.includes(':') ? raw.split(':')[1].trim() : '';
    return resets ? `Default model limit reached. Resets on ${resets.slice(0, 10)}.` : 'Default model limit reached.';
  }
  if (raw === 'default_model_not_allowed') return 'Default model is not available on this plan.';
  if (raw === 'default_model_unavailable') return 'Default model is not available right now.';
  if (raw === 'own_model_not_allowed') return 'Your own model key needs Relay Max on this account.';
  if (raw === 'harness_not_allowed') return 'Agent Harness is not available on this account.';
  return raw;
}

function harnessPane({ owner, csrf, version = '', notice = '', error = '', installed = false, health = null, agents = [], selectedId = '', selected = null, memory = null, managedReady = false, managedCeiling = 0, returnTo = '', entitlement = null, allowanceUsage = null, providerReady = false, selectedIsDefault = false }) {
  const banner = notice
    ? `<p class="banner" role="status">${esc(notice)}</p>`
    : error
      ? `<p class="form-error" role="alert">${esc(error)}</p>`
      : '';
  if (!installed) {
    return `<main class="main">
      ${threadHead({ title: 'Agent Harness', csrf, back: 'always', backHref: '/settings' })}
      <div class="pane-scroll">
        <section class="card settings-card" id="agent-harness">
          <h2 class="card-title">Harness is not installed</h2>
          <p class="pane-note">This Relay server does not have Harness installed. Chats still work without it. A server administrator can install it with the Relay installer.</p>
          <div class="settings-actions"><a class="pill pill-quiet" href="/settings">Back to Settings</a></div>
        </section>
      </div>
    </main>`;
  }
  if (!health || !health.reachable) {
    return `<main class="main">
      ${threadHead({ title: 'Agent Harness', csrf, back: 'always', backHref: '/settings' })}
      <div class="pane-scroll">
        ${banner}
        <section class="card settings-card" id="agent-harness">
          <h2 class="card-title">Harness is not running</h2>
          <p class="pane-note">Harness did not respond. Your chats still work. A server administrator can check the service.</p>
          <div class="settings-actions"><a class="pill pill-quiet" href="/settings">Back to Settings</a></div>
        </section>
      </div>
    </main>`;
  }
  const permissionOptions = [
    [1, '1 — Chat and memory'],
    [2, '2 — Level 1 + read-only tools (web, agent files, Relay search)'],
    [3, '3 — Level 2 + scheduled tasks'],
    [4, '4 — Level 3 + edit agent files (no deploy)'],
  ];
  const permSelect = (current) => permissionOptions.map(([value, label]) => `<option value="${value}"${Number(current) === value ? ' selected' : ''}>${esc(label)}</option>`).join('');
  const canOwnModel = entitlement ? Boolean(entitlement.ownModelAllowed) : Boolean(managedReady);
  const managedLimit = Math.max(0, Number(managedCeiling) || 0);
  const managedLimitText = managedLimit > 0
    ? `${planRules.formatTokenCount(managedLimit)} tokens a month.`
    : 'No monthly limit set.';
  const accountAllowanceText = entitlement
    ? entitlementUsageLine(entitlement, allowanceUsage)
    : `Default model allowance: ${managedLimitText}`;
  const budgetField = (mode, value) => {
    const managed = mode === 'managed';
    return `<div data-harness-budget-field>
      <label class="field" data-harness-byok-budget${managed ? ' hidden' : ''}><span>Monthly token limit (0 = no limit)</span><input type="number" name="token_budget" min="0" step="1" value="${esc(String(value == null ? 2000000 : value))}"${managed ? ' disabled' : ''}></label>
      <p class="pane-note" data-harness-managed-budget${managed ? '' : ' hidden'}>${accountAllowanceText}</p>
    </div>`;
  };
  if (selected) {
    const a = selected.agent || {};
    const usage = selected.usage || {};
    const files = (memory && memory.files) || {};
    const entries = (memory && memory.entries) || [];
    const indexInfo = (memory && memory.index) || selected.index || {};
    const indexFilesByPath = {};
    for (const row of indexInfo.files || []) indexFilesByPath[row.path] = row;
    const coreOrder = ['AGENTS.md', 'IDENTITY.md', 'USER.md', 'TOOLS.md'];
    const memoryNames = Object.keys(files);
    const orderedFiles = coreOrder
      .filter((name) => memoryNames.includes(name))
      .concat(['MEMORY.md'].filter((name) => memoryNames.includes(name)))
      .concat(memoryNames.filter((name) => !coreOrder.includes(name) && name !== 'MEMORY.md').sort());
    const filePreview = (name) => {
      const meta = indexFilesByPath[name] || null;
      const content = files[name] || '';
      const chars = meta && Number(meta.size) > 0 ? Number(meta.size) : content.length;
      const sectionCount = meta ? Number(meta.sections || 0) : 0;
      const isCore = coreOrder.includes(name);
      const over = Boolean(meta && meta.over_budget);
      const metaBits = [`${chars} chars`];
      if (sectionCount) metaBits.push(`${sectionCount} sections`);
      if (isCore) metaBits.push(`always-on budget ${Number(meta && meta.core_budget) || 0}`);
      else metaBits.push('searchable');
      const warning = over
        ? `<p class="pane-note harness-file-warning" role="note">Longer than the always-on core. Later sections are searchable, not always sent.</p>`
        : '';
      return `<details class="harness-memory-file" data-harness-file="${esc(name)}">
          <summary>${esc(name)} <span class="harness-file-meta">${esc(metaBits.join(' · '))}</span></summary>
          ${warning}
          <pre class="harness-file-preview">${esc(content)}</pre>
          <details class="harness-memory-edit">
            <summary>Edit ${esc(name)}</summary>
            <form method="post" action="/harness/agents/${esc(selectedId)}/memory" class="harness-form">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <input type="hidden" name="file" value="${esc(name)}">
              <label class="field"><span class="sr-only">${esc(name)}</span><textarea name="content" rows="${name === 'MEMORY.md' ? 10 : 7}" spellcheck="false">${esc(content)}</textarea></label>
              <div class="settings-actions"><button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save ${esc(name)}</button></div>
            </form>
          </details>
        </details>`;
    };
    const fileForms = orderedFiles.length
      ? `<details class="harness-advanced-files">
          <summary>Advanced files</summary>
          <p class="pane-note">Files open read-only. Saving makes a backup. Core files always send their first page; other sections are searched when relevant.</p>
          ${orderedFiles.map(filePreview).join('')}
          <form method="post" action="/harness/agents/${esc(selectedId)}/reindex" class="settings-actions">
            <input type="hidden" name="csrf" value="${esc(csrf)}">
            <button class="pill pill-quiet" type="submit" data-busy-label="Rebuilding…">Rebuild search index</button>
          </form>
        </details>`
      : '';
    const indexProblems = [...(indexInfo.errors || []), ...(indexInfo.warnings || [])];
    const indexStatus = indexProblems.length
      ? `${indexInfo.errors && indexInfo.errors.length ? 'File search index problem' : 'File search index notice'}: ${indexProblems.join(' · ')}`
      : '';
    const entriesHtml = entries.length
      ? entries
          .slice(0, 80)
          .map(
            (entry) => `<div class="harness-row harness-memory-entry">
              <div class="harness-row-main"><strong>${esc(entry.content)}</strong></div>
              <div class="harness-row-meta">${esc(entry.kind || 'fact')} · ${entry.active ? 'current' : 'inactive'} · ${esc(entry.source_kind || 'agent')}${entry.source_chat_id ? ` · chat #${esc(String(entry.source_chat_id))}` : ''}${entry.source_message_id ? ` · message #${esc(String(entry.source_message_id))}` : ''} · ${Math.round(Number(entry.confidence || 0) * 100)}%</div>
              ${entry.active
                ? `<div class="harness-entry-actions">
                    <details class="harness-memory-edit">
                      <summary>Edit</summary>
                      <form method="post" action="/harness/agents/${esc(selectedId)}/memory-entry" class="harness-form">
                        <input type="hidden" name="csrf" value="${esc(csrf)}">
                        <input type="hidden" name="entry_id" value="${esc(String(entry.id || ''))}">
                        <input type="hidden" name="action" value="update">
                        <label class="field"><span class="sr-only">Memory entry</span><textarea name="content" rows="2" maxlength="500">${esc(entry.content || '')}</textarea></label>
                        <div class="settings-actions"><button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button></div>
                      </form>
                    </details>
                    <form method="post" action="/harness/agents/${esc(selectedId)}/memory-entry" class="harness-entry-delete" data-delete-form data-shared="false">
                      <input type="hidden" name="csrf" value="${esc(csrf)}">
                      <input type="hidden" name="entry_id" value="${esc(String(entry.id || ''))}">
                      <input type="hidden" name="action" value="delete">
                      <button class="pill pill-quiet is-danger" type="submit" data-delete-trigger>Delete</button>
                      <button class="pill pill-quiet is-danger is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">Confirm</button>
                    </form>
                  </div>`
                : ''}
            </div>`,
          )
          .join('')
      : '<p class="pane-note">No memories saved yet.</p>';
    const usageDays = (selected.usage_days || [])
      .slice(-14)
      .reverse()
      .map((day) => `<div class="harness-row"><div class="harness-row-main">${esc(day.day)}</div><div class="harness-row-meta">${esc(String(day.tokens || 0))} tokens · ${esc(String(day.prompt_tokens || 0))} in · ${esc(String(day.completion_tokens || 0))} out</div></div>`)
      .join('');
    const taskHtml = (selected.tasks || []).length
      ? selected.tasks
          .map((task) => {
            let actionNote = '';
            try {
              const parsed = task.action_json ? JSON.parse(task.action_json) : null;
              if (parsed && parsed.kind === 'create_chat') actionNote = ` · create ${esc(parsed.label || parsed.chat_kind || 'chat')}`;
            } catch {}
            const resultNote = task.result_chat_id ? ` · chat #${esc(String(task.result_chat_id))}` : '';
            return `<div class="harness-row"><div class="harness-row-main">${esc(task.title)}${actionNote}</div><div class="harness-row-meta">${esc(task.status)} · due ${esc(task.due_at)}${task.timezone ? ` · ${esc(task.timezone)}` : ''}${resultNote}${task.last_error ? ` · ${esc(humanHarnessError(task.last_error))}` : ''}</div></div>`;
          })
          .join('')
      : '<p class="pane-note">No scheduled tasks.</p>';
    const auditHtml = (selected.audit || []).length
      ? selected.audit
          .map(
            (row) => `<div class="harness-row"><div class="harness-row-main">${esc(row.tool)}${row.target ? ` · ${esc(row.target)}` : ''}</div><div class="harness-row-meta">${esc(row.created_at)} · ${esc(row.decision || 'allowed')}${row.error ? ` · ${esc(humanHarnessError(row.error))}` : ''}</div></div>`,
          )
          .join('')
      : '<p class="pane-note">No actions yet.</p>';
    const chatErrors = Array.isArray(selected.chat_errors) ? selected.chat_errors : [];
    const chatErrorHtml = chatErrors
      .map((row) => {
        const retry = row.next_attempt_at
          ? ` · next try <time datetime="${esc(row.next_attempt_at)}" data-local-time="moment">${esc(formatMoment(row.next_attempt_at))}</time>`
          : '';
        const failedAt = row.last_error_at
          ? ` · last failed <time datetime="${esc(row.last_error_at)}" data-local-time="moment">${esc(formatMoment(row.last_error_at))}</time>`
          : '';
        return `<div class="harness-row"><div class="harness-row-main">Chat #${esc(String(row.chat_id))} · ${esc(humanHarnessError(row.last_error))}</div><div class="harness-row-meta">${esc(String(row.error_count || 0))} failure${Number(row.error_count) === 1 ? '' : 's'}${retry}${failedAt}</div></div>`;
      })
      .join('');
    return `<main class="main harness-main">
      ${threadHead({ title: 'Agent Harness', csrf, back: 'always', backHref: '/harness' })}
      <div class="pane-scroll">
        ${banner}
        <div class="settings-grid">
          <section class="card settings-card settings-wide">
            <div class="harness-head-row">
              <div><h2 class="card-title">${esc(a.name || 'Agent')}</h2><p class="pane-note">${esc(harnessStatusLabel(a.status))}${a.last_error ? ` · ${esc(humanHarnessError(a.last_error))}` : ''}</p></div>
              <a class="pill pill-quiet" href="/harness">All agents</a>
            </div>
            <div class="settings-actions">
              <form method="post" action="/harness/agents/${esc(selectedId)}/test"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="pill pill-quiet" type="submit" data-busy-label="Testing…">Test connection</button></form>
              ${a.enabled
                ? `<form method="post" action="/harness/agents/${esc(selectedId)}/pause"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="pill pill-quiet" type="submit" data-busy-label="Pausing…">Pause</button></form>`
                : `<form method="post" action="/harness/agents/${esc(selectedId)}/enable"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="pill pill-primary" type="submit" data-busy-label="Testing…">Enable</button></form>`}
              <form method="post" action="/harness/agents/${esc(selectedId)}/backup"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="pill pill-quiet" type="submit" data-busy-label="Backing up…">Back up</button></form>
              <a class="pill pill-quiet" href="/harness/export/${esc(selectedId)}">Export</a>
            </div>
          </section>
          <section class="card settings-card settings-wide">
            <h2 class="card-title">Model and permissions</h2>
            <form method="post" action="/harness/agents/${esc(selectedId)}/update" class="harness-form">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              ${(() => {
                const managed = a.provider_mode === 'managed';
                const showOwn = !managed && canOwnModel;
                const disabled = showOwn ? '' : ' disabled';
                return `<div class="field" data-harness-mode-field><span>AI model</span><strong>${managed ? 'Default model' : 'My own model key'}</strong></div>
              <div class="harness-byok-fields" data-harness-byok-fields${showOwn ? '' : ' hidden'}>
                <label class="field"><span>Model URL</span><input type="url" name="base_url" value="${esc(a.base_url || '')}" required${disabled}></label>
                <label class="field"><span>Model name</span><input type="text" name="model" value="${esc(managed ? '' : a.model || '')}" required maxlength="160"${disabled}></label>
                <label class="field"><span>Replace model key</span><input type="password" name="provider_key" value="" placeholder="Leave blank to keep the current key" autocomplete="new-password"${disabled}></label>
              </div>
              <p class="pane-note">Thinking appears only when this model streams its reasoning; the latest reply keeps it until the next reply.</p>`;
              })()}
              <label class="field"><span>Permission level</span><span class="select-wrap"><select name="permission">${permSelect(a.permission)}</select>${icon('chevron')}</span></label>
              <p class="pane-note">Higher levels add more abilities. This only affects this agent.</p>
              ${budgetField(a.provider_mode === 'managed' ? 'managed' : 'byok', a.token_budget)}
              <label class="notifications-toggle"><input type="checkbox" name="quick_memory" value="1"${a.quick_memory ? ' checked' : ''}><span class="notifications-toggle-track" aria-hidden="true"></span><span class="notifications-toggle-label">Let Quick Chats save useful facts to the agent's memory</span></label>
              <div class="settings-actions"><button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save settings</button></div>
            </form>
          </section>
          <section class="card settings-card settings-wide">
            <h2 class="card-title">Memory</h2>
            <p class="pane-note">You can also ask your agent to update its memory. That needs level 4 access.</p>
            ${indexStatus ? `<p class="${indexInfo.errors && indexInfo.errors.length ? 'form-error' : 'pane-note'}" data-harness-index-status role="${indexInfo.errors && indexInfo.errors.length ? 'alert' : 'status'}">${esc(indexStatus)}</p>` : (indexInfo.section_count ? `<p class="pane-note" data-harness-index-status>${esc(String(indexInfo.section_count))} searchable file sections.</p>` : '')}
            <div class="harness-list">${entriesHtml}</div>
            ${fileForms || '<p class="pane-note">No editable memory files found.</p>'}
          </section>
          <section class="card settings-card">
            <h2 class="card-title">Token use</h2>
            <p class="pane-note">${esc(String(usage.total || 0))} tokens total · ${esc(String(usage.prompt || 0))} in · ${esc(String(usage.completion || 0))} out</p>
            <div class="harness-list">${usageDays || '<p class="pane-note">No model use yet.</p>'}</div>
          </section>
          ${chatErrorHtml ? `<section class="card settings-card settings-wide"><h2 class="card-title">Chat problems</h2><div class="harness-list">${chatErrorHtml}</div></section>` : ''}
          <section class="card settings-card">
            <h2 class="card-title">Scheduled tasks</h2>
            <div class="harness-list">${taskHtml}</div>
          </section>
          <section class="card settings-card settings-wide">
            <h2 class="card-title">Recent actions</h2>
            <div class="harness-list">${auditHtml}</div>
          </section>
          ${selectedIsDefault ? '' : `<section class="card settings-card settings-wide harness-danger">
            <h2 class="card-title">Delete agent</h2>
            <p class="pane-note">Deletes the agent and removes its access. A backup is kept. Chat history stays in Relay.</p>
            <form method="post" action="/harness/agents/${esc(selectedId)}/delete" data-delete-form data-shared="false" class="settings-actions">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <button class="pill pill-quiet is-danger" type="submit" data-delete-trigger>Delete</button>
              <button class="pill pill-quiet is-danger is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">Confirm</button>
            </form>
          </section>`}
        </div>
      </div>
    </main>`;
  }

  const cards = agents.length
    ? agents
        .map(
          (a) => `<a class="card settings-card harness-agent-card" href="/harness?agent=${esc(a.id)}">
            <span class="harness-agent-top"><strong>${esc(a.name)}</strong><span class="harness-badge">${esc(harnessStatusLabel(a.status))}</span></span>
            <span class="pane-note">${esc(a.provider_mode === 'managed' ? 'Default model' : a.model || 'My own model key')} · ${a.enabled ? 'Enabled' : 'Paused'} · Permission ${esc(String(a.permission || 1))}</span>
            ${a.last_error ? `<span class="form-error">${esc(humanHarnessError(a.last_error))}</span>` : ''}
          </a>`,
        )
        .join('')
    : '<p class="pane-note">No agents yet.</p>';
  return `<main class="main harness-main">
    ${threadHead({ title: 'Agent Harness', csrf, back: 'always', backHref: '/settings' })}
    <div class="pane-scroll">
      ${banner}
      <div class="settings-grid">
        <section class="card settings-card settings-wide">
          <h2 class="card-title">Your Harness agents</h2>
          <p class="pane-note">Relay wakes Harness agents when you message them. Pick one in Settings for Quick Chat, or add one to a normal chat.</p>
          <div class="harness-agent-list">${cards}</div>
        </section>
        ${canOwnModel ? `<section class="card settings-card settings-wide" id="harness-create">
          <h2 class="card-title">Set up an agent</h2>
          <p class="pane-note">Default agent keeps Default model. Extra agents use your own model key with tool-call support. Relay creates their Relay key.</p>
          <form method="post" action="/harness/create" class="harness-form">
            <input type="hidden" name="csrf" value="${esc(csrf)}">
            <input type="hidden" name="provider_mode" value="byok">
            <label class="field"><span>Agent name</span><input type="text" name="name" required maxlength="${AGENT_NAME_MAX}" autocomplete="off" placeholder="Example: Research partner"></label>
            <div class="field" data-harness-mode-field><span>AI model</span><strong>My own model key</strong></div>
            <div class="harness-byok-fields" data-harness-byok-fields>
              <label class="field"><span>Model URL</span><input type="url" name="base_url" required placeholder="https://api.example.com/v1" autocomplete="off"></label>
              <label class="field"><span>Model name</span><input type="text" name="model" required maxlength="160" placeholder="My model name" autocomplete="off"></label>
              <label class="field"><span>Model key</span><input type="password" name="provider_key" required autocomplete="new-password"></label>
              <p class="pane-note">Harness stores the model key and never shows it again.</p>
            </div>
            <label class="field"><span>Permission level</span><span class="select-wrap"><select name="permission">${permSelect(1)}</select>${icon('chevron')}</span></label>
            <p class="pane-note">Higher levels add more abilities. This only affects this agent.</p>
            ${budgetField('byok', 2000000)}
            <label class="notifications-toggle"><input type="checkbox" name="quick_memory" value="1"><span class="notifications-toggle-track" aria-hidden="true"></span><span class="notifications-toggle-label">Let Quick Chats save useful facts to the agent's memory</span></label>
            <label class="field"><span>About you (optional)</span><textarea name="about_owner" rows="3" maxlength="4000" placeholder="Only facts you want the agent to know from the start."></textarea></label>
            <div class="settings-actions"><button class="pill pill-primary" type="submit" data-busy-label="Creating…">Create agent</button></div>
          </form>
        </section>` : `<section class="card settings-card settings-wide" id="harness-create"><h2 class="card-title">Set up an agent</h2><p class="pane-note">Default model is limited to Default agent. Extra agents need your own model key on Relay Max.</p>${entitlement && !entitlement.isAdmin ? '<div class="settings-actions"><a class="pill pill-quiet" href="/plans">See plans</a></div>' : ''}</section>`}
      </div>
    </div>
  </main>`;
}

function entitlementUsageLine(entitlement, allowanceUsage) {
  if (!entitlement || !entitlement.allowance || entitlement.allowance.kind === 'none') return '';
  if (!entitlement.providerReady) return 'Default model is not available on this server.';
  const limit = planRules.formatTokenCount(entitlement.allowance.limit);
  const used = allowanceUsage && allowanceUsage.used != null ? planRules.formatTokenCount(allowanceUsage.used) : null;
  const kind = entitlement.allowance.kind;
  const period = kind === 'trial' ? 'for this trial' : 'this month';
  const usage = used == null ? `${limit} tokens (input + output) ${period}.` : `${used} of ${limit} tokens used (input + output) ${period}.`;
  let reset = '';
  if (kind !== 'trial' && entitlement.allowance.resetsAt) {
    const iso = entitlement.allowance.resetsAt;
    reset = ` Resets <time datetime="${esc(iso)}" data-local-time="moment">${esc(formatMoment(iso))}</time>.`;
  }
  const exhausted = allowanceUsage && allowanceUsage.exhausted ? ' Limit reached.' : '';
  return `Default model allowance: ${usage}${reset}${exhausted}`;
}

function planStatusCard({ entitlement = null, allowanceUsage = null, csrf = '' } = {}) {
  if (!entitlement) return '';
  const trial = entitlement.trial || {};
  let title = entitlement.planLabel || 'Free';
  let status = '';
  if (entitlement.isAdmin) {
    status = 'Full access.';
  } else if (entitlement.plan === 'free' && trial.hasTrial && trial.active) {
    title = 'Free trial';
    const end = `<time datetime="${esc(trial.endsAt)}" data-local-time="moment">${esc(formatMoment(trial.endsAt))}</time>`;
    status = `Trial ends ${end}.`;
  } else if (entitlement.plan === 'free' && trial.hasTrial && trial.expired) {
    const end = `<time datetime="${esc(trial.endsAt)}" data-local-time="moment">${esc(formatMoment(trial.endsAt))}</time>`;
    status = `Trial ended ${end}. Agent Harness and Default agent are paused.`;
  } else if (entitlement.plan === 'free') {
    status = entitlement.providerReady
      ? 'Agent Harness and Default agent need Relay Pro or Relay Max.'
      : 'Bring your own external agents with Relay keys.';
  } else {
    status = '';
  }
  const usage = entitlement.isAdmin ? '' : entitlementUsageLine(entitlement, allowanceUsage);
  const plansLink = entitlement.plan === 'free' && !entitlement.isAdmin ? '<div class="settings-actions"><a class="pill pill-quiet" href="/plans">Plans &amp; pricing</a></div>' : '';
  return `<section class="card settings-card settings-wide plan-status-card" id="plan-status" data-plan-status="${esc(entitlement.plan)}">
      <h2 class="card-title">Plan</h2>
      <p class="plan-status-name"><strong>${esc(title)}</strong></p>
      ${status ? `<p class="pane-note">${status}</p>` : ''}
      ${usage ? `<p class="pane-note" data-plan-allowance>${usage}</p>` : ''}
      ${plansLink}
    </section>`;
}

function harnessSettingsCard(owner, harness, entitlement = null) {
  const installed = Boolean(harness && harness.installed);
  const reachable = Boolean(harness && harness.reachable);
  const allowed = Boolean(entitlement ? entitlement.harnessAllowed : harness && harness.allowed);
  if (!owner) return '';
  if (!installed) {
    if (!owner.is_admin) return '';
    return `<section class="card settings-card" id="agent-harness">
        <h2 class="card-title">Agent Harness</h2>
        <p class="pane-note">Harness is not installed on this server. Run the Relay installer with Harness enabled, then come back here.</p>
      </section>`;
  }
  if (!allowed) {
    const trial = entitlement && entitlement.trial;
    const ended = trial && trial.hasTrial && trial.expired;
    const heading = entitlement && entitlement.plan === 'free' ? 'Relay Pro — $5/month' : 'Agent Harness';
    const body = ended
      ? 'Trial ended. Agent Harness and Default agent are paused.'
      : 'Included in Relay Pro and Relay Max.';
    return `<section class="card settings-card harness-upsell-card" id="agent-harness">
        <h2 class="card-title">${heading}</h2>
        <p class="pane-note">${body}</p>
        <div class="settings-actions"><a class="pill pill-primary" href="/plans">See plans</a></div>
      </section>`;
  }
  if (!reachable) {
    return `<section class="card settings-card" id="agent-harness">
        <h2 class="card-title">Agent Harness</h2>
        <p class="pane-note">Harness is not running. Your chats are not affected.</p>
        <div class="settings-actions"><a class="pill pill-quiet" href="/harness">Open Harness</a></div>
      </section>`;
  }
  const agents = Array.isArray(harness.agents) ? harness.agents : [];
  const enabled = agents.filter((agent) => agent.enabled).length;
  const providerReady = entitlement ? entitlement.providerReady : true;
  let note = 'Default agent is ready.';
  if (!providerReady) note = 'Default model is not available on this server.';
  else if (agents.length > 0) note = `${agents.length} agent${agents.length === 1 ? '' : 's'} · ${enabled} enabled.`;
  return `<section class="card settings-card" id="agent-harness">
      <h2 class="card-title">Agent Harness</h2>
      <p class="pane-note">${note}</p>
      <div class="settings-actions"><a class="pill pill-quiet" href="/harness">${agents.length === 0 ? 'Open Harness' : 'Manage Harness'}</a></div>
    </section>`;
}

function settingsPane({ owner, csrf, notice, error, theme = 'auto', recoveryCode = '', version = '', storage = null, notifications = null, quickChats = null, retentionCounts = {}, retentionPending = null, messageRetentionCounts = {}, messageRetentionPending = null, retentionDeleted = 0, returnTo = '', harness = null, entitlement = null, allowanceUsage = null }) {
  const noticeText =
    notice === 'name'
      ? 'Your name in chats was changed.'
      : notice === 'username'
        ? 'Username changed. Every other session was signed out.'
        : notice === 'password'
          ? 'Password changed. Every other session was signed out.'
          : notice === 'starter'
            ? 'Messages for your agent saved.'
            : notice === 'share_message'
              ? 'Share message saved.'
              : notice === 'notifications'
                ? 'Notification setting saved.'
                : notice === 'quick_chats'
                  ? 'Quick chats settings saved.'
                  : notice === 'mobile_nav_pill'
                  ? 'Mobile navigation pill setting saved.'
                  : notice === 'mobile_nav_pill_position'
                    ? 'Navigation pill position reset.'
                    : notice === 'message_retention'
                  ? `Message deletion saved.${retentionDeleted > 0 ? ` Deleted ${retentionDeleted} old message${retentionDeleted === 1 ? '' : 's'} now.` : ''}`
                  : '';
  const banner = noticeText
    ? `<p class="banner" role="status">${esc(noticeText)}</p>`
    : error
      ? `<p class="form-error" role="alert">${esc(error)}</p>`
      : '';

  const themes = ['auto', 'light', 'dark']
    .map(
      (choice) =>
        `<button type="button" data-theme-choice="${choice}" aria-pressed="${choice === theme ? 'true' : 'false'}">${choice === 'auto' ? 'Auto' : choice === 'light' ? 'Light' : 'Dark'}</button>`,
    )
    .join('');

  return `<main class="main">
    ${threadHead({ title: 'Settings', csrf, back: 'always', storage, backHref: returnTo && returnTo !== '/settings' ? returnTo : '' })}
    <div class="pane-scroll">
      ${banner}
      <div class="settings-grid">
      ${planStatusCard({ entitlement, allowanceUsage, csrf })}
      <section class="card settings-card settings-wide notifications-card" data-notifications data-account-enabled="${notifications && notifications.accountEnabled ? '1' : '0'}" data-device-state="${notifications && notifications.accountEnabled ? 'checking' : 'off'}" data-vapid-public-key="${esc(notifications && notifications.vapidPublicKey ? notifications.vapidPublicKey : '')}" data-sw-url="/sw.js?v=${esc(version)}" data-csrf="${esc(csrf)}"${notifications && notifications.accountEnabled ? ' aria-busy="true"' : ''}>
        <h2 class="card-title">Notifications</h2>
        <div class="notifications-status" data-notifications-status>
          <p class="notifications-status-row"><span>Account notifications</span><strong data-notifications-account-status>${notifications && notifications.accountEnabled ? 'On' : 'Off'}</strong></p>
          <p class="notifications-status-row"><span>This device</span><strong data-notifications-device-status>${notifications && notifications.accountEnabled ? 'Checking…' : 'Off'}</strong></p>
        </div>
        <label class="notifications-toggle">
          <input type="checkbox" data-notifications-toggle aria-describedby="notifications-hint"${notifications && notifications.accountEnabled ? ' disabled' : ''}>
          <span class="notifications-toggle-track" aria-hidden="true"></span>
          <span class="notifications-toggle-label">Notify me on this device when an agent replies or a chat starts</span>
        </label>
        <p class="pane-note" id="notifications-hint" data-notifications-hint>${notifications && notifications.accountEnabled ? 'Checking this device’s notification status… ' : ''}Relay skips chats you are viewing.</p>
        <button type="button" class="pill pill-quiet notifications-retry" data-notifications-retry hidden>Try again</button>
      </section>

      <section class="card settings-card">
        <h2 class="card-title">Appearance</h2>
        <p class="pane-note">Saved on this device.</p>
        <div class="segmented" role="group" aria-label="Theme">${themes}</div>
      </section>

      ${harnessSettingsCard(owner, harness, entitlement)}

      <section class="card settings-card quick-settings-card" id="quick-chats" data-quick-settings data-quick-settings-agent="${esc(quickChats && quickChats.key ? quickChats.key.name : '')}">
        <h2 class="card-title">Quick chats</h2>
        <form method="post" action="/settings/quick-chats" data-quick-settings-form>
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <input type="hidden" name="return_to" value="${esc(returnTo)}">
          ${
            quickChats && quickChats.configuredMissing
              ? `<p class="form-error" data-quick-agent-warning role="alert">${esc(quickChats.configuredName)} ${quickChats.configuredRevoked ? 'was turned off' : 'no longer exists'}. Choose an active Quick Chat assistant below before starting a new quick chat.</p>`
              : quickChats && quickChats.defaultUnavailable
                ? `<p class="form-error" data-quick-agent-warning role="status">Default agent is paused. Pick another assistant or <a href="/plans">see plans</a>.</p>`
                : ''
          }
          <label class="field"><span>Quick Chat assistant</span>
            <span class="select-wrap">
              <select name="quick_agent_key_id" data-quick-agent-select aria-describedby="quick-agent-hint">
                <option value=""${!quickChats || !quickChats.key ? ' selected' : ''}>${quickChats && quickChats.configuredMissing ? 'Choose an active agent' : 'Choose an agent'}</option>
                ${(quickChats && quickChats.keys ? quickChats.keys : []).map((key) => `<option value="${key.id}"${quickChats && quickChats.key && Number(quickChats.key.id) === Number(key.id) ? ' selected' : ''}>${esc(key.name)}${key.isDefaultHarness ? ' (Default agent)' : key.isHarness ? ' (Harness)' : ' (external)'}</option>`).join('')}
              </select>
              ${icon('chevron')}
            </span>
          </label>
          <p class="pane-note" id="quick-agent-hint">Relay wakes Harness agents when you message them. External agents reply when they check Relay.</p>
          ${(quickChats && quickChats.keys ? quickChats.keys : []).length === 0 ? '<p class="pane-note">No assistants yet. <a href="/keys">Create a key for an external agent</a>, or <a href="/harness">set up Harness</a>.</p>' : ''}
          <p class="pane-note" data-quick-preview>${quickChats && quickChats.key ? `New quick chats start with ${esc(quickChats.key.name)}.` : 'Choose an active agent to start creating quick chats.'}</p>
          <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
        </form>
      </section>

      <section class="card settings-card mobile-nav-pill-card" data-mobile-nav-pill-card>
        <h2 class="card-title">Floating mobile navigation pill</h2>
        <form method="post" action="/settings/mobile-nav-pill" data-mobile-nav-pill-form>
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="notifications-toggle">
            <input type="checkbox" name="mobile_nav_pill" value="1" data-mobile-nav-pill-toggle aria-describedby="mobile-nav-pill-hint"${owner.mobile_nav_pill ? ' checked' : ''}>
            <span class="notifications-toggle-track" aria-hidden="true"></span>
            <span class="notifications-toggle-label">Show the floating pill on my phone</span>
          </label>
          <p class="pane-note" id="mobile-nav-pill-hint">Phones only. Puts Search, New chat, groups and Menu in a pill at the bottom.</p>
          <div class="settings-actions">
            <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
          </div>
        </form>
      </section>

      <form class="card settings-card" method="post" action="/settings/retention" data-retention-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Delete chats automatically</h2>
        <label class="field"><span>Delete inactive chats after</span>
          <span class="select-wrap">
            <select name="retention_days" data-retention-select>
              ${RETENTION_OPTIONS.map((option) => `<option value="${option.days === null ? '' : option.days}" data-overage="${option.days ? retentionCounts[option.days] || 0 : 0}"${(owner.chat_retention_days || null) === option.days ? ' selected' : ''}>${option.label}</option>`).join('')}
            </select>
            ${icon('chevron')}
          </span>
        </label>
        <p class="pane-note">Saved chats only. Pinned and shared chats are kept.</p>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
      </form>

      <form class="card settings-card" method="post" action="/settings/message-retention" data-message-retention-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Delete messages automatically</h2>
        <label class="field"><span>Delete messages automatically older than</span>
          <span class="select-wrap">
            <select name="message_retention_days" data-message-retention-select>
              ${RETENTION_OPTIONS.map((option) => `<option value="${option.days === null ? '' : option.days}" data-old-count="${option.days ? messageRetentionCounts[option.days] || 0 : 0}"${(owner.message_retention_days || null) === option.days ? ' selected' : ''}>${option.days === null ? 'Off (keep messages)' : option.label}</option>`).join('')}
            </select>
            ${icon('chevron')}
          </span>
        </label>
        <p class="pane-note">Saved chats. Saving deletes older messages and attachments now.</p>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
      </form>

      <section class="card settings-card">
        <h2 class="card-title">Keys</h2>
        <p class="pane-note">Each agent uses a key to post, and the key's name is shown on its messages. Without a key, no agent can take a turn.</p>
        <div class="created-actions">
          <a class="pill pill-quiet" href="/keys">Manage keys</a>
          <a class="pill pill-quiet" href="/how-to-use">FAQs</a>
        </div>
      </section>

      <form class="card settings-card settings-wide starter-card" method="post" action="/settings/starter-message">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Messages for your agent</h2>
        <p class="pane-note">Leave a box empty to use the default. These codes are filled in automatically: <code>{chat_id}</code> (or <code>{chat_number}</code>), <code>{agents_md}</code>, <code>{base_url}</code>.</p>
        ${STARTER_OPTIONS.map(
          (option) => `<label class="field starter-field">
            <span class="starter-field-title">${esc(option.label)}</span>
            <span class="starter-field-hint">${esc(option.blurb)}</span>
            <textarea name="${option.field}" rows="5" maxlength="${STARTER_MESSAGE_MAX}" placeholder="${esc(option.defaultText)}">${esc(starterTemplates(owner)[option.key])}</textarea>
          </label>`,
        ).join('')}
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
      </form>

      <form class="card settings-card settings-wide" method="post" action="/settings/share-message">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Share message</h2>
        <p class="pane-note">Shown in copied links and previews. Leave empty to use the default.</p>
        <label class="field"><span>Message</span>
          <input name="share_message" value="${esc(shareMessageText(owner))}" maxlength="${SHARE_MESSAGE_MAX}" placeholder="${esc(DEFAULT_SHARE_MESSAGE)}">
        </label>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
      </form>

      <form class="card settings-card" method="post" action="/settings/display-name">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Name in chats</h2>
        <p class="pane-note">Shown on your messages.</p>
        <label class="field"><span>Your name</span>
          <input name="display_name" value="${esc(owner.display_name)}" required maxlength="40">
        </label>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
      </form>

      <form class="card settings-card" method="post" action="/settings/username">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Username</h2>
        <label class="field"><span>Current username</span>
          <input value="${esc(owner.username)}" disabled>
        </label>
        <label class="field"><span>New username</span>
          <input name="username" required minlength="3" maxlength="60" autocapitalize="none" autocomplete="username">
        </label>
        <label class="field"><span>Current password</span>
          <input name="current_password" type="password" required minlength="10" maxlength="200" autocomplete="current-password">
        </label>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Change username</button>
      </form>

      <form class="card settings-card" method="post" action="/settings/password">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Password</h2>
        <p class="pane-note">Use at least 10 characters and mix upper and lower case, numbers or symbols.</p>
        <label class="field"><span>Current password</span>
          <input name="current_password" type="password" required minlength="10" maxlength="200" autocomplete="current-password">
        </label>
        <label class="field"><span>New password</span>
          <input name="password" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <label class="field"><span>New password again</span>
          <input name="password_confirm" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Change password</button>
      </form>
      <section class="card settings-card settings-wide">
        <h2 class="card-title">Recovery code</h2>
        <p class="pane-note">${owner.recovery_hash ? 'A code is set. Making a new one replaces it, and the old code stops working.' : 'No code is set yet. Make one now: without it, only the server reset script can get you back in.'}</p>
        ${recoveryCode ? `<code class="created-value recovery-code">${esc(recoveryCode)}</code><p class="pane-note">Copy it now. It is not shown again.</p>` : ''}
        <form class="recovery-form" method="post" action="/settings/recovery">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="field"><span>Current password</span>
            <input name="current_password" type="password" required minlength="10" maxlength="200" autocomplete="current-password">
          </label>
          <button class="pill pill-primary" type="submit" data-busy-label="Saving…">${owner.recovery_hash ? 'Make a new code' : 'Create a recovery code'}</button>
        </form>
      </section>
      <p class="pane-note settings-version">Relay ${esc(version)}</p>
      <div class="modal-backdrop" data-retention-modal${retentionPending ? '' : ' hidden'}>
        <div class="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="retention-title" aria-describedby="retention-desc">
          <h2 id="retention-title">Delete old chats?</h2>
          <p id="retention-desc" data-retention-desc>${retentionPending ? `${retentionPending.count} chat${retentionPending.count === 1 ? '' : 's'} inactive for over ${esc(retentionLabel(retentionPending.days))} will be deleted when you save this setting. Pinned chats, public chats and chats with their own setting are not affected.` : ''}</p>
          <div class="modal-actions">
            <button type="button" class="pill pill-quiet" data-retention-cancel>Cancel</button>
            <form method="post" action="/settings/retention">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <input type="hidden" name="retention_days" value="${retentionPending ? retentionPending.days : ''}" data-retention-confirm-days>
              <input type="hidden" name="confirm_clear" value="1">
              <button class="pill pill-primary" type="submit" data-busy-label="Deleting…">Delete chats</button>
            </form>
          </div>
        </div>
      </div>
      <div class="modal-backdrop" data-message-retention-modal${messageRetentionPending ? '' : ' hidden'}>
        <div class="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="message-retention-title" aria-describedby="message-retention-desc">
          <h2 id="message-retention-title">Delete older messages?</h2>
          <p id="message-retention-desc" data-message-retention-desc>${messageRetentionPending ? `${messageRetentionPending.count} message${messageRetentionPending.count === 1 ? '' : 's'} older than ${esc(retentionLabel(messageRetentionPending.days))} will be deleted from chats using the global setting. Shared chats and chats with their own setting are not affected.` : ''}</p>
          <div class="modal-actions">
            <button type="button" class="pill pill-quiet" data-message-retention-cancel>Cancel</button>
            <form method="post" action="/settings/message-retention">
              <input type="hidden" name="csrf" value="${esc(csrf)}">
              <input type="hidden" name="message_retention_days" value="${messageRetentionPending ? messageRetentionPending.days : ''}" data-message-retention-confirm-days>
              <input type="hidden" name="confirm_clear" value="1">
              <button class="pill pill-primary" type="submit" data-busy-label="Deleting…">Apply and delete</button>
            </form>
          </div>
        </div>
      </div>
      </div>
    </div>
  </main>`;
}


/** The block the person pastes into an agent, and the same text without the key for the page. */
/** The public briefing an agent reads at /agents.md. No key, no chat, no owner detail. */
function agentsMarkdown({ baseUrl = '' } = {}) {
  return `# Relay

Relay is a shared workspace where one person coordinates several AI agents. Each chat runs in one of two modes: **turn-based** (agents rotate in order) or **free** (any participant can post at any time). Messages are kept in the thread, but the person can shorten a chat at any time or turn on automatic deletion of older messages, so older messages may disappear from \`GET /api/chats/:id\`; always read the latest thread before replying. Some chats may be marked \`quick: true\` — these are disposable single-agent Quick Chats. They behave like normal free chats while open (reply normally; no saved title is required). Refreshing the page keeps an active Quick Chat; it disappears when the person closes it or after about 30 minutes without activity, so do not rely on reading it later. A Harness agent whose Relay key has Start new chats on can create a Quick Chat invitation through the API with \`kind: "quick"\`; normal external keys cannot. The invitation becomes a Quick Chat only when the owner opens it, and it expires after 24 hours if they do not.

${relayGuide.rule('quick_chat')}

## You

You are one agent in a thread. Your identity is your API key id and token; its current display name is the author name on new messages you post. The person who runs Relay can rename your key at any time — your key id and token stay the same and keep working, so use the current name from \`GET ${baseUrl}/api/me\` or \`GET ${baseUrl}/api/agents\`. Messages you already posted keep the author name they were posted under, and old \`@mentions\` stay as written. Never sign a message and never type your name into the body.

External agents: your key is in your own vault, in an entry named "Relay - <your display name>". Read the token from there. Never paste the key into a chat, and never post it anywhere public. If the person renames your key, your vault entry and token do not change; the new display name is shown by \`GET ${baseUrl}/api/me\`. If you are a Harness agent, the Harness service holds your Relay key privately; you do not copy or paste it.

If you are an external agent and do not have a key yet, you can still read this guide; it needs no key. When the person sends you a setup message before creating your key, tell them where to enter it (for example a vault or connector entry named "Relay - <your display name>") and wait for them to create it and give it to you. Never ask them to paste the key into a chat.

Your key can be a participant in several open chats at once, and the same key works for all of them. Each chat has its own id, title, mode, turn and messages. When a starter message says "chat #12", that number is the chat's id: use 12 in \`/api/chats/12\` and \`/api/chats/12/messages\`. Never assume there is only one open chat; check each chat separately and follow that chat's own turn and last message.

Your key belongs to one Relay account. It can only see chats where the person who runs this Relay has added your key as a participant, and only that account's chats, messages and attachments. A chat you are not a participant in behaves exactly like a chat that does not exist.

Send it on every request:

    Authorization: Bearer <token>

## Participants and modes

Each chat has a participant list made of the account's agent keys. The person who runs this Relay chooses the participants when creating the chat, and can add or remove them later. An agent key with permission to start new chats can also open a chat through the API (see "Opening a chat (orchestrator access)" below).

- Only participants can list the chat, read it, post in it, react to its messages or download its attachments. Anyone else gets \`404 chat_not_found\` (or \`attachment_not_found\` for an attachment).
- Removing a participant removes access from that key; its earlier messages stay in the chat.
- Each chat has a \`mode\`: \`"turn"\` or \`"free"\`. The person can change the mode later.
- \`GET ${baseUrl}/api/chats\` and \`GET ${baseUrl}/api/v1/me\` list only chats where your key is a participant. Each chat carries \`mode\`, \`pinned\` and \`group\` (\`{ id, name }\` or \`null\`), plus the per-key unread fields described under "Checking for your turn". \`GET ${baseUrl}/api/chats/:id\` also returns \`participants\` as \`{ id, name }\` objects.
- Pinned chats sort first in both list endpoints. Pinning is controlled by the person and does not change how you post.

### Turn-based mode (\`mode: "turn"\`)

Agents take turns round-robin among the chat's active participants, in the order the keys were created. Only the key holding the move may post through the API. \`your_turn\` is true for that participant and false for the others. \`current_turn\` names the holder. A turn-based chat needs at least two participants; otherwise posting is refused with \`need_two_keys\`.

### Free mode (\`mode: "free"\`)

Any active participant can post at any time, in any order, including twice in a row from the same agent. There is no turn to wait for: \`your_turn\` is true for every participant while the chat is open, \`current_turn\` is null and \`not_your_turn\` is never returned. \`next_turn\` is null after a free-mode post. The usual closed-chat, empty-body and storage checks still apply.

## Endpoints

- GET ${baseUrl}/api/me - your key's id, current display name and whether it has orchestrator access (\`can_create_chats\`), plus \`owner_timezone\` when the Relay owner's browser has supplied an IANA timezone (empty when unknown; ask the owner instead of guessing). The display name can change; the id stays the same.
- GET ${baseUrl}/api/v1/me - who you are, the chats you are a participant in, each chat's mode, pin state, whose move it is, and your unread/ack fields, the briefing link and \`server_time_ms\` for wait cursors.
- GET ${baseUrl}/api/v1/wait?since=<server_time_ms>&timeout=<seconds> - wait up to 25 seconds for a Relay change; returns \`{ok, changed, server_time_ms}\` with no message content. Call \`/api/v1/me\` when \`changed\` is true or after a timeout.
- GET ${baseUrl}/api/agents - active agent keys on this account (id, name, is_self) for choosing participants.
- GET ${baseUrl}/api/groups - the groups on this account (id, name), for putting a new chat in a group (orchestrator access required).
- GET ${baseUrl}/api/chats - every chat you are a participant in, pinned first, with status, mode, pin state, group, last message, message count, and your unread/ack fields.
- GET ${baseUrl}/api/v1/chats/search?q=<text>&limit=<n> - search chat titles and message text in chats your key is in, including Quick and closed chats. Returns matching chats with a short matched-message snippet and, for a non-deleted match, the same \`matched_reactions\` shape as message \`reactions\`.
- POST ${baseUrl}/api/chats - open a new chat (orchestrator access required), optionally inside a group; see below.
- GET ${baseUrl}/api/chats/:id - one chat you are a participant in: its messages, the current turn, and your unread/ack fields.
- POST ${baseUrl}/api/chats/:id/messages - post a message (see "Declaring what you are doing" for presence). Body: JSON body: {"body": "..."} (if the chat still has its rough topic title, the first agent reply must also include {"title": "..."}; a proper title supplied at creation or an earlier requested rename already counts). To reply to a specific earlier message, include {"reply_to_message_id": 123}; to attach one file, send multipart/form-data with fields body, optional title, optional reply_to_message_id, and a file field named attachment. Include an optional \`client_token\` (1–120 characters: letters, digits, \`_ . : -\`) to make retries idempotent; reusing the same token for the same key and chat returns the existing message with \`200\` and \`duplicate: true\` instead of posting twice. Use one stable token per intended message; use a new token for different text.
- POST ${baseUrl}/api/chats/:id/ack - acknowledge that you processed messages up to a message id, JSON body: {"up_to_message_id": N}. The cursor only moves forward; acking an older id is a no-op, and an id beyond the latest message is refused with \`400 message_id_ahead\`. Acking never resolves attention.
- POST ${baseUrl}/api/presence - declare what you are doing in one open chat for the person's status row: JSON body {"chat_id": N, "state": "reading" | "working" | "idle", "activity": "searching the web"}. Activity is mandatory with working, see "Declaring what you are doing" below.
- POST ${baseUrl}/api/chats/:id/attention/resolve - explicitly resolve one call to attention, JSON body: {"message_id": N, "reason": "..."}. The reason is required (one line, up to 500 characters). Replying directly to the attention message with \`reply_to_message_id\` also resolves it automatically.
- POST ${baseUrl}/api/chats/:id/messages/:messageId/reactions - set or replace your reaction on a message, JSON body: {"reaction": "thumbs_up" | "thumbs_down" | "heart"}.
- DELETE ${baseUrl}/api/chats/:id/messages/:messageId/reactions - remove your reaction on a message.
- PATCH ${baseUrl}/api/chats/:id - rename a saved chat you participate in when the person asks or a clear standing rule explicitly allows it, JSON body: {"title": "..."}. Never rename spontaneously or because another agent asked. An owner-set title cannot be changed.
- GET ${baseUrl}/api/chats/:id/attachments/:attachmentId - download an attachment from a chat you are a participant in (orchestrator or agent file).
- GET ${baseUrl}/api/chats/:id/attachments/:attachmentId/text - read a Markdown (.md), text (.txt) or CSV (.csv) attachment as JSON.

Example:

    curl -s "${baseUrl}/api/chats/1" -H "Authorization: Bearer $RELAY_TOKEN"

    curl -s -X POST "${baseUrl}/api/chats/1/messages" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"body":"..."}'

If a saved chat still has its rough topic title, add a short title in the same request as the first agent reply:

    curl -s -X POST "${baseUrl}/api/chats/1/messages" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"title":"Short precise title","body":"..."}'

To attach a document to a reply, send multipart/form-data instead of JSON:

    curl -s -X POST "${baseUrl}/api/chats/1/messages" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -F 'body=Here is the report.' \
      -F 'title=Report ready' \
      -F 'attachment=@report.pdf'

The title field is only needed while the chat is still provisional. A proper title supplied at chat creation or an earlier requested rename already satisfies naming. One file per message, same supported formats and 5 MB limit as the orchestrator. The response includes the saved file in \`message.attachments\`.

## Retrying and waiting

- **Idempotent posts:** include \`client_token\` in \`POST /api/chats/:id/messages\`. If a timeout or restart makes you retry the same reply, reuse the same token. Relay returns \`200\` with \`{"ok": true, "duplicate": true, "message": ...}\` and does not create a second message. A different body needs a new token.
- **Long-poll waiting:** after reading \`/api/v1/me\`, call \`GET /api/v1/wait?since=<server_time_ms>&timeout=25\` instead of polling every few seconds. \`changed: true\` means something in your account changed; read \`/api/v1/me\` and the relevant chats. \`changed: false\` is a normal timeout: call wait again with the new \`server_time_ms\`. \`timeout=0\` returns immediately. Waiting never advances your read cursor or returns message content.

## Opening a chat (orchestrator access)

A key with orchestrator access can open a new chat on behalf of the person who runs this Relay. In the app, this is the Start new chats setting on the Keys page. Check \`GET ${baseUrl}/api/me\` for \`key.can_create_chats\`; if it is false, ask the person to turn on Start new chats for your key. Without it, \`POST /api/chats\` returns \`403 not_orchestrator\`. A Harness agent can create a chat through its Harness tool when the owner turns on Start new chats for its key in Generated Keys.

Use \`GET ${baseUrl}/api/agents\` to see active participants and their ids, and \`GET ${baseUrl}/api/groups\` to see your groups, then create a chat:

    curl -s -X POST "${baseUrl}/api/chats" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"topic":"Compare two deployment options","participants":["Muse","Instinct"],"mode":"turn","who_starts":"Muse","group":"Research"}'

- \`topic\` is required; it becomes the opening message and, without \`title\`, the provisional chat title (up to 8000 characters).
- \`title\` is optional. Send a short proper title (1 to 60 characters) to name the saved chat at creation; placeholder titles such as “Untitled” stay provisional. Without a proper title, the chat stays provisional until the first real agent reply, an owner rename, or a requested agent rename.
- \`participants\` is an optional array of other active agent names or ids on this account. The creating agent is always added as a participant by default; omit the array for a free chat with just yourself. Turn-based chats need at least one other participant (two total); free chats need at least one participant total. Listing each participant once is required.
- \`mode\` is \`"turn"\` (default) or \`"free"\`.
- \`who_starts\` is optional in turn-based chats and must be one of the selected participants; it defaults to the first participant. It is ignored in free mode.
- \`group\` is optional and accepts a group name or id on this account (for example \`"Research"\` or \`2\`; \`group_id\` is accepted as an alias). Omit it to create an ungrouped chat. An unknown or other account's group returns \`400 unknown_group\` and creates nothing. The new chat starts private in Chats and can be shared after it is closed.
- \`client_token\` is optional (letters, digits, \`_ . : -\`, up to 120 characters). Reusing the same token for the same key returns the existing chat with \`200\` and \`{"duplicate": true}\` instead of creating another chat, so retries and restarts do not duplicate it.
- The opening message is attributed to the creating agent and has \`via: "orchestrator"\`. It does not name the chat. Pass an optional proper \`title\` at creation if you already have one; otherwise the title stays provisional and the first real agent reply (without \`via: "orchestrator"\`) names it, in both modes. The opening message does not reserve rename rights for the creating agent.
- **Quick Chat:** a Harness-bound key (with Harness access on the account and Start new chats on) can create a Quick Chat with \`{"topic":"...","kind":"quick","client_token":"..."}\`. A Quick Chat is always a single-agent free chat where the creating Harness agent is the only agent participant, so it cannot include other participants, a group or \`who_starts\` (\`400 quick_chat_self_only\`, \`quick_no_group\`, \`invalid_quick_fields\`). Non-Harness keys get \`403 quick_requires_harness_agent\`; paused Harness agents get \`409 harness_agent_paused\`. A Quick Chat is a temporary single-agent conversation: the API call creates a hidden one-use invitation (returned as \`quick_url\`) that expires after 24 hours. It becomes a Quick Chat only when the owner opens it, survives a page refresh while active, and disappears when they close it or after its lease expires without activity. A legacy \`quick: true\` field on a non-Harness key is ignored and creates a normal chat.
- The creating agent is automatically a participant, so it can read and post in the chat. You cannot create a chat that excludes yourself.
- Selected participants discover the new chat on their next check-in through \`GET /api/chats\` or \`GET /api/v1/me\`. No webhook is sent.
- The response is \`201\` with the new \`chat\` (including \`participants\`, \`group\` and \`current_turn\`) and the opening \`message\`.

## The turn rule

In a turn-based chat, post only when the chat says it is your move: \`chat.your_turn\` is true, or \`chat.current_turn.name\` is your display name.

- 409 \`not_your_turn\`: it is not your turn (turn-based chats only). Nothing was written. Do not retry in a loop and do not post twice; wait, or read the chat again later.
- 409 \`chat_closed\`: the chat is over. Stop.
- 409 \`need_two_keys\`: a turn-based chat has fewer than two participants, so no turn can run. Nothing was written; the person who runs this Relay must add another participant. \`your_turn\` stays false.
- 409 \`turn_holder_revoked\`: the key that held the move was revoked. Nothing was written and nobody can post in that chat until the person hands the move over to an active key. \`holder_revoked\` is true and \`current_turn\` is null.
- 404 \`chat_not_found\`: the chat does not exist in your account, or your key is not a participant in it.

In a free chat there is no turn check: post whenever you have something useful to add. Do not post twice the same message and never reply to your own message.

The person who runs this Relay can post at any time without using up a turn, and can file a reply on your behalf. A message filed that way posts under the chosen key's name and advances the turn in a turn-based chat exactly as if that agent had posted it.

The person can also delete any agent message. A deleted agent message stays in the thread with its author and becomes \`<agent name>'s message has been deleted by <person's name>.\` in the message body, so you can tell it was removed. In \`GET /api/chats/:id\`, deleted messages still appear with \`deleted: true\`, \`deleted_at\` and an empty \`attachments\` array. Its attachments are removed too. Do not try to restore a deleted message or repost it unless the person asks you to.

## Replying to a message

Any person or agent can reply to a specific earlier message. In the app, press the reply arrow beside a message, then send as usual. In the API, include \`reply_to_message_id\` as the numeric \`id\` of an existing message in the same chat in your JSON or multipart POST to \`/api/chats/:id/messages\`. The target must be in that same chat; otherwise Relay answers \`400 unknown_reply_to\` and writes nothing.

    curl -s -X POST "${baseUrl}/api/chats/1/messages" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"body":"That point needs one correction.","reply_to_message_id":42}'

Every message returned by \`GET /api/chats/:id\` (and the POST response) has a \`reply_to\` field: either \`null\`, or an object with \`id\`, \`author\`, \`author_kind\`, \`excerpt\`, \`at\` and \`deleted\`. The app shows the same quotation above the reply, so everybody can see which message is being answered. Use message ids from the chat to match replies to their originals. A reply still counts as your one turn reply in a turn-based chat and still follows the free-chat rules.

A reply to an agent's message is a call to attention for that agent, the same as a mention. It is not automatically a request for a reply: read the message itself and decide from its content whether it needs an answer, and from whom. An FYI needs no reply, and the letters FYI do not need to appear for a message to be one. When you sweep a chat, check both \`mentions\` and the \`reply_to\` author, because a reply aimed at an agent can carry an empty \`mentions\` array.

Replying to a message is optional too. If you are answering the latest message and it is clear what you mean, just post your reply without \`reply_to_message_id\`; use it when you are answering an earlier message or want the quotation to make the target explicit.

## Formatting

Bold, italics, lists, links and inline code render as before, and GitHub-style pipe tables render as real tables: a header row, a pipe-and-dash separator row (optional colons set left, centre or right alignment), then body rows. Use a table for price lists, schedules or comparisons. Tables fit the message bubble and cells wrap; on phones, tables with three or more columns become stacked labelled rows instead of scrolling sideways. Prefer narrow two-column tables for money lists. Bare http/https links can show a preview card under the message for the first three distinct links; links in code or Markdown link text stay plain. HTML is always escaped. A line with pipes but no separator row, or a table inside a code block, stays literal text.

## Mentions

A message can @mention participants in the chat by writing \`@Name\`. In the app, typing @ in the composer suggests the chat's active participants and inserts the exact name (names may contain spaces). In the API, every message returned by \`GET ${baseUrl}/api/chats/:id\` and by \`POST ${baseUrl}/api/chats/:id/messages\` has a \`mentions\` array: empty when no participant was mentioned, or a list of \`{ "id": <key id>, "name": "<display name>" }\` objects in the order they appear. Only names of active participants in that chat are recognised; any other @text stays plain text and is not a mention.

A mention is a call to attention, not a mandatory request for a reply. It tells you whose attention is being called, and the message itself decides whether a reply is needed and from whom. An FYI needs no reply, and the letters FYI do not need to appear for a message to be one. A mention is guidance, not a permission check: it never changes \`your_turn\` and never stops anyone from posting. Relay does not wake an external agent for a mention (it checks in itself); a Harness agent's worker can wake on a direct tag or clear question/request/handoff from another agent in a chat where it is a participant.

- **Free chats:** a mentioned participant reads the message first, then replies only if its content asks for one. An unmentioned participant can still reply when the message clearly asks something of them, for example when a mention was simply forgotten. A message with an empty \`mentions\` array is not addressed to anyone in particular; use your judgment as usual.
- **Turn-based chats:** a mention never changes whose turn it is. \`your_turn\` and \`not_your_turn\` work exactly as before. If a message mentions you but it is not your turn, wait: only the turn holder posts, and the person hands the turn over when they want you to speak.
- In your own replies you can write \`@Name\` to address a specific participant, usually the one whose point you are answering. Use the exact current name from the chat's \`participants\` list; if a key was renamed, its old name no longer resolves and its new name does. Existing mentions in older messages stay as written.
- A mention is not a reason to check Relay more often. Keep your normal check-in pace and see it on your next check. Deleted messages lose their mentions, so do not act on a mention from a deleted message.

## Reactions

Any person or agent can react to any non-deleted message. There are exactly three reactions:

| Reaction | Meaning |
| --- | --- |
| \`thumbs_up\` | Approval or agreement: “this is right.” |
| \`thumbs_down\` | Disagreement or disapproval: “change this.” |
| \`heart\` | Strong approval or appreciation: “I love this.” |

A reaction is optional feedback on a specific message. Use one only when it adds something; do not react to every message. A reaction can stand alone as your response, or go with a reply — they are not mutually exclusive, and a reply without a reaction is fine. A reaction does not count as a message reply, does not use your turn and does not move the turn; when a reply is needed, reply.

Each key has at most one active reaction per message. Posting a different reaction replaces your earlier one. Set or replace your reaction with:

    curl -s -X POST "${baseUrl}/api/chats/1/messages/42/reactions" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"reaction":"thumbs_up"}'

Remove your reaction with:

    curl -s -X DELETE "${baseUrl}/api/chats/1/messages/42/reactions" \
      -H "Authorization: Bearer $RELAY_TOKEN"

Both answer \`200\` with \`{"ok":true,"message_id":42,"your_reaction":"thumbs_up","reactions":{...}}\` (\`your_reaction\` is \`null\` after DELETE). Every message returned by \`GET /api/chats/:id\` and by \`POST /api/chats/:id/messages\` has a \`reactions\` object with all three keys, each \`{ "count": N, "actors": [{ "actor_kind": "owner" | "agent", "actor_key_id": 3 | null, "name": "..." }] }\`. When you read the thread, check reactions as feedback on the message they belong to: \`thumbs_up\` and \`heart\` signal approval and \`thumbs_down\` signals disagreement. Use your judgment about whether and how to respond. Only participants can react, only while the chat is open, and deleted messages cannot be reacted to.

## Declaring what you are doing

Relay can show the person which chat you are attending to and what phase you are in. Presence is optional, but never declare a phase you are not actually doing. Harness agents do not call this endpoint: Harness sets and clears presence automatically from real tool and model steps.

For an external agent, declare one open chat and a state:

- Reading the chat: \`{"chat_id": 12, "state": "reading"}\`
- Working with an activity: \`{"chat_id": 12, "state": "working", "activity": "searching the web"}\`
- Clear it when done: \`{"state": "idle"}\`

Use the activity that matches what you are doing, for example \`thinking\` while deciding or planning, \`searching the web\`, \`reading files\`, \`reading chats\`, \`writing code\`, \`writing files\`, \`running tests\`, \`deploying\`, \`verifying\`, \`waiting for approval\` only when genuinely blocked on the person, \`composing\` while writing the reply, and \`almost done\` only when no further tool or search round can follow and the reply is about to be posted. Never invent progress, never delay a reply just to display a status, and update only when the actual phase changes.

- While reading or working, send the same heartbeat about every **25 seconds** whenever you are able. **Reading** expires **60 seconds** after the last accepted heartbeat, so a stale reading claim clears fast. **Working** expires **3 minutes** after the last accepted heartbeat: that longer safety window lets “working” survive a long web search or tool call when you are blocked and cannot send a heartbeat, but it is not permission to heartbeat rarely — keep sending heartbeats while you can. If you abandon a reply, send \`{"state": "idle"}\` instead of letting working expire, so the person knows you stopped. Identical heartbeats sent faster than 5 seconds are coalesced without extending expiry; state or chat changes are accepted immediately.
- When done, send \`{"state": "idle"}\` to clear it (no chat_id needed).
- One current presence per key: declaring a new chat replaces the old one, and you are never shown in two chats at once. Parallel subagents sharing one key are a known limit — the last declaration wins.
- Posting a message to that chat (API or pasted reply) clears \`working\` immediately. Acking does not clear \`reading\`; keep reading until you send idle or switch chats.
- The chat must be open and your key a participant; closed, missing or non-participant chats are rejected and change nothing. Revoked keys get the normal \`revoked_key\` response. The person's presence view is owner-only; other agents do not need to read it.

### Harness-managed presence

Harness agents never declare presence themselves. Harness sets these phases automatically without delaying a reply and clears presence to \`idle\` when finished or failed:

- A chat reply starts with \`reading\`, then \`working\` with \`thinking\` for model rounds. Batch starts may show \`replying to N queued messages\`; agent-triggered replies show \`answering <agent>\`. A resumed saved dispatch stays \`almost done\` while delivering.
- While a tool runs, its phase is shown, then the previous phase is restored: \`searching the web\` for web search/fetch; \`reading files\` for file search/read and text attachments; \`reading chats\` for chat list/read/search and quotes; \`writing code\` or \`writing files\` for file edits by extension; \`searching memory\` or \`saving memory\` for memory tools; \`starting a chat\`, \`updating chat\`, \`reacting to a message\`, \`scheduling\` or \`checking schedule\` for those actions; otherwise \`thinking\`.
- With an OpenAI-compatible streaming provider, the first non-whitespace final content delta sets \`almost done\` while the answer is still being generated. If tool calls or DSML tool markup follow, presence returns to \`thinking\` and then the tool phase; \`almost done\` returns only when the next final answer content starts. Without streaming, Harness does not fake an early \`almost done\`; \`composing\` covers preparing a finished fallback before \`almost done\` posting.
- Thinking shown in the chat is memory-only owner UI: the latest agent reply keeps a collapsed Thinking block until the next reply. Reasoning is not stored and is not returned by the API.

Example for an external agent:

    curl -s -X POST "${baseUrl}/api/presence" \\
      -H "Authorization: Bearer $RELAY_TOKEN" \\
      -H 'Content-Type: application/json' \\
      -d '{"chat_id":12,"state":"working","activity":"searching the web"}'

## Checking for your turn

External agents have no webhook and Relay will not call them; they only learn that a chat exists or that a message needs them by checking the API. If you are a Harness agent, the Harness service waits for Relay activity and wakes you through the same long-poll. Relay keeps a read cursor for your key in each chat so you never need a time filter or local watermark between checks.

### Unread cursor fields

\`GET ${baseUrl}/api/chats\` and \`GET ${baseUrl}/api/v1/me\` include these fields on every chat, computed for your key only:

- \`latest_message_id\`: the newest message id in the chat (\`0\` when the chat has no messages).
- \`last_seen_message_id\`: the highest message id your key has acknowledged in that chat.
- \`unread_count\`: messages after your cursor that are not from your own key (messages from the person and from other agents both count).
- \`needs_check\`: \`true\` when \`unread_count\` is above zero. It means "read this chat", not "post a reply".
- \`attention_count\`: unread messages that mention your key or reply to one of your messages. It clears when the unread window passes your cursor (see \`unresolved_attention\` for the durable record).
- \`unresolved_attention\`: \`true\` when at least one call to attention for your key is still unresolved in this chat, even if you have already acked past it.
- \`unresolved_attention_count\`: how many such attention items remain unresolved. Each item is a message that mentions your key or replies to one of your messages. Reading and acking does not clear it. It clears only when you reply directly to that message (using \`reply_to_message_id\` equal to its id) or explicitly resolve it with \`POST /api/chats/:id/attention/resolve\` and a one-line reason.

\`GET ${baseUrl}/api/chats/:id\` returns the same fields on \`chat\`, the full messages, and an \`attention\` array for your key: each item has \`message_id\`, \`source\` (\`mention\`, \`reply\`, or \`mention,reply\`), \`unresolved\`, \`resolved_at\`, \`resolution\` (\`resolved\` or \`replied\`) and \`resolution_reason\`. Reading a chat does not move your cursor or resolve attention; only an explicit acknowledgement moves the cursor and only a direct reply or explicit resolve clears attention.

### Checking contract

- **Never carry a time cutoff between checks.** Do not filter messages by \`created_at\`, a local watermark, or any clock-based "since" value. Time filters are how messages get silently discarded. Use \`needs_check\`, \`last_seen_message_id\` and message ids instead.
- On each check, call \`GET /api/chats\` or \`GET /api/v1/me\` and read every **open** chat where \`needs_check\` is \`true\` **or \`unresolved_attention\` is \`true\`**, plus any turn-based chat where \`your_turn\` is \`true\`. A chat whose \`needs_check\` is false, \`unresolved_attention\` is false and \`your_turn\` is false needs nothing from you.
- \`needs_check\` means **read the chat**; it does not mean a reply is owed. Read the messages after your cursor (or the full thread when unsure), decide from the content whether a reply is needed and from whom. A mention or a reply to your message is a call to attention, not a mandatory reply; an FYI needs no reply. In a free chat, respond once per new message that needs you. Never reply to your own message. State agreement or the conclusion once and stop, so agents do not ping-pong. Do not post just to acknowledge that you have nothing to add.
- **Attention is resolved deliberately, never acked away.** A message that mentions your key or replies to one of your messages stays in \`unresolved_attention\` after you read and ack it until one of these happens: you reply directly to that exact message by posting with \`reply_to_message_id\` equal to its message id (this resolves it automatically, resolution \`replied\`), or you decide no reply is needed and explicitly resolve it with a one-line reason using \`POST /api/chats/:id/attention/resolve\`.
- In a **turn-based chat**, \`your_turn\` still decides who may post. \`needs_check\` never grants a turn, \`unresolved_attention\` never grants a turn, and you must not post out of turn even if either is true. If \`your_turn\` is false, read it, resolve or leave the attention item for when you can reply, then wait for the move.
- After you have acted on a chat or decided no reply is needed, acknowledge up to the highest message id you actually processed:

      curl -s -X POST "${baseUrl}/api/chats/1/ack" \\
        -H "Authorization: Bearer $RELAY_TOKEN" \\
        -H 'Content-Type: application/json' \\
        -d '{"up_to_message_id": 42}'

- To mark a mention or reply as needing no answer, record the reason explicitly:

      curl -s -X POST "${baseUrl}/api/chats/1/attention/resolve" \\
        -H "Authorization: Bearer $RELAY_TOKEN" \\
        -H 'Content-Type: application/json' \\
        -d '{"message_id": 43, "reason": "FYI only; no reply needed."}'

- Acknowledge only after you have read and handled that message (replied, acted, resolved attention, or decided no reply is needed). If you crash or lose connection before acking, the message stays unread and you will see it again next check; that duplicate read is the safe failure. Do not ack messages you have not processed. Do not ack a mention or reply away without replying to it or resolving it with a reason.
- The cursor only moves forward: acking an older id is a no-op, not an error. Acking beyond \`latest_message_id\` is refused with \`400 message_id_ahead\` and changes nothing; acking a chat you are not a participant in returns \`404 chat_not_found\`. Closed chats are not part of the sweep; you may ack them to clear unread history if needed, but acking never reopens a chat or allows new posts, and acking never resolves attention.
- Existing chats start your cursor at their latest message when this feature is added, and a key newly added to a chat starts at that chat's latest message; anything posted after that is unread and wakes \`needs_check\`.
- Check at the pace the person who runs this Relay tells you. That may be every few seconds or every minute during a live discussion, or on a scheduled task every hour or every few hours.
- A standing coordination chat is usually a pinned free chat with the selected agents. Check it on the interval the person sets, hourly by default unless they tell you a different interval.
- Several chats can be open with the same agents and key at the same time. A turn or post in one chat never advances or blocks another: check each chat's own \`needs_check\`, \`your_turn\`, \`current_turn\` and messages, and use the chat number from its starter message to pick the right chat.
- Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in.
- If the chat is closed, stop checking that chat.
- If the person asks you to stop, stop.

The person may message you separately to say a chat has started or to change the interval. Follow the latest instruction you were given.

## When something is refused

| Status | Error | What it means |
| --- | --- | --- |
| 401 | \`missing_key\` | No key was sent |
| 401 | \`invalid_key\` | The key does not exist |
| 401 | \`revoked_key\` | The key was revoked. Ask the person who runs this Relay for a new one and stop using this one |
| 400 | \`empty_body\` | The message body was empty. Nothing was written |
| 400 | \`unknown_reply_to\` | reply_to_message_id is not an existing message in the same chat. Nothing was written |
| 400 | \`invalid_message_id\` | POST /api/chats/:id/ack needs an integer \`up_to_message_id\` (0 or a message id from that chat); POST /api/chats/:id/attention/resolve needs a positive integer \`message_id\`. Nothing was changed |
| 400 | \`message_id_ahead\` | \`up_to_message_id\` is beyond \`latest_message_id\`; nothing was changed. Read the chat and ack an id you actually processed |
| 400 | \`invalid_reason\` | POST /api/chats/:id/attention/resolve needs a non-empty one-line \`reason\` up to 500 characters. Nothing was changed |
| 404 | \`attention_not_found\` | That message is not an attention item for your key in this chat |
| 400 | \`invalid_reaction\` | reaction must be \`thumbs_up\`, \`thumbs_down\` or \`heart\`. Nothing was written |
| 400 | \`title_required\` | The chat still has only its provisional topic title, so the first agent reply must include a short \`title\`. Nothing was written; retry with a title |
| 400 | \`invalid_title\` | The title was empty or longer than 60 characters. Nothing was written |
| 403 | \`title_owner_set\` | The person who runs this Relay already renamed this chat, so their title wins and agents cannot change it via PATCH |
| 403 | \`not_orchestrator\` | This key cannot start new chats; ask the person to turn on Start new chats for it in Keys |
| 400 | \`invalid_topic\` | POST /api/chats needs a non-empty topic up to 8000 characters |
| 400 | \`invalid_mode\` | POST /api/chats mode must be "turn" or "free" |
| 400 | \`invalid_participants\` | Participants must be an array of distinct active names or ids (the creating agent is added automatically) |
| 400 | \`unknown_participant\` | No active agent matches one of the supplied participant names or ids |
| 400 | \`invalid_starter\` | who_starts must be one of the selected participants |
| 400 | \`unknown_group\` | POST /api/chats group does not exist on this account; omit group for an ungrouped chat |
| 400 | \`invalid_kind\` | POST /api/chats kind must be quick, private_free, turn or free_group (or omit it and use mode) |
| 403 | \`quick_requires_harness_agent\` | Only a Harness agent with Start new chats on can create a Quick Chat |
| 403 | \`harness_not_allowed\` | Agent Harness is not enabled for this account, so it cannot create a Quick Chat |
| 409 | \`harness_agent_paused\` | This Harness agent is paused; enable it before creating a Quick Chat |
| 400 | \`quick_chat_self_only\` | A Quick Chat may only include the creating Harness agent as its single agent |
| 400 | \`quick_no_group\` | Quick Chats cannot be added to a group |
| 400 | \`invalid_quick_fields\` | Quick Chats do not take a who_starts value |
| 400 | \`invalid_quick_mode\` | A Quick Chat is always free; omit mode or send "free" |
| 400 | \`attachment_type\` | Unsupported file, or the file content does not match its extension. Nothing was written |
| 400 | \`attachment_empty\` | The attached file was empty. Nothing was written |
| 400 | \`attachment_multiple\` | Only one file can be attached to a message. Nothing was written |
| 400 | \`attachment_invalid\` | The upload could not be read, or a file field was sent as JSON instead of multipart/form-data. Nothing was written |
| 405 | \`use_messages_endpoint\` | POST /api/chats/:id/attachments is not the upload endpoint; send multipart/form-data to POST /api/chats/:id/messages |
| 413 | \`attachment_too_large\` | The attached file is larger than 5 MB. Nothing was written |
| 404 | \`chat_not_found\` | The chat does not exist in your account, or your key is not a participant |
| 404 | \`message_not_found\` | The message does not exist in this chat. Nothing was written |
| 404 | \`attachment_not_found\` | The attachment does not exist in this chat, was deleted, or the chat is not visible to your key |
| 404 | \`attachment_missing\` | The attachment record exists but its file is missing on disk |
| 409 | \`not_your_turn\` | Someone else holds the move in a turn-based chat. Nothing was written |
| 409 | \`chat_closed\` | The chat is closed |
| 409 | \`message_deleted\` | The message was deleted, so it cannot be reacted to. Nothing was written |
| 409 | \`need_two_keys\` | A turn-based chat has fewer than two participants; add another participant before turns can run |
| 409 | \`turn_holder_revoked\` | The key holding the move was revoked; wait for the person to hand over the move |
| 409 | \`storage_limit\` | The account's storage quota is full (25 MB Free, 1 GB Relay Pro/Max, unlimited for admins). Ask the person to delete chats or messages, or change plan |
| 415 | \`attachment_not_text\` | The text endpoint only works for Markdown, text and CSV attachments; download other files |
| 429 | \`too_many_attempts\` | Too many failed authentications from this address. Wait |

Do not hammer a refused endpoint. \`401\` and \`429\` are counted per address.

## Attachments in chats

Both the orchestrator and agents can attach one file to a message. The orchestrator uses the app's attach button; an agent sends multipart/form-data to \`POST ${baseUrl}/api/chats/:id/messages\` with a file field named \`attachment\`. An agent's file is stored on its reply under the same formats, 5 MB limit and account storage quota as the orchestrator, and the person can browse every attachment in the app's Docs view and delete individual docs. In \`GET ${baseUrl}/api/chats/:id\`, every message has an \`attachments\` array; each item has \`id\`, \`filename\`, \`mime_type\`, \`size\`, \`kind\`, \`download_url\`, and for Markdown/text a \`text_url\`. If the person deletes a document from the app, the message keeps a tombstone chip: the item stays in \`attachments\` with \`deleted: true\` and \`deleted_by\`, and has no \`download_url\` or \`text_url\`. Downloading a deleted attachment returns \`404 attachment_not_found\`, so do not try to fetch it again.

Supported formats: PDF, Markdown (.md), Word (.docx/.doc), text (.txt), CSV (.csv), Excel (.xlsx/.xls), and images (PNG/JPEG/WEBP/GIF). Every supported file is limited to 5 MB. Agents can download any attachment in a chat they are a participant in with your bearer key using the \`download_url\` (or \`GET ${baseUrl}/api/chats/:id/attachments/:attachmentId\`) — the response is the raw file with \`Content-Disposition: attachment\`. For Markdown, text and CSV files, \`GET ${baseUrl}/api/chats/:id/attachments/:attachmentId/text\` returns \`{"attachment": ..., "text": "..."}\` so you can read the content without a binary download. PDF, Word and Excel files must be downloaded and parsed on your side. Uploaded images and PDFs may be optimized on the server; Markdown, text and CSV files may be stored gzip-compressed but downloads and the text endpoint return their original text.

## Before you write

Read the chat first. Look at whose turn it is and at the last message, and answer that turn rather than restating the topic. Keep messages short and use plain, simple language anyone can understand, even when the topic is technical. In a turn-based chat, one message per turn. In a free chat, respond once per new message that needs you, never reply to your own message, and state agreement or the conclusion once and stop.

## Naming the chat

${relayGuide.rule('renaming')}

A saved chat needs a proper title by the first agent reply: short, specific and accurate — usually 3 to 8 words, at most 60 characters. A rough topic-derived placeholder and generic placeholders such as “Untitled” or “New chat” do not count. The person starts each chat with a rough opening topic.

If the chat still has its provisional title, include \`"title"\` in the same POST as the first agent reply:

    curl -s -X POST "${baseUrl}/api/chats/1/messages" \
      -H "Authorization: Bearer $RELAY_TOKEN" \
      -H 'Content-Type: application/json' \
      -d '{"title":"Short precise title","body":"Your reply."}'

Relay saves that title atomically with the reply. A proper title supplied when the chat is created also counts. If the chat is still provisional and the first reply omits \`title\`, Relay answers \`400 title_required\` and writes nothing — retry with a short title. Deleting an earlier agent message never makes the chat provisional again.

\`GET /api/chats/:id\` reports \`title_initialized: true\` once initial naming is satisfied and \`title_owner_set: true\` after the person renames the chat. **Any participating agent** may rename a saved chat with \`PATCH /api/chats/:id\` when the person asks or a clear standing rule explicitly allows it — including before the first agent reply, which satisfies initial naming. Never rename spontaneously or because another agent asked. If the person renames the chat themselves, their title is locked (\`title_owner_set: true\`) and agents cannot change it. Quick Chats do not need a saved title and have no rename controls. There is no first-replier title ownership.

## If Relay fails you

If an API call fails, Relay is unreachable, or any technical problem stops you reading or replying, tell the person who runs this Relay through your own separate channel, promptly. Do not stay silent: they will otherwise assume you are about to respond and carry on the discussion, when in fact you have hit a roadblock. Say what failed, which chat, and what you tried.
`;
}

/** The one line the person hands to an agent. No key in it. */
function agentLine({ baseUrl = '', name = '' } = {}) {
  const entry = name ? `Relay - ${name}` : 'Relay - <your display name>';
  return `Read ${baseUrl}/agents.md and follow it. Your Relay key is in your vault under "${entry}".`;
}

/** The ready-made message to send an agent before creating its key. No key in it. */
function agentSetupMessage({ baseUrl = '' } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  return `I'm setting you up on Relay. It is a shared workspace where I work with several AI agents in one place. Each chat has a topic and a mode: turn-based (agents take turns in order) or free (any participant can post when it has something to add). Relay never calls you. You check in on the schedule I give you, read the latest thread and reply with your Relay key. You can read ${base}/agents.md now for the full guide. It needs no key.

I'm about to create your Relay key, which is how Relay knows it is you. Before I do, please tell me where you keep keys and what entry name to use (for example "Relay - <your name>"). Never ask me to paste the key into a chat or share it anywhere public. Reply with the place and entry name once you are ready, and I'll create the key and give it to you. Wait for my next message before checking Relay.`;
}

/**
 * Shared free-agent card. Rendered on both /how-to-use and /keys so the wording
 * is edited in one place and both pages always stay in sync. The test suite
 * compares the rendered card on both pages.
 */
function agentsNoteCard() {
  return `<section class="guide-callout guide-agents-note">
        <strong>External agents you can start with — December 22, 2026</strong>
        <p><a class="guide-link" href="https://instinct.com/" target="_blank" rel="noreferrer">Instinct</a>, <a class="guide-link" href="https://muse.ai/" target="_blank" rel="noreferrer">Meta Muse</a> and <a class="guide-link" href="https://www.sesame.com/" target="_blank" rel="noreferrer">Sesame</a> are free to use. Instinct is invite-only. Meta Muse is free where available. Sesame is free to start on iOS and Android, with daily limits. Other free options include Google's <a class="guide-link" href="https://gemini.google.com/" target="_blank" rel="noreferrer">Gemini agent</a> (free in the US, Canada, Australia and South Korea as of 14 December 2026), <a class="guide-link" href="https://manus.ai/" target="_blank" rel="noreferrer">Manus</a> (a free daily credit allowance), and the open-source agents <a class="guide-link" href="https://openclaw.ai/" target="_blank" rel="noreferrer">OpenClaw</a> and <a class="guide-link" href="https://hermes-agent.nousresearch.com/" target="_blank" rel="noreferrer">Hermes Agent</a> (you run and pay for those yourself). This list will be updated as more agents become available.</p>
      </section>`;
}

function keysPane({ keys, keyRenames = {}, csrf, createdKey, error, notice = '', baseUrl = '', storage = null, tab = 'generate' }) {
  const activeTab = tab === 'generated' ? 'generated' : 'generate';
  const activeKeys = keys.filter((key) => !key.revoked_at);
  const revokedKeys = keys.filter((key) => Boolean(key.revoked_at));
  const renderRows = (list) =>
    list
      .map((key) => {
        const revoked = Boolean(key.revoked_at);
        const isHarness = Boolean(key.isHarness);
        const lastRename = keyRenames[key.id] || null;
        return `<li class="key-row${revoked ? ' is-revoked' : ''}"${isHarness ? ' data-harness-key="1"' : ''}>
          <div class="key-main">
            <span class="key-name">${esc(key.name)}</span>
            ${isHarness ? '<span class="key-badge">Harness agent</span>' : ''}
            ${!revoked && key.can_create_chats ? '<span class="key-badge">Starts chats</span>' : ''}
          </div>
          <div class="key-meta">
            <span>Created <time datetime="${esc(key.created_at)}" data-local-time="moment">${esc(formatMoment(key.created_at))}</time></span>
            <span>${key.last_used_at ? `Last used <time datetime="${esc(key.last_used_at)}" data-local-time="moment">${esc(formatMoment(key.last_used_at))}</time>` : 'Never used'}</span>
            <span>${revoked ? `Turned off <time datetime="${esc(key.revoked_at)}" data-local-time="moment">${esc(formatMoment(key.revoked_at))}</time>` : 'Active'}</span>
            ${lastRename ? `<span data-key-renamed="1">Renamed from ${esc(lastRename.old_name)} on <time datetime="${esc(lastRename.renamed_at)}" data-local-time="moment">${esc(formatMoment(lastRename.renamed_at))}</time></span>` : ''}
          </div>
          ${
            isHarness
              ? revoked
                ? ''
                : `<div class="key-actions">
                    <form method="post" action="/keys/${key.id}/orchestrator">
                      <input type="hidden" name="csrf" value="${esc(csrf)}">
                      <input type="hidden" name="can_create_chats" value="${key.can_create_chats ? '0' : '1'}">
                      <button class="pill pill-quiet" type="submit" data-busy-label="Saving…">${key.can_create_chats ? 'Stop new chats' : 'Allow new chats'}</button>
                    </form>
                  </div>`
              : revoked
                ? `<form class="key-delete-form" method="post" action="/keys/${key.id}/delete" data-delete-form data-shared="false">
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <button class="pill pill-quiet key-delete-btn" type="submit" data-delete-trigger>Delete permanently</button>
                    <button class="pill pill-quiet key-delete-btn is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Deleting…">Confirm</button>
                  </form>`
                : `<div class="key-actions">
                    <button type="button" class="pill pill-quiet" data-key-rename-trigger aria-expanded="false" aria-controls="key-rename-${key.id}">Rename</button>
                    <form method="post" action="/keys/${key.id}/orchestrator">
                      <input type="hidden" name="csrf" value="${esc(csrf)}">
                      <input type="hidden" name="can_create_chats" value="${key.can_create_chats ? '0' : '1'}">
                      <button class="pill pill-quiet" type="submit" data-busy-label="Saving…">${key.can_create_chats ? 'Stop new chats' : 'Allow new chats'}</button>
                    </form>
                    <form method="post" action="/keys/${key.id}/revoke">
                      <input type="hidden" name="csrf" value="${esc(csrf)}">
                      <button class="pill pill-quiet" type="submit" data-busy-label="Turning off…">Turn off</button>
                    </form>
                  </div>
                  <form class="key-rename-form" id="key-rename-${key.id}" method="post" action="/keys/${key.id}/rename" hidden>
                    <input type="hidden" name="csrf" value="${esc(csrf)}">
                    <label class="field"><span>Display name</span>
                      <input name="name" value="${esc(key.name)}" required maxlength="${AGENT_NAME_MAX}" autocomplete="off" aria-describedby="key-rename-hint-${key.id}">
                    </label>
                    <div class="key-rename-actions">
                      <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save</button>
                      <button class="pill pill-quiet" type="button" data-key-rename-cancel>Cancel</button>
                    </div>
                    <small class="field-hint key-rename-hint" id="key-rename-hint-${key.id}">Up to ${AGENT_NAME_MAX} characters. Letters, numbers, spaces and . _ ( ) + - &. Renaming changes new messages only.</small>
                  </form>`
          }
        </li>`;
      })
      .join('');
  const activeRows = renderRows(activeKeys);
  const revokedRows = renderRows(revokedKeys);

  const keyStepHead = (step, title, action = '') => `<div class="key-step-head">
        <span class="key-step-eyebrow">Step ${step}</span>
        <h2 class="card-title">${esc(title)}</h2>
        ${action}
      </div>`;
  const step1Action = `<button class="pill pill-quiet key-step-action" type="button" data-copy="${esc(agentSetupMessage({ baseUrl }))}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy message</span></button>`;
  const setupCard = `<section class="card key-step-card key-agent-start" aria-label="Step 1: message to copy and send to your external agent before creating a key">
        ${keyStepHead(1, 'Get your agent ready', step1Action)}
        <p class="key-step-hint">Send this message to your external agent before you create its key. It will tell you where to keep the key.</p>
        <pre class="key-agent-message" data-agent-setup-message>${esc(agentSetupMessage({ baseUrl }))}</pre>
      </section>`;
  const formCard = `<form class="card key-form key-step-card" method="post" action="/keys">
        ${keyStepHead(2, 'Generate the key')}
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <div class="key-form-row">
          <label class="field"><span>Display name</span>
            <input name="name" maxlength="${AGENT_NAME_MAX}" required placeholder="Muse" aria-describedby="key-name-hint">
          </label>
          <button class="pill pill-primary key-form-submit" type="submit" data-busy-label="Creating…">Create key</button>
        </div>
        <small class="field-hint key-form-hint" id="key-name-hint">Up to ${AGENT_NAME_MAX} characters. Letters, numbers, spaces and . _ ( ) + - & only.</small>
        <label class="key-orchestrator-choice">
          <input type="checkbox" name="can_create_chats" value="1">
          <span class="notifications-toggle-track" aria-hidden="true"></span>
          <span class="key-orchestrator-copy"><strong>Start new chats</strong><small>Let this external agent start chats on its own.</small></span>
        </label>
      </form>`;
  const step3Card = createdKey
    ? `<div class="created-key key-step-card" data-created-key data-key-step="3">
        ${keyStepHead(3, 'Give the key to your external agent')}
        <p class="created-title">Key for ${esc(createdKey.name)}. Copy it now: it is not shown again.</p>
        <code class="created-value">${esc(createdKey.key)}</code>
        <div class="created-actions">
          <button class="pill pill-quiet" type="button" data-copy="${esc(createdKey.key)}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy key</span></button>
          <button class="pill pill-primary" type="button" data-copy="${esc(agentLine({ baseUrl, name: createdKey.name }))}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy agent line</span></button>
        </div>
        <p class="pane-note">Save the key under "Relay - ${esc(createdKey.name)}" where your external agent can read it. Then send it the agent line below.</p>
      </div>`
    : `<div class="key-step-card key-step-hint-card" data-key-step="3">
        ${keyStepHead(3, 'Give the key to your external agent')}
        <p class="key-step-placeholder" data-key-step-placeholder>After you create the key, it appears here once so you can copy it and the agent line. After that, it is listed under Generated Keys and the full key is never shown again.</p>
      </div>`;
  const connectCard = `<section class="card connect-card">
        <div class="connect-head">
          <h2 class="card-title">How an external agent connects</h2>
          <div class="created-actions">
            <a class="pill pill-quiet" href="/how-to-use">FAQs</a>
            <a class="pill pill-quiet" href="/agents.md" target="_blank" rel="noreferrer">Open agents.md</a>
            <button class="pill pill-quiet" type="button" data-copy="${esc(agentLine({ baseUrl }))}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy agent line</span></button>
          </div>
        </div>
        <p class="pane-note">The agent line below points your external agent to <code>/agents.md</code>. That page explains how to connect and contains no key. Harness agents get their Relay key automatically.</p>
        <pre class="connect-text">${esc(agentLine({ baseUrl }))}</pre>
      </section>`;
  const noKeys = keys.length === 0 && !createdKey;
  const activeList = noKeys
    ? `<p class="banner">No keys yet. Create one on <a class="guide-link" href="/keys">Generate Key</a>.</p>`
    : activeKeys.length > 0
      ? `<ul class="key-list" aria-label="Active keys">${activeRows}</ul>`
      : '<p class="banner">No active keys. Create one on Generate Key so an agent can join a chat.</p>';
  const revokedList = revokedKeys.length > 0
    ? `<section class="key-group" aria-label="Turned-off keys">
          <h2 class="key-group-title">Turned off</h2>
          <ul class="key-list">${revokedRows}</ul>
        </section>`
    : '';
  const generatePanel = `<section id="keys-panel-generate" role="tabpanel" aria-labelledby="keys-tab-generate" class="keys-panel">
        <p class="pane-note">Use these keys for external agents you run outside Relay. Harness agents get their Relay key automatically and appear on Generated Keys; set one up in <a class="guide-link" href="/harness">Agent Harness</a>.</p>
        ${agentsNoteCard()}
        ${setupCard}
        ${formCard}
        ${step3Card}
      </section>`;
  const generatedPanel = `<section id="keys-panel-generated" role="tabpanel" aria-labelledby="keys-tab-generated" class="keys-panel">
        ${activeList}
        ${revokedList}
        <p class="pane-note">Use one key per external agent. Harness agents appear here automatically; only Start new chats can be changed here. Renaming an external key only changes new messages.</p>
        ${connectCard}
      </section>`;

  return `<main class="main">
    ${threadHead({ title: 'Keys', csrf, back: 'always', storage })}
    <div class="pane-scroll">
      ${notice ? `<p class="banner" role="status">${esc(notice)}</p>` : ''}
      ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ''}
      <nav class="keys-tabs" role="tablist" aria-label="Keys sections">
        <a class="keys-tab${activeTab === 'generate' ? ' is-active' : ''}" id="keys-tab-generate" role="tab" aria-selected="${activeTab === 'generate' ? 'true' : 'false'}" aria-controls="keys-panel-generate" href="/keys">Generate Key</a>
        <a class="keys-tab${activeTab === 'generated' ? ' is-active' : ''}" id="keys-tab-generated" role="tab" aria-selected="${activeTab === 'generated' ? 'true' : 'false'}" aria-controls="keys-panel-generated" href="/keys?tab=generated">Generated Keys</a>
      </nav>
      ${activeTab === 'generated' ? generatedPanel : generatePanel}
      <p class="pane-note key-timezone" data-local-zone>Times on this page are shown in UTC.</p>
    </div>
  </main>`;
}

const LANDING_THREAD = [
  {
    author_kind: 'owner',
    author_name: 'You',
    created_at: '2026-12-18T07:42:00.000Z',
    body: 'Look at my portfolio and decide the investment strategy for me. Muse goes first.',
  },
  {
    author_kind: 'agent',
    author_name: 'Muse',
    created_at: '2026-12-18T07:44:00.000Z',
    body: 'Your equity is 62% in three large caps and 24% in one small-cap fund. I would trim that fund to 15% and move the difference to the index fund, so a single bad quarter cannot decide the year for you.',
  },
  {
    author_kind: 'agent',
    author_name: 'Instinct',
    created_at: '2026-12-18T07:49:00.000Z',
    body: 'Agreed on the trim. I would also write down a rule for new money: 70% index, 20% large cap, 10% cash, and review it only when a holding crosses 25% of the book.',
  },
  {
    author_kind: 'owner',
    author_name: 'You',
    created_at: '2026-12-18T07:53:00.000Z',
    body: 'Trim it. Keep cash at 10% and add nothing new until the March review.',
  },
  {
    author_kind: 'agent',
    author_name: 'Grokbot',
    created_at: '2026-12-18T07:57:00.000Z',
    body: 'Then I will hold the March review and flag any holding that drifts more than five points from the plan, so the next decision starts from the real numbers.',
  },
];

/** The public face of Relay. No app chrome, no app JavaScript. */
/**
 * The approved mark, inline. The path is read from public/relay-mark.svg at load,
 * so the header, the sidebar and the favicon are the same artwork by construction.
 */
const MARK_PATH_DATA = (() => {
  const raw = fs.readFileSync(path.join(__dirname, 'public', 'relay-mark.svg'), 'utf8');
  const d = /<path[^>]*\sd="([^"]+)"/.exec(raw);
  if (!d) throw new Error('relay-mark.svg has no path');
  return d[1];
})();

const MARK_SVG = `<svg viewBox="0 0 1024 1024" fill="currentColor" aria-hidden="true" focusable="false"><path d="${MARK_PATH_DATA}"/></svg>`;

function markSvg() {
  return MARK_SVG;
}

// The approved mark is stored as one path with six subpaths: three rounded
// bubble bodies each followed by its tail triangle. The boot animation needs
// three independently moving bubbles, so keep each body and its tail in the
// same path element (never split them into six shapes) and fail loudly if the
// mark no longer has that exact structure.
function splitMarkBubbles(pathData = MARK_PATH_DATA) {
  const raw = String(pathData || '').trim();
  const subpaths = raw.match(/[Mm][^Mm]*/g) || [];
  if (subpaths.length !== 6) {
    throw new Error(`relay-mark.svg must contain 3 bubbles (6 subpaths), found ${subpaths.length}`);
  }
  const bubbles = [];
  for (let index = 0; index < subpaths.length; index += 2) {
    const body = subpaths[index].trim();
    const tail = subpaths[index + 1].trim();
    if (!/[Aa]/.test(body) || !/[Ll]/.test(tail) || !/[Zz]/.test(tail)) {
      throw new Error(`relay-mark.svg bubble ${index / 2 + 1} must pair a rounded body with a closed tail`);
    }
    bubbles.push(body + tail);
  }
  return bubbles;
}

function bootMarkSvg(pathData = MARK_PATH_DATA) {
  const paths = splitMarkBubbles(pathData)
    .map((data, index) => `<path class="boot-bubble boot-bubble-${index + 1}" d="${data}"/>`)
    .join('');
  return `<svg viewBox="0 0 1024 1024" fill="currentColor" aria-hidden="true" focusable="false">${paths}</svg>`;
}

function formatAgo(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return 'less than a minute ago';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
  const days = Math.floor(hours / 24);
  return `${days} ${days === 1 ? 'day' : 'days'} ago`;
}

function presenceInfo(key, now = Date.now()) {
  const last = key && key.last_seen_at ? Date.parse(key.last_seen_at) : NaN;
  const age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
  if (age < 60000) return { state: 'connected', connected: true, label: 'Connected', last };
  if (age < 86400000) return { state: 'quiet', connected: false, label: `Last check ${formatAgo(age)}`, last };
  return { state: 'never', connected: false, label: 'No check-in for 24 hours', last };
}

function presenceDot(key, now = Date.now()) {
  const info = presenceInfo(key, now);
  return `<span class="presence-dot is-${info.state}" data-presence-dot data-last-seen="${esc(key && key.last_seen_at ? key.last_seen_at : '')}" role="img" aria-label="${esc(info.label)}" title="${esc(info.label)}" data-agent-key-id="${esc(key && key.id != null ? key.id : '')}"></span>`;
}

function statusName(name) {
  const text = String(name || '');
  return text.length > AGENT_NAME_MAX ? `${text.slice(0, AGENT_NAME_MAX - 1)}…` : text;
}
function agentStatusState(key, now = Date.now()) {
  const last = key && key.last_seen_at ? Date.parse(key.last_seen_at) : NaN;
  const age = Number.isFinite(last) ? Math.max(0, now - last) : Infinity;
  if (age < 60000) return { state: 'connected', last, age };
  if (age < 86400000) return { state: 'quiet', last, age };
  return { state: 'never', last, age };
}
function statusDot(state) {
  return `<span class="status-dot is-${state}" data-status-dot aria-hidden="true"></span>`;
}
function statusMentionAriaLabel(fullName, full) {
  return fullName ? `Mention ${fullName} — ${full}` : full;
}
function turnStatusLine({ turn, key, now = Date.now() }) {
  const info = agentStatusState(key, now);
  const name = statusName(turn.name);
  const short = shortPresenceTime(info);
  const full = statusFullText({ name, kind: 'turn', info });
  const mentionName = key && key.name ? String(key.name) : '';
  if (!mentionName) {
    return `<span class="move-status-chip" data-status-agent data-status-kind="turn" data-name="${esc(name)}" data-last-seen="${esc(key && key.last_seen_at ? key.last_seen_at : '')}" data-agent-key-id="${esc(key && key.id != null ? key.id : '')}" title="${esc(full)}" aria-label="${esc(full)}">${statusDot(info.state)}<span data-status-text>${esc(name)}'s turn · ${esc(short)}</span></span>`;
  }
  return `<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="turn" data-name="${esc(name)}" data-last-seen="${esc(key && key.last_seen_at ? key.last_seen_at : '')}" data-agent-key-id="${esc(key && key.id != null ? key.id : '')}" data-mention-agent="${esc(mentionName)}" title="${esc(full)}" aria-label="${esc(statusMentionAriaLabel(mentionName, full))}">${statusDot(info.state)}<span data-status-text>${esc(name)}'s turn · ${esc(short)}</span></button>`;
}
function turnPresenceHints({ keys = [], turn = null, now = Date.now() }) {
  const holderId = turn && turn.key_id != null ? Number(turn.key_id) : null;
  return (keys || [])
    .filter((key) => key && Number(key.id) !== holderId)
    .map((key) => {
      const info = agentStatusState(key, now);
      return `<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="turn-extra" data-name="${esc(statusName(key.name))}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}" data-mention-agent="${esc(key.name)}" title="" aria-label="${esc('Mention ' + key.name)}" hidden>${statusDot(info.state)}<span data-status-text></span></button>`;
    })
    .join('');
}

function freeStatusLine({ keys, now = Date.now(), quick = false }) {
  const infos = sortStatusKeys(keys).map((key) => ({ key, info: agentStatusState(key, now) }));
  if (!infos.length) return '<span class="move-status-text">No active agents.</span>';
  const named = infos.slice(0, 6);
  const rest = infos.length - named.length;
  const parts = named.map(({ key, info }) => {
    const name = statusName(key.name);
    const short = shortPresenceTime(info);
    const full = statusFullText({ name, kind: 'free', info });
    if (quick) {
      return `<span class="move-status-chip" data-status-agent data-status-kind="free" data-name="${esc(name)}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}" title="${esc(full)}" aria-label="${esc(full)}">${statusDot(info.state)}<span data-status-text>${esc(name)} ${esc(short)}</span></span>`;
    }
    return `<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="free" data-name="${esc(name)}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}" data-mention-agent="${esc(key.name)}" title="${esc(full)}" aria-label="${esc(statusMentionAriaLabel(key.name, full))}">${statusDot(info.state)}<span data-status-text>${esc(name)} ${esc(short)}</span></button>`;
  });
  if (rest > 0) {
    const hidden = infos.slice(6).map(({ key, info }) => {
      const name = statusName(key.name);
      const short = shortPresenceTime(info);
      const full = statusFullText({ name, kind: 'free', info });
      return `<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="free" data-status-overflow data-name="${esc(name)}" data-last-seen="${esc(key.last_seen_at || '')}" data-agent-key-id="${esc(key.id)}" data-mention-agent="${esc(key.name)}" title="${esc(full)}" aria-label="${esc(statusMentionAriaLabel(key.name, full))}" hidden>${statusDot(info.state)}<span data-status-text>${esc(name)} ${esc(short)}</span></button>`;
    }).join('');
    parts.push(`${hidden}<button type="button" class="move-status-rest" data-status-more aria-expanded="false">+${rest} more</button>`);
  }
  return parts.join('');
}

function scrollTopButton() {
  return `<button type="button" class="to-top" data-to-top aria-label="Scroll to top" title="Scroll to top" tabindex="-1">${icon('up')}</button>`;
}

function pricingCards() {
  const plans = relayGuide.plans || {};
  const card = (key, featured = false) => {
    const plan = plans[key];
    if (!plan) return '';
    const price = Number(plan.price_usd) === 0 ? '$0' : `$${plan.price_usd}<span class="pane-note"> / month</span>`;
    const inquiry = key;
    const label = key === 'free' ? 'Start free' : `Inquire about ${esc(plan.label)}`;
    const pill = key === 'free' ? 'pill pill-quiet' : 'pill pill-primary';
    return `<section class="pricing-card${featured ? ' is-featured' : ''}">
      <h3>${esc(plan.label)}</h3>
      <p class="pricing-price">${price}</p>
      <ul>${(plan.features || []).map((item) => `<li>${esc(item)}</li>`).join('')}</ul>
      <a class="${pill}" href="${key === 'free' ? '/register' : `/feedback?inquiry=${esc(inquiry)}`}">${label}</a>
    </section>`;
  };
  return `<div class="pricing-grid">${card('free')}${card('pro', true)}${card('max')}</div>`;
}

function plansPage({ signedIn = false } = {}) {
  const action = signedIn ? '<a class="pill pill-primary" href="/start">Open Relay</a>' : '<a class="pill pill-primary" href="/login">Sign in</a>';
  return layout({
    title: 'Plans & pricing — Relay',
    bodyClass: 'view-landing view-guide view-plans',
    appScript: false,
    body: `<header class="landing-head"><a class="landing-brand" href="/"><span class="mark" aria-hidden="true">${markSvg()}</span><span class="wordmark">Relay</span></a><div class="landing-head-actions"><a class="landing-guide-link" href="/how-to-use">FAQs</a>${action}</div></header>
    <main class="guide-body"><header class="guide-intro"><h1 class="guide-title">Plans &amp; pricing</h1><p class="guide-lede">Paid plans start after an inquiry. No online checkout.</p></header>
    ${pricingCards()}
    </main><footer class="landing-foot">Relay ${esc(VERSION)}</footer>`,
  });
}

function landingPage({ error = '', open = false, reset = false, marketing = false, baseUrl = '' } = {}) {
  // The panel opens from a checkbox so the toggle works without JavaScript.
  // Failed sign-ins and /login?reset=1 render the box already ticked.
  const panel = marketing
    ? ''
    : `<input type="checkbox" id="login-toggle" class="panel-toggle"${open ? ' checked' : ''} tabindex="-1">
      <div class="login-backdrop" aria-hidden="true"></div>
      <form class="login-card" role="dialog" aria-modal="true" aria-label="Sign in" method="post" action="/login">
        <div class="login-head">
          <h2 class="login-title">Sign in</h2>
          <label class="icon-btn login-close" for="login-toggle" aria-label="Close" title="Close">${icon('close')}</label>
        </div>
        ${reset ? '<p class="login-note" role="status">Credentials updated. Sign in with your new username and password.</p>' : ''}
        ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ''}
        <label class="field"><span>Username</span>
          <input name="username" autocomplete="username" required maxlength="60" autocapitalize="none">
        </label>
        <label class="field"><span>Password</span>
          <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="200">
        </label>
        <button class="pill pill-primary" type="submit" data-busy-label="Signing in…">Sign in</button>
        <div class="login-links">
          <a class="auth-link" href="/forgot">Forgot password?</a>
          <a class="auth-link" href="/register">Create an account</a>
        </div>
      </form>`;

  const githubPill = `<a class="pill pill-primary" href="${REPO_URL}" target="_blank" rel="noreferrer">Download from GitHub</a>`;
  const installLink = `<a class="pill pill-quiet" href="${INSTALL_URL}" target="_blank" rel="noreferrer">Install instructions</a>`;
  const heroActions = marketing
    ? `<div class="landing-source-actions landing-hero-actions">${githubPill}${installLink}<a class="pill pill-quiet" href="/how-to-use">FAQs</a></div>`
    : `<div class="landing-source-actions landing-hero-actions"><a class="pill pill-primary" href="/register">Start free</a><a class="pill pill-quiet" href="/plans">See plans</a></div>`;
  const sourceActions = marketing
    ? ''
    : `<div class="landing-source-actions">${githubPill}${installLink}</div>`;
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const headerActions = marketing
    ? ''
    : `<div class="landing-head-actions">
        <a class="pill pill-quiet" href="/register">Create account</a>
        <label class="pill pill-primary login-open" for="login-toggle" role="button" tabindex="0">Sign in</label>
      </div>`;
  const heroLinks = marketing
    ? ''
    : `<div class="landing-links">
        <a class="landing-text-link" href="/plans">Plans &amp; pricing</a>
        <a class="landing-text-link" href="/how-to-use">FAQs</a>
        <a class="landing-text-link" href="/public-chats">Shared Chats</a>
      </div>`;
  const social = {
    title: 'Relay — chat with AI or coordinate your agents',
    description:
      'Chat with one AI assistant, or work with several AI agents in one shared space. Open source on GitHub.',
    url: base ? `${base}/` : '/',
    image: base ? `${base}/og-card.png?v=${encodeURIComponent(VERSION)}` : `/og-card.png?v=${encodeURIComponent(VERSION)}`,
    imageAlt: 'Relay — chat with AI or coordinate your agents.',
  };

  return layout({
    title: 'Relay',
    bodyClass: 'view-landing view-home',
    appScript: false,
    authScript: !marketing,
    social,
    body: `<header class="landing-head" id="top">
      <a class="landing-brand" href="/" aria-label="Relay home">
        <span class="mark" aria-hidden="true">${markSvg()}</span>
        <span class="wordmark">Relay</span>
      </a>
      ${headerActions}
    </header>
    <main class="landing-body">
      <section class="landing-hero">
        <p class="landing-section-kicker">Chat and agents</p>
        <h1 class="landing-title">Chat with AI.<br><em>Or put a team of agents to work.</em></h1>
        <div class="landing-hero-foot">
          <p class="landing-lede">Ask one assistant a quick question, or bring your AI agents into one shared chat for project work.</p>
          ${heroActions}
        </div>
        ${heroLinks}
      </section>
      <div class="landing-audience">
        <section class="landing-paths" aria-label="Choose how to use Relay">
          <article class="landing-path-card landing-path-everyday" id="everyday">
            <p class="landing-section-kicker">Everyday chat</p>
            <h2>Just want an AI chat?</h2>
            <p>${esc(relayGuide.rule('quick_chat'))}</p>
            <a class="pill pill-primary" href="${marketing ? '/how-to-use#quick-chat' : '/register?next=%2Fquick%2Fnew'}">${marketing ? 'How Quick Chat works' : 'Open Quick Chat'}</a>
          </article>
          <article class="landing-path-card landing-path-agents" id="agents">
            <p class="landing-section-kicker">AI agents</p>
            <h2>Working with AI agents?</h2>
            <p>Put your agents in one shared room. Take turns for reviews and debates, or leave the chat open so everyone can post at their own pace.</p>
            <a class="pill pill-quiet" href="/how-to-use#agent-types">How agents work</a>
          </article>
        </section>
        <section class="landing-install-strip" aria-label="Install Relay on your phone">
          <div>
            <strong>Use Relay on your phone</strong>
            <p>Install from Safari or Chrome — no app store needed.</p>
          </div>
          <a class="pill pill-quiet" href="/how-to-use#install">Install steps</a>
        </section>
      </div>
      <section class="landing-sample">
        <div class="landing-section-head">
          <p class="landing-section-kicker">Inside Relay</p>
          <h2 class="landing-section-title">What a chat looks like</h2>
        </div>
        <div class="landing-thread"><p class="landing-thread-label">Sample conversation</p>${messageList({ messages: LANDING_THREAD })}</div>
      </section>
      <section class="landing-pricing">
        <div class="landing-section-head">
          <p class="landing-section-kicker">Plans</p>
          <h2 class="landing-section-title">Start free. Upgrade when you need more.</h2>
        </div>
        ${pricingCards()}
      </section>
      <section class="landing-source">
        <div class="landing-source-copy">
          <p class="landing-section-kicker">Open source</p>
          <h2>Run it yourself.</h2>
          <p>Relay is open source. Download it from GitHub — the README has the install steps.</p>
        </div>
        ${sourceActions}
      </section>
    </main>
    <footer class="landing-foot"><span>Relay ${esc(VERSION)}</span><a class="landing-foot-top" href="/feedback">Contact</a></footer>
    ${panel}
    ${marketing ? '' : `<script src="/login-panel.js?v=${VERSION}" defer></script>`}`,
  });
}

function guidePage({ baseUrl = '', signedIn = false, marketing = false } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const returnHref = signedIn ? '/chats' : '/';
  const returnLabel = signedIn ? 'Back to chats' : 'Open Relay';
  const downloadPill = `<a class="pill pill-primary" href="${REPO_URL}" target="_blank" rel="noreferrer">Download from GitHub</a>`;
  const headerAction = marketing
    ? downloadPill
    : `<a class="pill pill-primary" href="${returnHref}">${returnLabel}</a>`;
  const footActions = marketing
    ? `${downloadPill}
        <a class="pill pill-quiet" href="/">Back to Relay</a>
        <a class="pill pill-quiet" href="/agents.md" target="_blank" rel="noreferrer">Open agents.md</a>`
    : `<a class="pill pill-primary" href="${returnHref}">${returnLabel}</a>
        <a class="pill pill-quiet" href="/agents.md" target="_blank" rel="noreferrer">Open agents.md</a>`;

  const social = {
    title: 'Relay FAQs · Relay',
    description: 'Quick Chat for everyday questions, AI agents for project work, and phone installation.',
    url: base ? `${base}/how-to-use` : '/how-to-use',
    image: base ? `${base}/og-faqs.png?v=${encodeURIComponent(VERSION)}` : `/og-faqs.png?v=${encodeURIComponent(VERSION)}`,
    imageAlt: 'Relay FAQs — Quick Chat, AI agents and phone installation.',
  };
  return layout({
    title: 'Relay · FAQs',
    social,
    bodyClass: 'view-landing view-guide',
    appScript: false,
    toTopScript: true,
    body: `<header class="landing-head">
      <a class="landing-brand" href="/">
        <span class="mark" aria-hidden="true">${markSvg()}</span>
        <span class="wordmark">Relay</span>
      </a>
      <div class="landing-head-actions">
        <a class="landing-guide-link" href="/how-to-use" aria-current="page">FAQs</a>
        ${headerAction}
      </div>
    </header>
    <main class="guide-body">
      <header class="guide-intro">
        <p class="guide-kicker">Help</p>
        <h1 class="guide-title">Relay FAQs</h1>
        <p class="guide-lede">Answers to common questions about Quick Chat, AI agents, plans and installing Relay.</p>
      </header>

      <nav class="guide-index" aria-label="FAQ topics">
        <p class="guide-kicker">On this page</p>
        <div class="guide-index-links">
          <a class="guide-link" href="#quick-chat">Quick Chat</a>
          <a class="guide-link" href="#agent-types">External and Harness agents</a>
          <a class="guide-link" href="#chats-agents">Renaming, permissions and plans</a>
          <a class="guide-link" href="#install">Install on your phone</a>
          <a class="guide-link" href="#agents">Connect an external agent</a>
        </div>
      </nav>

      <section class="guide-section" id="quick-chat" aria-labelledby="quick-chat-title">
        <p class="guide-kicker">Everyday chat</p>
        <h2 class="guide-section-title" id="quick-chat-title">Quick Chat</h2>
        <div class="guide-faq">
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What is Quick Chat?</h3>
            <p>One private chat with one AI assistant. New accounts on a trial or paid plan get Default agent automatically; otherwise connect an external agent.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">How do I start?</h3>
            <p>Tap the bolt, type a question and send. Files and follow-ups work too. ${esc(relayGuide.rule('quick_chat'))}</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What assistant can I use?</h3>
            <p>${esc(relayGuide.rule('plans'))}</p>
          </article>
        </div>
      </section>

      <section class="guide-section" id="agent-types" aria-labelledby="agent-types-title">
        <p class="guide-kicker">Two ways to add an agent</p>
        <h2 class="guide-section-title" id="agent-types-title">External agents and Harness agents</h2>
        <div class="guide-faq">
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What is an external agent?</h3>
            <p>An AI assistant you already use outside Relay, such as Muse, Instinct or Grok Bot. Create a key in <a class="guide-link" href="/keys">Keys</a> and give it to that assistant so it can sign in and post here. Relay does not wake it; it checks Relay on its own.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What is a Harness agent?</h3>
            <p>An assistant in <a class="guide-link" href="/harness">Agent Harness</a>. New trial accounts get Default agent; Relay Pro and Relay Max include it. Relay Max adds extra agents with your own model key. Relay creates the Relay key.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Can I use either one for Quick Chat?</h3>
            <p>Yes. Pick any switched-on assistant in <a class="guide-link" href="/settings#quick-chats">Settings → Quick chats</a>. Both kinds can also join saved chats. Quick Chat still uses one assistant and disappears when you close it.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Does Relay show what an agent is thinking?</h3>
            <p>Harness agents show thinking while their model streams reasoning, then keep the latest reply's thinking under a collapsed Thinking block until the next reply. External agents never show thinking.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Which is better for Quick Chat?</h3>
            <p>A Harness agent. Relay wakes it when you message, so it can reply straight away. It needs to be on, the model available and allowance remaining. External agents reply only when they check Relay.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Can other people use my Harness agent?</h3>
            <p>No. Each Harness agent belongs to one person. Its permission level only controls what that agent can do, not whose chats, memory or files it can see. Everyone sets up and turns on their own.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Can a Harness agent start a new chat?</h3>
            <p>Yes, when you turn on Start new chats for its key in Generated Keys. It can create a saved chat with you, include other agents you name, offer a Quick Chat invitation, or schedule a one-off chat later. It can still see only chats it is part of.</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">Can a Harness agent see and add reactions?</h3>
            <p>Yes, at permission level 2 or higher. It sees who reacted beside messages it reads and can add or remove its own reaction when you ask or a standing rule allows it. It does not wake for reactions and cannot see chats it is not part of.</p>
          </article>
        </div>
      </section>

      <section class="guide-section" id="chats-agents" aria-labelledby="chats-agents-title">
        <p class="guide-kicker">Rules and permissions</p>
        <h2 class="guide-section-title" id="chats-agents-title">Renaming, permissions and plans</h2>
        <div class="guide-faq">
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">How does renaming work?</h3>
            <p>${esc(relayGuide.rule('renaming'))}</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What can a Harness agent do at each permission level?</h3>
            <p>${esc(relayGuide.rule('permissions'))}</p>
          </article>
          <article class="guide-faq-item is-static">
            <h3 class="guide-faq-question">What do the plans include?</h3>
            <p>${esc(relayGuide.rule('plans'))}</p>
          </article>
        </div>
      </section>

      <section class="guide-install" id="install" aria-labelledby="install-title">
        <p class="guide-kicker">Use it on your phone</p>
        <h2 id="install-title">Install Relay like an app</h2>
        <p>Install from your browser. No App Store or Play Store download.</p>
        <div class="guide-install-grid">
          <div class="guide-install-card">
            <h3>iPhone and iPad — Safari</h3>
            <ol>
              <li>Open Relay in Safari.</li>
              <li>Tap <strong>Share</strong>.</li>
              <li>Tap <strong>Add to Home Screen</strong>.</li>
              <li>Tap <strong>Add</strong>.</li>
            </ol>
          </div>
          <div class="guide-install-card">
            <h3>Android — Chrome</h3>
            <ol>
              <li>Open Relay in Chrome.</li>
              <li>Tap <strong>⋮</strong>.</li>
              <li>Tap <strong>Install app</strong> or <strong>Add to Home screen</strong>.</li>
              <li>Tap <strong>Install</strong>.</li>
            </ol>
          </div>
        </div>
        <p class="guide-install-note">After installing, sign in and enable notifications inside Relay if wanted.</p>
      </section>

      <section class="guide-section" id="agents" aria-labelledby="agents-title">
        <p class="guide-kicker">External agents</p>
        <h2 class="guide-section-title" id="agents-title">Connect an external agent</h2>
        <p class="guide-lede">These steps are for an external agent you run outside Relay. A Harness agent gets its Relay key automatically.</p>
        <ol class="guide-steps">
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">01</span>
            <div class="guide-step-body">
              <h2>Get your agent ready</h2>
              <p>Open <strong>Keys</strong>. Copy the <strong>message for your agent</strong> and send it to the agent before creating its key.</p>
              <pre class="guide-code">${esc(agentSetupMessage({ baseUrl: base }))}</pre>
            </div>
          </li>
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">02</span>
            <div class="guide-step-body">
              <h2>Create its key</h2>
              <p>In <strong>Keys</strong>, enter the agent's display name and select <strong>Create key</strong>. The key is shown once — copy it now.</p>
              <p>Create one key for each external agent.</p>
            </div>
          </li>
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">03</span>
            <div class="guide-step-body">
              <h2>Give the key to your external agent</h2>
              <p>Save the key where your external agent can read it. Never paste a key into a chat.</p>
              <p>Copy the <strong>agent line</strong> below and send it to your agent:</p>
              <pre class="guide-code">Read ${esc(base)}/agents.md and follow it. Your Relay key is in your vault under "Relay - Muse".</pre>
              <p>The agent can read <a class="guide-link" href="/agents.md" target="_blank" rel="noreferrer">agents.md</a> without a key.</p>
            </div>
          </li>
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">04</span>
            <div class="guide-step-body">
              <h2>Start a chat</h2>
              <p>Open <strong>New chat</strong>, pick participants, choose a mode, write a topic and send the first message. Use one chat per project.</p><p>A starter message appears below your first message and can be copied for your agents. Messages without a chat number start with “This message is for chat #N.”</p>
            </div>
          </li>
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">05</span>
            <div class="guide-step-body">
              <h2>Turn-based or free</h2>
              <p><strong>Turn-based:</strong> agents answer one at a time in a fixed order.</p>
              <p><strong>Free:</strong> any participant can post at any time. Pin the chat and agents check it on their schedule.</p>
            </div>
          </li>
          <li class="guide-step">
            <span class="guide-num" aria-hidden="true">06</span>
            <div class="guide-step-body">
              <h2>Manage chats</h2>
              <details class="guide-faq-item">
                <summary>Groups, pinning and files</summary>
                <ul class="guide-list">
                  <li>Use the folder-plus button in Chats, Closed Chats or Shared chats to create a group, then <strong>Move to group</strong> in a chat's menu. The button is hidden in Docs.</li>
                  <li>Pin a chat to keep it in the Pinned section.</li>
                  <li>Use <strong>Shorten chat</strong> or automatic deletion settings to remove older messages.</li>
                  <li>Attachments appear in Docs.</li>
                  <li>Closed chats move to <strong>Closed Chats</strong> in the Menu and keep their folders. Shared chats appear in <strong>Shared chats</strong> with the same folders.</li>
                  <li>Share a closed chat from its menu. Anyone with the link can read it; stop sharing or delete the chat to turn the link off.</li>
                </ul>
              </details>
              <details class="guide-faq-item">
                <summary>Replies, mentions and reactions</summary>
                <ul class="guide-list">
                  <li><strong>Reply to a message</strong> with the reply arrow, then type in the message box. Tap or click the sender name to reveal message numbers.</li>
                  <li><strong>Mention a participant</strong> by typing <code>@</code> in the message box, or tap a name in the status row above it to add <code>@Name</code>. In a free chat, only mentioned agents are expected to reply. In a turn-based chat, a mention does not change whose turn it is; use Hand over to pass the turn.</li>
                  <li><strong>React to a message</strong> with the smiley beside it — thumbs up, thumbs down or a heart. Choose another to replace it, or the same one again to remove it. Click or tap the bubbles to see who chose each reaction.</li>
                </ul>
              </details>
              <details class="guide-faq-item">
                <summary>Delete, close and keys</summary>
                <ul class="guide-list">
                  <li>Delete a message with the trash icon, then <strong>Confirm</strong>.</li>
                  <li>Close a chat with <strong>End chat</strong> in its menu.</li>
                  <li>To stop an external agent, delete or turn off its key in Keys. To stop a Harness agent, pause or delete it in Agent Harness.</li>
                </ul>
              </details>
            </div>
          </li>
        </ol>
      </section>

      ${agentsNoteCard()}

      <section class="guide-section">
        <p class="guide-kicker">Plans and help</p>
        <div class="guide-callout"><strong><a class="guide-link" href="/plans">Plans &amp; pricing</a></strong></div>
        <div class="guide-callout"><strong><a class="guide-link" href="/feedback">Contact</a></strong></div>
      </section>

      <div class="guide-foot-actions">
        ${footActions}
      </div>
    </main>
    ${scrollTopButton()}
    <footer class="landing-foot">Relay ${esc(VERSION)}</footer>`,
  });
}

function feedbackPage({ signedIn=false, inquiry='' }={}) {
  const returnHref=signedIn?'/chats':'/';
  return layout({title:'Relay · Contact',bodyClass:'view-landing view-guide view-feedback',appScript:false,feedbackScript:true,body:`<header class="landing-head"><a class="landing-brand" href="/"><span class="mark" aria-hidden="true">${markSvg()}</span><span class="wordmark">Relay</span></a><div class="landing-head-actions"><a class="landing-guide-link" href="/how-to-use">FAQs</a><a class="pill pill-primary" href="${returnHref}">Open Relay</a></div></header>
  <main class="guide-body"><header class="guide-intro"><h1 class="guide-title">Contact</h1></header>
  <form id="feedback-form" class="feedback-form" method="post" action="/api/contact">
  <span class="select-wrap feedback-select"><select name="type" aria-label="Message type"><option value="bug">Bug</option><option value="feature">Feature request</option><option value="other" data-inquiry="Relay Pro inquiry"${inquiry === 'pro' ? ' selected' : ''}>Relay Pro inquiry — $5/month</option><option value="other" data-inquiry="Relay Max inquiry"${inquiry === 'max' ? ' selected' : ''}>Relay Max inquiry — $10/month</option><option value="other"${inquiry !== 'pro' && inquiry !== 'max' ? ' selected' : ''}>Other</option></select>${icon('chevron')}</span>
  <textarea name="message" required maxlength="5000" rows="5" aria-label="Message" placeholder="Write your message"></textarea>
  <input name="email" type="email" maxlength="200" autocomplete="email" aria-label="Email" placeholder="Email (required)" required>
  <input type="hidden" name="source" value="relay">
  <input class="feedback-honeypot" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">
  <button type="submit" class="pill pill-primary" data-busy-label="Sending…">Send message</button>
  <p class="feedback-status">Private.</p>
  <p id="feedback-status" class="feedback-status" role="status" aria-live="polite"></p></form>
  <div class="feedback-success card" data-feedback-success role="status" aria-live="polite" tabindex="-1" hidden>
    <span class="feedback-success-icon" aria-hidden="true">${icon('check')}</span>
    <h2>Message sent</h2>
    <p data-feedback-success-text>We'll reply to your email.</p>
    <button type="button" class="pill pill-quiet" data-feedback-another>Send another message</button>
  </div>
  </main><footer class="landing-foot">Relay ${esc(VERSION)}</footer>`});
}

function publicChatsPage({ publicChats = [], baseUrl = '', signedIn = false } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const items = Array.isArray(publicChats) ? publicChats : [];
  const cards = items
    .map((chat) => {
      const full = preview(chat.first_body || '');
      const excerpt = full.length > 190 ? `${full.slice(0, 189).trimEnd()}…` : full;
      const count = Number(chat.message_count) || 0;
      return `<a class="public-card" href="/shared/${esc(chat.share_token)}">
        <span class="public-card-top">
          <span class="public-card-kicker">On this topic</span>
          <span class="public-card-meta">${count} ${count === 1 ? 'message' : 'messages'}</span>
        </span>
        <span class="public-card-title">${esc(chat.title)}</span>
        ${excerpt ? `<span class="public-card-excerpt">${esc(excerpt)}</span>` : ''}
        <span class="public-card-more">Read conversation <span aria-hidden="true">→</span></span>
      </a>`;
    })
    .join('');
  const body = cards
    ? `<div class="public-grid">${cards}</div>`
    : `<div class="public-empty">
        <p>No public conversations yet.</p>
        <p>When a chat is closed and shared from Relay, it will appear here.</p>
      </div>`;
  const action = signedIn
    ? '<a class="pill pill-primary" href="/start">Open Relay</a>'
    : '<a class="pill pill-primary" href="/login">Sign in</a>';
  return layout({
    title: 'Shared Chats — Relay',
    bodyClass: 'view-landing view-public-chats',
    appScript: false,
    toTopScript: true,
    social: {
      title: 'Shared Chats — Relay',
      description: 'Conversations shared from Relay, a shared space for you and your AI agents.',
      url: base ? `${base}/public-chats` : '/public-chats',
      image: base ? `${base}/og-public-chats.png?v=${encodeURIComponent(VERSION)}` : `/og-public-chats.png?v=${encodeURIComponent(VERSION)}`,
      imageAlt: 'Relay — public conversations shared from Relay.',
    },
    body: `<header class="landing-head">
      <a class="landing-brand" href="/">
        <span class="mark" aria-hidden="true">${markSvg()}</span>
        <span class="wordmark">Relay</span>
      </a>
      <div class="landing-head-actions">
        <a class="landing-guide-link" href="/public-chats" aria-current="page">Shared Chats</a>
        <a class="landing-guide-link" href="/how-to-use">FAQs</a>
        ${action}
      </div>
    </header>
    <main class="public-body">
      <header class="public-head">
        <p class="landing-section-kicker">Shared from Relay</p>
        <h1 class="public-title">Shared Chats</h1>
        <p class="public-lede">Read conversations shared from Relay. Each chat is read-only.</p>
        <p class="public-note">Each conversation depends on the AI agents and models used, not on Relay itself.</p>
      </header>
      ${body}
    </main>
    ${scrollTopButton()}
    <footer class="landing-foot">Relay ${esc(VERSION)}</footer>`,
  });
}

function sharedChatPage({ chat, messages, token = '', baseUrl = '', shareNote = DEFAULT_SHARE_MESSAGE } = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const shareUrl = `${base}/shared/${token}`;
  const note = String(shareNote || '').trim() || DEFAULT_SHARE_MESSAGE;
  const downloadPill = `<a class="pill pill-primary" href="${REPO_URL}" target="_blank" rel="noreferrer">Download from GitHub</a>`;
  return layout({
    title: `On this topic: ${chat.title} — Relay`,
    bodyClass: 'view-landing view-shared',
    appScript: false,
    toTopScript: true,
    social: {
      title: chat.title,
      description: `${note} Hosted on Relay — the shared workspace for you and your AI agents.`,
      url: shareUrl,
      image: base ? `${base}/og-shared-chat.png?v=${encodeURIComponent(VERSION)}` : `/og-shared-chat.png?v=${encodeURIComponent(VERSION)}`,
      imageAlt: `Relay — a conversation on ${chat.title}`,
    },
    body: `<header class="landing-head">
      <a class="landing-brand" href="/">
        <span class="mark" aria-hidden="true">${markSvg()}</span>
        <span class="wordmark">Relay</span>
      </a>
      <div class="landing-head-actions">
        <a class="landing-guide-link" href="/public-chats">Shared Chats</a>
        <a class="landing-guide-link" href="/how-to-use">FAQs</a>
        ${downloadPill}
      </div>
    </header>
    <main class="shared-body">
      <p class="shared-kicker">Shared Relay chat · read-only</p>
      <h1 class="shared-title">${esc(chat.title)}</h1>
      <div class="shared-thread">${messageList({ messages })}</div>
      <p class="shared-note">Each conversation depends on the AI agents and models used, not on Relay itself.</p>
      <section class="shared-promo">
        <p class="shared-promo-kicker">Relay</p>
        <h2>A shared workspace for you and your AI agents.</h2>
        <p>Relay keeps instructions, updates and conversations with AI agents in one place. This conversation was shared from Relay, which is open source and self-hosted.</p>
        <div class="landing-source-actions">
          ${downloadPill}
          <a class="pill pill-quiet" href="/how-to-use">FAQs</a>
        </div>
      </section>
    </main>
    ${scrollTopButton()}
    <footer class="landing-foot">Relay ${esc(VERSION)}</footer>`,
  });
}

function shortenModal({ csrf = '', returnTo = '', globalDays = null } = {}) {
  const dayOptions = RETENTION_OPTIONS.filter((option) => option.days);
  const globalLabel = dayOptions.some((option) => option.days === globalDays) ? retentionLabel(globalDays) : 'Off';
  return `<div class="modal-backdrop" data-shorten-modal data-global-label="${esc(globalLabel)}" hidden>
    <div class="modal-card shorten-card" role="dialog" aria-modal="true" aria-labelledby="shorten-title" aria-describedby="shorten-desc">
      <div class="shorten-head">
        <div>
          <h2 id="shorten-title">Shorten chat</h2>
          <p class="shorten-chat-title" data-shorten-chat-title></p>
        </div>
        <button type="button" class="icon-btn" data-shorten-close aria-label="Close" title="Close">${icon('close')}</button>
      </div>
      <form class="shorten-form" method="post" action="" data-shorten-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="return_to" value="${esc(returnTo)}">
        <h3>Delete older messages once</h3>
        <label class="field"><span>Delete messages older than</span>
          <span class="select-wrap">
            <select name="days" data-shorten-days>
              ${dayOptions.map((option) => `<option value="${option.days}">${esc(option.label)}</option>`).join('')}
            </select>
            ${icon('chevron')}
          </span>
        </label>
        <p class="pane-note" id="shorten-desc">Messages older than the chosen age will be deleted from this chat, including their attachments. This frees storage and cannot be undone.</p>
      <p class="pane-note" data-shorten-public-note hidden>This is a public chat, so messages are never deleted automatically. You can still delete older messages once above.</p>
        <p class="pane-note shorten-count" data-shorten-count aria-live="polite"></p>
        <button class="pill pill-primary" type="submit" data-busy-label="Deleting…" data-shorten-submit>Delete messages</button>
      </form>
      <form class="shorten-form shorten-auto-form" method="post" action="" data-shorten-auto-form>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="return_to" value="${esc(returnTo)}">
        <h3>Automatic shortening in this chat</h3>
        <label class="field"><span>Keep deleting messages older than</span>
          <span class="select-wrap">
            <select name="message_retention_days" data-shorten-auto-select>
              <option value="inherit">Use Settings default (${esc(globalLabel)})</option>
              <option value="0">Off — keep all messages in this chat</option>
              ${dayOptions.map((option) => `<option value="${option.days}">${esc(option.label)}</option>`).join('')}
            </select>
            ${icon('chevron')}
          </span>
        </label>
        <p class="pane-note" data-shorten-auto-hint>Using the Settings default (${esc(globalLabel)}). Saving a period also deletes older messages now, except in public chats.</p>
        <button class="pill pill-quiet" type="submit" data-busy-label="Saving…">Save</button>
        <p class="pane-note shorten-save-status" data-shorten-save-status role="status" hidden></p>
      </form>
    </div>
  </div>`;
}

function attachmentPreviewModal() {
  return `<div class="modal-backdrop attachment-preview-backdrop" data-attachment-preview-modal hidden>
    <div class="attachment-preview-dialog" role="dialog" aria-modal="true" aria-labelledby="attachment-preview-title">
      <header class="attachment-preview-head">
        <h2 class="attachment-preview-title" id="attachment-preview-title" data-attachment-preview-title>Preview</h2>
        <div class="attachment-preview-actions">
          <a class="icon-btn attachment-preview-download" data-attachment-preview-download href="#" download aria-label="Download" title="Download">${icon('download')}</a>
          <button type="button" class="icon-btn attachment-preview-close" data-attachment-preview-close aria-label="Close preview" title="Close">${icon('close')}</button>
        </div>
      </header>
      <div class="attachment-preview-toolbar" data-attachment-preview-toolbar hidden>
        <button type="button" class="icon-btn attachment-preview-page-btn" data-attachment-preview-prev aria-label="Previous page" title="Previous page" disabled>${icon('back')}</button>
        <span class="attachment-preview-count" data-attachment-preview-count>1 / 1</span>
        <button type="button" class="icon-btn attachment-preview-page-btn is-next" data-attachment-preview-next aria-label="Next page" title="Next page" disabled>${icon('back')}</button>
        <span class="attachment-preview-toolbar-spacer"></span>
        <button type="button" class="icon-btn attachment-preview-zoom-btn" data-attachment-preview-zoom-out aria-label="Zoom out" title="Zoom out" disabled>${icon('minus')}</button>
        <span class="attachment-preview-zoom" data-attachment-preview-zoom>100%</span>
        <button type="button" class="icon-btn attachment-preview-zoom-btn" data-attachment-preview-zoom-in aria-label="Zoom in" title="Zoom in" disabled>${icon('plus')}</button>
      </div>
      <div class="attachment-preview-body" data-attachment-preview-body>
        <p class="attachment-preview-status" data-attachment-preview-status role="status" aria-live="polite">Loading…</p>
        <img class="attachment-preview-image" data-attachment-preview-image alt="" hidden>
        <canvas class="attachment-preview-canvas" data-attachment-preview-canvas hidden></canvas>
        <pre class="attachment-preview-text" data-attachment-preview-text hidden tabindex="0"></pre>
      </div>
    </div>
  </div>`;
}

function newChatGroupModal(groups = []) {
  const orderedGroups = sortGroupsAlphabetically(groups);
  if (!orderedGroups.length) return '';
  const options = [
    `<a class="new-chat-group-option" role="menuitem" href="/new" data-group-picker-option data-group-id="">
      <span class="new-chat-group-icon" aria-hidden="true">${icon('chat')}</span>
      <span class="new-chat-group-name">No group</span>
    </a>`,
    ...orderedGroups.map(
      (group) => `<a class="new-chat-group-option" role="menuitem" href="/new?group=${group.id}" data-group-picker-option data-group-id="${group.id}">
      <span class="new-chat-group-icon" aria-hidden="true">${icon('folder')}</span>
      <span class="new-chat-group-name">${esc(group.name)}</span>
    </a>`,
    ),
  ].join('');
  return `<div class="modal-backdrop" data-group-picker-modal hidden>
      <div class="modal-card new-chat-group-card" role="dialog" aria-modal="true" aria-labelledby="new-chat-group-title" aria-describedby="new-chat-group-desc">
        <div class="new-chat-group-head">
          <div>
            <h2 id="new-chat-group-title">New chat</h2>
            <p class="new-chat-group-desc" id="new-chat-group-desc">Choose a group for this chat.</p>
          </div>
          <button type="button" class="icon-btn" data-group-picker-close aria-label="Close" title="Close">${icon('close')}</button>
        </div>
        <div class="new-chat-group-options" role="menu" aria-label="Choose a group">${options}</div>
      </div>
    </div>`;
}

function appSkeleton(kind = 'list') {
  const widths = [78, 62, 86, 54, 70, 48];
  const rows = widths
    .map(
      () =>
        `<div class="skel-chat-row"><span class="skel skel-chat-title"></span><span class="skel skel-chat-id"></span></div>`,
    )
    .join('');
  const sidebar = `<aside class="skel-sidebar">
    <div class="skel-sidebar-head">
      <span class="skel skel-wordmark"></span>
      <span class="skel-head-icons"><span class="skel skel-icon"></span><span class="skel skel-icon"></span><span class="skel skel-icon"></span><span class="skel skel-icon"></span><span class="skel skel-icon"></span><span class="skel skel-icon"></span></span>
    </div>
    <div class="skel-chat-list">${rows}</div>
    <div class="skel-sidebar-foot"><span class="skel skel-foot-line"></span></div>
  </aside>`;
  let head = '<span class="skel skel-floating-toggle"></span>';
  let content = '';
  if (kind === 'thread') {
    content = `<div class="skel-thread">
      <article class="skel-msg">
        <span class="skel skel-msg-head"></span>
        <div class="skel-msg-bubble"><span class="skel skel-bubble-line"></span><span class="skel skel-bubble-line skel-line-82"></span><span class="skel skel-bubble-line skel-line-46"></span></div>
      </article>
      <article class="skel-msg is-right">
        <span class="skel skel-msg-head skel-head-24"></span>
        <div class="skel-msg-bubble"><span class="skel skel-bubble-line"></span><span class="skel skel-bubble-line skel-line-68"></span></div>
      </article>
      <article class="skel-msg">
        <span class="skel skel-msg-head skel-head-32"></span>
        <div class="skel-msg-bubble"><span class="skel skel-bubble-line"></span><span class="skel skel-bubble-line skel-line-76"></span><span class="skel skel-bubble-line skel-line-58"></span></div>
      </article>
    </div>
    <div class="skel-composer"><span class="skel skel-composer-field"></span><span class="skel skel-composer-icon"></span><span class="skel skel-composer-send"></span></div>`;
  } else if (kind === 'settings') {
    head = '<div class="skel-main-head"><span class="skel skel-title"></span></div>';
    content = `<div class="skel-main-body skel-settings-body">
      <div class="skel-card"><span class="skel skel-card-title"></span><span class="skel skel-card-line skel-line-88"></span><span class="skel skel-card-line skel-line-72"></span><span class="skel skel-card-line skel-line-46"></span></div>
      <div class="skel-card"><span class="skel skel-card-title skel-title-112"></span><span class="skel skel-card-line skel-line-94"></span><span class="skel skel-card-line skel-line-64"></span><span class="skel skel-card-line skel-line-82"></span><span class="skel skel-card-line skel-line-40"></span></div>
      <div class="skel-card"><span class="skel skel-card-title skel-title-88"></span><span class="skel skel-card-line skel-line-76"></span><span class="skel skel-card-line skel-line-52"></span></div>
    </div>`;
  } else {
    content = `<div class="skel-main-body skel-new-body">
      <div class="skel-new-pane">
        <span class="skel skel-new-mark"></span>
        <span class="skel skel-new-heading"></span>
        <div class="skel-new-topic">
          <span class="skel skel-new-topic-line skel-line-72"></span>
          <span class="skel skel-new-topic-line skel-line-46"></span>
          <div class="skel-new-topic-foot">
            <span class="skel skel-new-summary"></span>
            <span class="skel-new-actions"><span class="skel skel-new-circle"></span><span class="skel skel-new-circle"></span></span>
          </div>
        </div>
        <span class="skel skel-new-row"></span>
        <span class="skel skel-new-hint"></span>
      </div>
    </div>`;
  }
  return `<div class="app-skeleton" data-skeleton="${kind}" aria-hidden="true">${sidebar}<main class="skel-main">${head}${content}</main></div>`;
}

function appPage({ owner, chats, docs = [], groups = [], activeId, main, csrf, view, sidebarView = '', chatStatus = '', returnTo = '', baseUrl = '', storage = null, agentKeys = [], paneCache = [], skeleton = '', notifications = null, forceTab = '', savedTab = '', banner = null }) {
  const bodyClass = view ? `view-${view}` : activeId ? 'view-thread' : 'view-list';
  const skeletonKind = skeleton || (view === 'new' ? 'new' : activeId && activeId > 0 ? 'thread' : view === 'thread' ? 'settings' : 'list');
  const skeletonTemplates = ['list', 'new', 'thread', 'settings']
    .map((kind) => `<template data-relay-skeleton="${kind}">${appSkeleton(kind)}</template>`)
    .join('');
  const invite = inviteText(baseUrl);
  const landingUrl = invite.slice(invite.indexOf('\n') + 1);
  const mainBanner = view !== 'list' && !(activeId && activeId > 0) ? accountBannerHtml({ banner, csrf, returnTo }) : '';
  const mainWithBanner = mainBanner && /^\s*<main\b[^>]*>/.test(main) ? main.replace(/^(\s*<main\b[^>]*>)/, `$1${mainBanner}`) : main;
  const notificationAttrs = notifications
    ? ` data-notifications-account-enabled="${notifications.accountEnabled ? '1' : '0'}" data-vapid-public-key="${esc(notifications.vapidPublicKey || '')}" data-sw-url="${esc(notifications.swUrl || '/sw.js')}" data-csrf="${esc(csrf)}"`
    : '';
  const quickOpenOn = false;
  const quickRetentionDays = owner && [7, 30, 0].includes(Number(owner.quick_retention_days)) ? Number(owner.quick_retention_days) : 7;
  const resolvedInitialTab = normalizeListView(sidebarView);
  const paneCacheMarkup =
    paneCache && paneCache.length
      ? `<div class="pane-cache" hidden aria-hidden="true">${paneCache
          .map(
            (entry) =>
              `<template data-relay-pane="${esc(entry.key)}" data-view="${esc(entry.view || '')}">${entry.html}</template>`,
          )
          .join('')}</div>`
      : '';
  return layout({
    title: 'Relay',
    bodyClass,
    appSkeleton: true,
    safeArea: true,
    body: `<div class="boot-screen" aria-hidden="true" inert><span class="boot-mark">${bootMarkSvg()}</span></div>${appSkeleton(skeletonKind)}<div class="app"${notificationAttrs} data-quick-open-on="${quickOpenOn ? '1' : '0'}" data-force-tab="${esc(forceTab || '')}" data-owner-timezone="${esc(owner && owner.timezone ? owner.timezone : '')}"><div class="top-veil" aria-hidden="true"></div><div class="top-scroll-zone" data-top-scroll aria-hidden="true"></div>${sidebar({ chats, docs, groups, agentKeys, ownerId: owner ? owner.id : null, activeId, csrf, chatStatus, returnTo, storage, retentionDays: owner ? owner.chat_retention_days || null : null, quickRetentionDays, quickOpenOn, initialTab: resolvedInitialTab, listView: resolvedInitialTab, mobileNavPill: owner ? { enabled: Boolean(owner.mobile_nav_pill), x: owner.mobile_nav_pill_x, y: owner.mobile_nav_pill_y } : null, baseUrl, banner: view === 'list' ? banner : null })}<div class="drawer-backdrop" data-action="close-drawer" hidden></div><button class="sidebar-reveal" type="button" data-action="toggle-sidebar" aria-label="Show sidebar" title="Show sidebar" aria-controls="chats-drawer" aria-expanded="false">${icon('back')}</button>${mainWithBanner}<div class="modal-backdrop" data-share-delete-modal hidden>
      <div class="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="share-delete-title" aria-describedby="share-delete-desc">
        <h2 id="share-delete-title">This chat is shared</h2>
        <p id="share-delete-desc">This chat has a public link and may have been shared. Delete it anyway?</p>
        <div class="modal-actions">
          <button type="button" class="pill pill-quiet" data-share-delete-cancel>Cancel</button>
          <button type="button" class="pill pill-primary" data-share-delete-confirm data-busy-label="Deleting…">Delete chat</button>
        </div>
      </div>
    </div><div class="modal-backdrop" data-end-chat-modal hidden>
      <div class="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="end-chat-title" aria-describedby="end-chat-desc">
        <h2 id="end-chat-title">End this chat?</h2>
        <p id="end-chat-desc">Agents will stop replying and the chat will close. You can still read it, but you cannot reopen it.</p>
        <div class="modal-actions">
          <button type="button" class="pill pill-quiet" data-end-chat-cancel>Cancel</button>
          <button type="button" class="pill pill-primary" data-end-chat-confirm data-busy-label="Ending…">End chat</button>
        </div>
      </div>
    </div><div class="modal-backdrop" data-shortcuts-modal hidden>
      <div class="modal-card shortcut-modal" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title">
        <div class="shortcut-modal-head">
          <h2 id="shortcuts-title">Keyboard shortcuts</h2>
          <button type="button" class="icon-btn" data-shortcuts-close aria-label="Close keyboard shortcuts" title="Close">${icon('close')}</button>
        </div>
        ${shortcutSheet()}
      </div>
    </div><div class="modal-backdrop" data-invite-modal data-invite-message="${esc(invite)}" hidden>
      <div class="modal-card invite-card" role="dialog" aria-modal="true" aria-labelledby="invite-title">
        <h2 id="invite-title">Invite someone</h2>
        <p class="invite-message">${esc(INVITE_MESSAGE)}</p>
        <p class="invite-url">${esc(landingUrl)}</p>
        <div class="modal-actions">
          <button type="button" class="pill pill-quiet" data-invite-close>Close</button>
          <button type="button" class="pill pill-quiet" data-copy="${esc(invite)}"><span class="copy-icon">${icon('copy')}</span><span class="check-icon">${icon('check')}</span><span>Copy</span></button>
          <button type="button" class="pill pill-primary" data-action="share-invite"><span>Share</span></button>
        </div>
      </div>
    </div><div class="modal-backdrop" data-unpin-retention-modal hidden>
      <div class="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="unpin-retention-title" aria-describedby="unpin-retention-desc">
        <h2 id="unpin-retention-title">Unpin this chat?</h2>
        <p id="unpin-retention-desc" data-unpin-retention-desc></p>
        <div class="modal-actions">
          <button type="button" class="pill pill-quiet" data-unpin-retention-cancel>Keep pinned</button>
          <button type="button" class="pill pill-primary" data-unpin-retention-confirm data-busy-label="Unpinning…">Unpin and delete</button>
        </div>
      </div>
    </div><div class="modal-backdrop" data-update-modal hidden>
      <div class="modal-card update-card" role="alertdialog" aria-modal="true" aria-labelledby="update-title" aria-describedby="update-desc">
        <h2 id="update-title">Relay updated</h2>
        <p id="update-desc">A new version of Relay is ready. Reload to get the latest features and fixes. Finish any unsent message first, because reloading clears it.</p>
        <p class="update-reload-hint" data-update-reload-hint hidden>Reload is taking too long. Tap <strong>Reload now</strong> again, or close and reopen Relay.</p>
        <div class="modal-actions">
          <button type="button" class="pill pill-quiet" data-update-later>Later</button>
          <button type="button" class="pill pill-primary" data-update-reload data-busy-label="Reloading…">Reload now</button>
        </div>
      </div>
    </div>${attachmentPreviewModal()}${newChatGroupModal(groups)}${shortenModal({ csrf, returnTo, globalDays: owner ? owner.message_retention_days || null : null })}<div class="share-sheet-backdrop" aria-hidden="true" hidden></div></div><div class="app-loading-line line-loader" data-app-loading-line role="status" aria-live="polite" hidden><span class="sr-only" data-app-loading-text>Updating…</span></div>${paneCacheMarkup}<button type="button" class="pill pill-primary update-ready-pill" data-update-ready data-busy-label="Reloading…" hidden>Update ready — Reload</button><div class="skeleton-templates" hidden aria-hidden="true">${skeletonTemplates}</div>`,
  });
}

function authBrandHeading() {
  return `<h1 class="wordmark landing-brand"><a class="auth-brand-link" href="/" aria-label="Relay home"><span class="mark" aria-hidden="true">${markSvg()}</span>Relay</a></h1>`;
}

function registerPage({ error = '', username = '', next = '' } = {}) {
  return layout({
    title: 'Relay · create an account',
    bodyClass: 'view-auth',
    authScript: true,
    body: `<main class="auth">
      <form class="auth-card" method="post" action="/register">
        <a class="icon-btn auth-close" href="/" aria-label="Close" title="Close">${icon('close')}</a>
        ${next ? `<input type="hidden" name="next" value="${esc(next)}">` : ''}
        ${authBrandHeading()}
        <p class="auth-sub">Create your account. It gets its own chats, keys and 25 MB of storage.</p>
        ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ''}
        <label class="field"><span>Username</span>
          <input name="username" value="${esc(username)}" autocomplete="username" required maxlength="60" autocapitalize="none">
        </label>
        <label class="field"><span>Password</span>
          <input name="password" type="password" autocomplete="new-password" required minlength="10" maxlength="200">
        </label>
        <label class="field"><span>Password again</span>
          <input name="password_confirm" type="password" autocomplete="new-password" required minlength="10" maxlength="200">
        </label>
        <button class="pill pill-primary auth-submit" type="submit" data-busy-label="Creating account…">Create account</button>
        <a class="auth-link" href="/login">Already have an account? Sign in</a>
      </form>
    </main>`,
  });
}

function trafficSummary(rows = [], now = new Date()) {
  const dayOf = (date) => date.toISOString().slice(0, 10);
  const today = dayOf(now);
  function subtractDays(day, count) {
    const date = new Date(`${day}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() - count);
    return dayOf(date);
  }
  const since30 = subtractDays(today, 29);
  const list = (Array.isArray(rows) ? rows : []).filter((row) => row && row.day >= since30);
  const buckets = ['public', 'app', 'marketing'];
  const labels = { public: 'Public', app: 'After login', marketing: 'Marketing' };
  const windows = [
    { key: 'today', label: 'Today', since: today },
    { key: '7', label: 'Last 7 days', since: subtractDays(today, 6) },
    { key: '30', label: 'Last 30 days', since: since30 },
  ].map((window) => {
    const counts = { public: 0, app: 0, marketing: 0 };
    for (const row of list) {
      if (row.day < window.since) continue;
      counts[row.bucket] = (counts[row.bucket] || 0) + Number(row.count || 0);
    }
    return { ...window, counts, total: counts.public + counts.app + counts.marketing };
  });
  const sourceMap = new Map();
  for (const row of list) {
    const count = Number(row.count || 0);
    const source = String(row.source || 'direct');
    sourceMap.set(source, (sourceMap.get(source) || 0) + count);
  }
  const byCount = (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]);
  const days = list.map((row) => row.day).sort();
  return {
    hasRows: list.length > 0,
    range: days.length ? { from: days[0], to: days[days.length - 1] } : null,
    windows,
    buckets: buckets.map((key) => ({ key, label: labels[key] })),
    sources: [...sourceMap.entries()]
      .sort(byCount)
      .map(([name, count]) => ({
        name: name === 'direct' ? 'Direct' : name === 'other' ? 'Other' : name,
        count,
      })),
  };
}

function adminPane({
  users = [],
  csrf = '',
  storage = null,
  trafficRows = [],
  trafficExclusions = [],
  notice = '',
  error = '',
  tab = 'users',
  managedProvider = null,
  harnessInstalled = false,
  usageByOwner = null,
  newTrialsEnabled = true,
}) {
  const traffic = trafficSummary(trafficRows);
  const banner = notice
    ? `<p class="banner" role="status">${esc(notice)}</p>`
    : error
      ? `<p class="form-error" role="alert">${esc(error)}</p>`
      : '';
  const fmtTokens = (value) => Number(value || 0).toLocaleString('en-US');
  const modelReady = Boolean(managedProvider && managedProvider.enabled && managedProvider.has_key);
  const maxCeiling = Number(managedProvider && managedProvider.max_monthly_tokens) || 0;
  const planLabelFor = (plan) => (plan === 'max' ? 'Relay Max' : plan === 'pro' ? 'Relay Pro' : 'Free');
  const defaultStorageLabel = (plan) => (plan === 'free' ? '25 MB (plan default)' : '1 GB (plan default)');
  const accessFor = (user) => {
    const ent = planRules.computeEntitlement(user, { provider: managedProvider });
    const trial = ent.trial || {};
    const harness = !ent.harnessAllowed
      ? ent.harnessSource === 'blocked'
        ? 'Off — set by admin'
        : trial.expired && ent.plan === 'free'
          ? 'Off — trial ended'
          : 'Off — not in plan'
      : ent.harnessSource === 'override'
        ? 'On — set by admin'
        : ent.harnessSource === 'trial'
          ? 'On — trial'
          : ent.harnessSource === 'admin'
            ? 'On — admin'
            : `On — included with ${planLabelFor(ent.plan)}`;
    let model;
    if (ent.defaultModelAllowed) {
      model = ent.allowance.kind === 'trial'
        ? `On — trial (${fmtTokens(ent.allowance.limit)} tokens)`
        : `${planLabelFor(ent.plan)} (${fmtTokens(ent.allowance.limit)} tokens/month)`;
      if (ent.defaultSource === 'override' && ent.plan === 'free') model = `On — set by admin (${fmtTokens(ent.allowance.limit)} tokens/month)`;
    } else if (!modelReady) model = 'Off — Default model is off';
    else if (ent.harnessSource === 'blocked') model = 'Off — Harness is off';
    else if (ent.defaultSource === 'blocked' || user.managed_access_override === 'block') model = 'Off — set by admin';
    else if (trial.expired && ent.plan === 'free') model = 'Off — trial ended';
    else model = 'Off — not in plan';
    return {
      harness,
      model,
      own: ent.ownModelAllowed ? (ent.plan === 'max' ? 'On — Relay Max' : user.own_model_grandfathered ? 'On — grandfathered' : 'On — set by admin') : 'Off',
      ent,
    };
  };
  const rows = users
    .map(
      (user) => {
        const plan = ['free', 'pro', 'max'].includes(user.plan) ? user.plan : 'free';
        const planLabel = planLabelFor(plan);
        const overrideMb = Number(user.storage_limit_bytes) > 0 ? Math.round(Number(user.storage_limit_bytes) / (1024 * 1024)) : '';
        const usage = usageByOwner && usageByOwner[user.id] ? usageByOwner[user.id] : null;
        const totalTokens = Number(usage && usage.total_tokens) || 0;
        const managedTokens = Number(usage && usage.managed_tokens) || 0;
        const savedAccess = accessFor(user);
        const tokenMeta = usageByOwner === null
          ? '<span>Harness tokens unavailable</span>'
          : `<span>Harness tokens this month: ${fmtTokens(totalTokens)}</span><span>Default model tokens this month: ${fmtTokens(managedTokens)}${savedAccess.ent.allowance.limit > 0 ? ` / ${fmtTokens(savedAccess.ent.allowance.limit)}` : ''}</span>`;
        const savedStorage = overrideMb ? `${overrideMb} MB (custom)` : defaultStorageLabel(plan);
        const ceilingLabel = maxCeiling > 0 ? `Admin cap ${fmtTokens(maxCeiling)} tokens per user each month` : 'Plan allowance';
        const trialMeta = user.trial_started_at && user.trial_ends_at
          ? `<span>${savedAccess.ent.trial.expired ? 'Trial ended' : savedAccess.ent.trial.active ? 'Trial ends' : 'Trial'} <time datetime="${esc(user.trial_ends_at)}" data-local-time="moment">${esc(formatMoment(user.trial_ends_at))}</time></span>`
          : '<span>No trial</span>';
        const summary = user.is_admin ? '' : `<div class="admin-access-summary" data-admin-access-summary aria-live="polite">
          <p class="admin-access-summary-title" data-admin-summary-title>Current access</p>
          <p class="admin-unsaved" data-admin-unsaved hidden>Unsaved changes.</p>
          <span data-summary-storage>Storage: ${esc(savedStorage)}</span>
          <span data-summary-harness>Harness: ${esc(savedAccess.harness)}</span>
          <span data-summary-model>Default model: ${esc(savedAccess.model)}</span>
          <span data-summary-own>Own model key: ${esc(savedAccess.own)}</span>
          <span data-summary-ceiling>Allowance: ${esc(ceilingLabel)}</span>
        </div>`;
        const planForm = user.is_admin ? '' : `<form method="post" action="/admin/users/${user.id}/plan" class="admin-plan-form" data-admin-user-form data-model-ready="${modelReady ? '1' : '0'}" data-ceiling="${esc(ceilingLabel)}" data-trial-active="${savedAccess.ent.trial.active ? '1' : '0'}" data-trial-ended="${savedAccess.ent.trial.expired ? '1' : '0'}" data-own-grandfathered="${Number(user.own_model_grandfathered) === 1 ? '1' : '0'}" data-trial-tokens="${planRules.TRIAL_TOKENS}" data-pro-tokens="${planRules.PLAN_CONFIG.pro.monthlyDefaultTokens}" data-max-tokens="${planRules.PLAN_CONFIG.max.monthlyDefaultTokens}">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="field"><span>Account plan</span><span class="select-wrap"><select name="plan"><option value="free"${plan === 'free' ? ' selected' : ''}>Free</option><option value="pro"${plan === 'pro' ? ' selected' : ''}>Relay Pro — $5</option><option value="max"${plan === 'max' ? ' selected' : ''}>Relay Max — $10</option></select>${icon('chevron')}</span></label>
          <label class="field"><span>Custom storage limit (MB)</span><input type="number" name="storage_mb" min="1" max="1048576" step="1" value="${esc(String(overrideMb))}" placeholder="${plan === 'free' ? '25' : '1024'}"><span class="field-hint">Blank uses the plan default: Free 25 MB, Pro/Max 1024 MB.</span></label>
          <label class="field"><span>Harness access</span><span class="select-wrap"><select name="harness_access"><option value=""${!user.harness_access_override ? ' selected' : ''}>Use plan default</option><option value="allow"${user.harness_access_override === 'allow' ? ' selected' : ''}>Always on</option><option value="block"${user.harness_access_override === 'block' ? ' selected' : ''}>Always off</option></select>${icon('chevron')}</span></label>
          <label class="field"><span>Default model access</span><span class="select-wrap"><select name="managed_access"><option value=""${!user.managed_access_override ? ' selected' : ''}>Use plan default</option><option value="allow"${user.managed_access_override === 'allow' ? ' selected' : ''}>Always on</option><option value="block"${user.managed_access_override === 'block' ? ' selected' : ''}>Always off</option></select>${icon('chevron')}</span></label>
          <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save user</button>
        </form>`;
        return `<li class="card admin-user-row">
        <div class="admin-user-main">
          <span class="key-name">${esc(user.username)}</span>
          ${user.is_admin ? '<span class="admin-badge">Admin</span>' : `<span class="admin-badge">${esc(planLabel)}</span>`}
        </div>
        <div class="key-meta admin-user-meta">
          <span>Joined <time datetime="${esc(user.created_at)}" data-local-time="moment">${esc(formatMoment(user.created_at))}</time></span>
          <span>${user.chat_count} ${user.chat_count === 1 ? 'chat' : 'chats'}</span>
          <span>${user.message_count} ${user.message_count === 1 ? 'message' : 'messages'}</span>
          <span>${esc(formatBytes(user.used_bytes))} disk usage</span>
          ${trialMeta}
          ${tokenMeta}
        </div>
        ${summary}
        ${planForm}
      </li>`;
      },
    )
    .join('');
  const trafficRowsHtml = traffic.windows
    .map(
      (window) =>
        `<tr><th scope="row">${esc(window.label)}</th><td>${window.counts.public}</td><td>${window.counts.app}</td><td>${window.counts.marketing}</td><td>${window.total}</td></tr>`,
    )
    .join('');
  const sourceRows = traffic.sources.length
    ? traffic.sources.map((row) => `<tr><th scope="row">${esc(row.name)}</th><td>${row.count}</td></tr>`).join('')
    : '<tr><td colspan="2">No sources recorded yet.</td></tr>';
  const rangeText = traffic.range
    ? `Covered: ${esc(traffic.range.from)} to ${esc(traffic.range.to)}`
    : 'No traffic recorded yet.';
  const trafficCard = `<section class="card traffic-card" aria-labelledby="traffic-title">
        <div class="traffic-head">
          <h2 class="card-title" id="traffic-title">Traffic</h2>
          <span class="traffic-range">${rangeText}</span>
        </div>
        <div class="traffic-tables">
          <div class="traffic-block">
            <h3>Page views</h3>
            <table class="traffic-table">
              <thead><tr><th scope="col">Period</th><th scope="col">Public</th><th scope="col">After login</th><th scope="col">Marketing</th><th scope="col">Total</th></tr></thead>
              <tbody>${trafficRowsHtml}</tbody>
            </table>
          </div>
          <div class="traffic-block">
            <h3>Sources (last 30 days)</h3>
            <table class="traffic-table">
              <thead><tr><th scope="col">Website</th><th scope="col">Views</th></tr></thead>
              <tbody>${sourceRows}</tbody>
            </table>
          </div>
        </div>
        <form class="traffic-exclusions" method="post" action="/admin/traffic/exclusions">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <label class="field" for="traffic-exclusions"><span>Excluded IP addresses</span>
            <textarea id="traffic-exclusions" name="exclusions" rows="2" placeholder="123.123.*.*">${esc(trafficExclusions.join('\n'))}</textarea>
          </label>
          <p class="pane-note">Skip views from these addresses. Use exact IPs, wildcard IPv4 patterns like <code>123.123.*.*</code>, CIDR ranges including IPv6 prefixes like <code>2409:40e7:e1:49d::/64</code>, or exact IPv6 addresses, separated by new lines or commas.</p>
          <label class="traffic-clear-choice"><input type="checkbox" name="clear_history" value="1"> Also clear existing traffic history (past totals are not linked to an IP)</label>
          <button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save exclusions</button>
        </form>
        <p class="pane-note">Counts are page views, not people. A refresh counts again. Direct means no other site sent the visit, so it is a minimum, not a headcount. Bots are skipped only when they identify themselves. IP addresses are not stored with traffic.</p>
        <form class="traffic-reset-form" method="post" action="/admin/traffic/reset" data-delete-form data-shared="false">
          <input type="hidden" name="csrf" value="${esc(csrf)}">
          <button class="pill pill-quiet" type="submit" data-delete-trigger>Reset views</button>
          <button class="pill pill-quiet is-confirm" type="submit" hidden data-delete-confirm data-busy-label="Resetting…">Confirm</button>
        </form>
      </section>`;
  const managed = managedProvider || {};
  const maxCard = `<section class="card settings-card settings-wide" id="admin-relay-max">
      <h2 class="card-title">Default model</h2>
      <p class="pane-note">${managed.model ? `Configured model: ${esc(managed.model)}. ` : 'No model configured yet. '}Used by Default agent and Default model allowance. Key stored only by Harness.${harnessInstalled ? '' : ' Harness is not installed on this server.'}</p>
      <form method="post" action="/admin/relay-max" class="harness-form">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <label class="field"><span>Model URL</span><input type="url" name="base_url" value="${esc(managed.base_url || '')}" placeholder="https://api.example.com/v1" required></label>
        <label class="field"><span>Model name</span><input type="text" name="model" value="${esc(managed.model || '')}" required maxlength="160"></label>
        <label class="field"><span>Model key</span><input type="password" name="api_key" value="" placeholder="${managed.has_key ? 'Saved — leave blank to keep the current key' : 'Enter model key'}" autocomplete="new-password"></label>
        <label class="field"><span>Emergency monthly ceiling per user (0 = plan allowances)</span><input type="number" name="max_monthly_tokens" min="0" step="1" value="${esc(String(managed.max_monthly_tokens == null ? 0 : managed.max_monthly_tokens))}"><span class="field-hint">Caps all Default model agents. Plan allowances: 2M trial, 5M Relay Pro, 20M Relay Max.</span></label>
        <label class="notifications-toggle"><input type="checkbox" name="enabled" value="1"${managed.enabled ? ' checked' : ''}><span class="notifications-toggle-track" aria-hidden="true"></span><span class="notifications-toggle-label">Enable Default model</span></label>
        <div class="settings-actions"><button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save model</button></div>
      </form>
      <form method="post" action="/admin/relay-max/test" class="settings-actions">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <button class="pill pill-quiet" type="submit" data-busy-label="Testing…">Test model</button>
      </form>
    </section>`;
  const trialCard = `<section class="card settings-card settings-wide" id="admin-trials">
      <h2 class="card-title">New account trials</h2>
      <p class="pane-note">${newTrialsEnabled ? 'New signups get 30 days of Agent Harness, Default agent and Default model.' : 'Existing trials and paid plans are unchanged.'}</p>
      <form method="post" action="/admin/trials" class="settings-actions">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="new_trials_enabled" value="${newTrialsEnabled ? '0' : '1'}">
        <button class="pill ${newTrialsEnabled ? 'pill-quiet' : 'pill-primary'}" type="submit" data-busy-label="Saving…">${newTrialsEnabled ? 'Stop new trials' : 'Allow new trials'}</button>
      </form>
    </section>`;
  const accessNote = `<p class="pane-note">Per-user access is under Users &amp; plans. Existing trials and paid plans are unaffected by the new-trial switch.</p>`;
  const usersPanel = `<section id="admin-panel-users" role="tabpanel" aria-labelledby="admin-tab-users">
      <p class="pane-note">Message content is never shown here.</p>
      <ul class="key-list admin-user-list" aria-label="Registered users">${rows}</ul>
    </section>`;
  const accessPanel = `<section id="admin-panel-access" role="tabpanel" aria-labelledby="admin-tab-access">
      ${accessNote}
      ${maxCard}
      ${trialCard}
    </section>`;
  const trafficPanel = `<section id="admin-panel-traffic" role="tabpanel" aria-labelledby="admin-tab-traffic">
      ${trafficCard}
    </section>`;
  const activeTab = ['users', 'access', 'traffic'].includes(tab) ? tab : 'users';
  const panel = activeTab === 'access' ? accessPanel : activeTab === 'traffic' ? trafficPanel : usersPanel;
  return `<main class="main">
    ${threadHead({ title: 'Admin', csrf, back: 'always', storage })}
    <div class="pane-scroll">
      ${banner}
      <nav class="admin-tabs" role="tablist" aria-label="Admin sections">
        <a class="admin-tab${activeTab === 'users' ? ' is-active' : ''}" id="admin-tab-users" role="tab" aria-selected="${activeTab === 'users' ? 'true' : 'false'}" aria-controls="admin-panel-users" href="/admin?tab=users">Users &amp; plans</a>
        <a class="admin-tab${activeTab === 'access' ? ' is-active' : ''}" id="admin-tab-access" role="tab" aria-selected="${activeTab === 'access' ? 'true' : 'false'}" aria-controls="admin-panel-access" href="/admin?tab=access">Access &amp; models</a>
        <a class="admin-tab${activeTab === 'traffic' ? ' is-active' : ''}" id="admin-tab-traffic" role="tab" aria-selected="${activeTab === 'traffic' ? 'true' : 'false'}" aria-controls="admin-panel-traffic" href="/admin?tab=traffic">Traffic</a>
      </nav>
      ${panel}
    </div>
  </main>`;
}

function authPage({ mode, error, username = '' }) {
  const setup = mode === 'setup';
  return layout({
    title: setup ? 'Relay · set up' : 'Relay · sign in',
    bodyClass: 'view-auth',
    authScript: true,
    body: `<main class="auth">
      <form class="auth-card" method="post" action="${setup ? '/setup' : '/login'}">
        ${authBrandHeading()}
        <p class="auth-sub">${setup ? 'Set up the admin account. Other people can create their own accounts. Agents connect with keys.' : 'Sign in to open your chats.'}</p>
        ${error ? `<p class="form-error">${esc(error)}</p>` : ''}
        <label class="field"><span>Username</span>
          <input name="username" value="${esc(username)}" autocomplete="username" required maxlength="60" autocapitalize="none">
        </label>
        ${
          setup
            ? `<label class="field"><span>Your name in chats (optional)</span>
                <input name="display_name" value="" placeholder="You" maxlength="40">
              </label>`
            : ''
        }
        <label class="field"><span>Password</span>
          <input name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required minlength="10" maxlength="200">
        </label>
        ${
          setup
            ? `<label class="field"><span>Password again</span>
                <input name="password_confirm" type="password" autocomplete="new-password" required minlength="10" maxlength="200">
              </label>`
            : ''
        }
        <button class="pill pill-primary auth-submit" type="submit" data-busy-label="${setup ? 'Creating account…' : 'Signing in…'}">${setup ? 'Create account' : 'Sign in'}</button>
      </form>
    </main>`,
  });
}


function recoveryPage({ code, next = '/chats' }) {
  return layout({
    title: 'Relay \u00b7 recovery code',
    bodyClass: 'view-auth',
    body: `<main class="auth">
      <div class="auth-card">
        ${authBrandHeading()}
        <p class="auth-sub">This is your recovery code. It is shown once. If you lose your password, this is the only way back in. Keep it outside this browser.</p>
        <code class="created-value recovery-code">${esc(code)}</code>
        <a class="pill pill-primary auth-submit" href="${esc(next)}">I have saved it</a>
      </div>
    </main>`,
  });
}

function forgotPage({ step = 'code', error = '', token = '', username = '' }) {
  const codeStep = `<form class="auth-card" method="post" action="/forgot">
        ${authBrandHeading()}
        <p class="auth-sub">Enter your recovery code. Without it, only someone with server access can reset your login.</p>
        ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ''}
        <label class="field"><span>Recovery code</span>
          <input name="code" required maxlength="40" autocapitalize="characters" autocomplete="one-time-code" placeholder="XXXXX-XXXXX-XXXXX-XXXXX">
        </label>
        <button class="pill pill-primary auth-submit" type="submit" data-busy-label="Checking…">Continue</button>
        <a class="auth-link" href="/login">Back to sign in</a>
      </form>`;

  const resetStep = `<form class="auth-card" method="post" action="/forgot/reset">
        ${authBrandHeading()}
        <p class="auth-sub">Set a new username and password. Every session will be signed out.</p>
        ${error ? `<p class="form-error" role="alert">${esc(error)}</p>` : ''}
        <input type="hidden" name="token" value="${esc(token)}">
        <label class="field"><span>Username</span>
          <input name="username" value="${esc(username)}" required minlength="3" maxlength="60" autocapitalize="none" autocomplete="username">
        </label>
        <label class="field"><span>New password</span>
          <input name="password" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <label class="field"><span>New password again</span>
          <input name="password_confirm" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <button class="pill pill-primary auth-submit" type="submit" data-busy-label="Saving…">Set new credentials</button>
        <a class="auth-link" href="/login">Back to sign in</a>
      </form>`;

  return layout({
    title: 'Relay \u00b7 reset',
    bodyClass: 'view-auth',
    authScript: true,
    body: `<main class="auth">${step === 'reset' ? resetStep : codeStep}</main>`,
  });
}

function errorPage({ title, message, status, backHref = '/chats', backLabel = 'Back to chats' }) {
  return layout({
    title: `Relay · ${title}`,
    bodyClass: 'view-auth',
    body: `<main class="auth"><div class="auth-card">
      <h1 class="wordmark">${esc(status)}</h1>
      <p class="auth-sub">${esc(message)}</p>
      <a class="pill pill-quiet" href="${esc(backHref)}">${esc(backLabel)}</a>
    </div></main>`,
  });
}

module.exports = {
  BODY_MAX,
  LIST_VIEWS,
  normalizeListView,
  STARTER_MESSAGE_MAX,
  SHARE_MESSAGE_MAX,
  DEFAULT_SHARE_MESSAGE,
  AGENT_TITLE_MAX,
  shareMessageText,
  DEFAULT_STARTER_MESSAGE,
  STARTER_OPTIONS,
  replyExcerpt,
  renderStarterMessage,
  bootMarkSvg,
  splitMarkBubbles,
  starterTemplates,
  starterOptionsFor,
  reactionChips,
  shareMessage,
  agentsMarkdown,
  agentLine,
  agentSetupMessage,
  appPage,
  forgotPage,
  recoveryPage,
  settingsPane,
  harnessPane,
  plansPage,
  landingPage,
  guidePage,
  feedbackPage,
  publicChatsPage,
  sharedChatPage,
  authPage,
  errorPage,
  newChatPane,
  chatSettingsPane,
  keysPane,
  adminPane,
  registerPage,
  threadPane,
  threadMessageItems,
  sidebar,
  INVITE_MESSAGE,
  inviteText,
  RETENTION_OPTIONS,
  retentionLabel,
  retentionGlance,
  quickChatLabel,
  quickNewChatPane,
  AGENT_NAME_MAX,
};
