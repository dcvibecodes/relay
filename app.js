'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const pkg = require('./package.json');
const express = require('express');
const compression = require('compression');

const { openDatabase } = require('./db');
const { createStore } = require('./store');
const {
  nowIso,
  hashPassword,
  verifyPassword,
  sha256,
  hashesMatch,
  generateApiKey,
  generateRecoveryCode,
  generateToken,
  RateLimiter,
} = require('./auth');
const { activeKeys, nextKeyId, nextKeyIdAfterRemoval, resolveTurn } = require('./turn');
const { agentLine, agentsMarkdown, appPage, authPage, registerPage, adminPane, forgotPage, recoveryPage, settingsPane, harnessPane, plansPage, errorPage, landingPage, guidePage, feedbackPage, publicChatsPage, sharedChatPage, newChatPane, quickNewChatPane, chatSettingsPane, keysPane, threadPane, threadMessageItems, sidebar, reactionChips, replyExcerpt, BODY_MAX, STARTER_MESSAGE_MAX, SHARE_MESSAGE_MAX, AGENT_TITLE_MAX, AGENT_NAME_MAX, STARTER_OPTIONS, starterOptionsFor, shareMessageText, RETENTION_OPTIONS, retentionLabel, normalizeListView } = require('./views');
const { esc } = require('./render');
const {
  MAX_UPLOAD_BYTES,
  validateAttachment,
  attachmentErrorText,
  contentDisposition,
  readMultipart,
} = require('./attachments');
const { optimizeUploadedFile } = require('./compression');
const { getVapidKeys, sendPush, fromB64u, isAllowedPushEndpoint } = require('./push');
const { parseTrafficExclusions, isExcludedIp } = require('./traffic-filter');
const { REACTIONS, REACTION_KEYS, REACTION_BY_KEY, isValidReaction } = require('./reactions');
const { resolveMentions } = require('./mentions');
const { createActiveChatPresence } = require('./active-chat');
const { createLiveThinking, retainedShape } = require('./live-thinking');
const { createLinkPreviewService } = require('./link-previews');
const { createHarnessClient } = require('./harness');
const relayGuide = require('./relay-guide');
const { isIosManifestRequest, manifestFor, resolveManifestTheme } = require('./manifest');
const { THEME_COOKIE } = require('./theme-colors');
const planRules = require('./plans');

const SESSION_COOKIE = 'relay_session';
const CHAT_TABS = ['chats', 'docs'];

function savedChatTab(req) {
  if (!req.owner) return '';
  const value = parseCookies(req)[`relay_chat_tab_${req.owner.id}`];
  if (value === 'quick' || value === 'private' || value === 'public') return 'chats';
  return CHAT_TABS.includes(value) ? value : '';
}
const TITLE_MAX = 80;
const STORAGE_LIMIT_BYTES = Number(relayGuide.plans.free.storage_mb) * 1024 * 1024;
const PRO_STORAGE_LIMIT_BYTES = Number(relayGuide.plans.pro.storage_mb) * 1024 * 1024;
const PLAN_NAMES = ['free', 'pro', 'max'];
function normalizePlan(value) {
  return PLAN_NAMES.includes(value) ? value : 'free';
}
function planStorageLimitBytes(plan) {
  return normalizePlan(plan) === 'free' ? STORAGE_LIMIT_BYTES : PRO_STORAGE_LIMIT_BYTES;
}
function displayStorageLimit(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${Math.round((bytes / (1024 * 1024 * 1024)) * 10) / 10} GB`;
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}
function storageLimitMessageFor(owner) {
  const limit = ownerStorageLimitBytes(owner);
  return `Storage is full (${displayStorageLimit(limit)} on this plan). Delete chats or files to free space, or ask about Relay Pro for 1 GB.`;
}
function ownerStorageLimitBytes(owner) {
  if (!owner) return STORAGE_LIMIT_BYTES;
  if (owner.is_admin) return Number.MAX_SAFE_INTEGER;
  const override = Number(owner.storage_limit_bytes);
  if (Number.isFinite(override) && override > 0) return override;
  return planStorageLimitBytes(owner.plan);
}
const PAGE_MESSAGE_LIMIT = 50;
const STORAGE_LIMIT_MESSAGE =
  'Storage is full. Delete chats or files to free space, or ask about Relay Pro for 1 GB.';

function parseCookies(req) {
  const header = req.headers.cookie;
  const jar = {};
  if (!header) return jar;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    try {
      jar[name] = decodeURIComponent(raw);
    } catch {
      jar[name] = raw;
    }
  }
  return jar;
}

function serializeCookie(name, value, { maxAge, secure } = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax'];
  if (typeof maxAge === 'number') bits.push(`Max-Age=${Math.floor(maxAge)}`);
  if (secure) bits.push('Secure');
  return bits.join('; ');
}

function safeNextPath(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\r\n]/.test(raw)) return '';
  try {
    const parsed = new URL(raw, 'http://relay.local');
    if (parsed.origin !== 'http://relay.local') return '';
    return parsed.pathname + parsed.search + parsed.hash;
  } catch {
    return '';
  }
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false;
  return hashesMatch(sha256(a), sha256(b));
}

function cleanBody(value) {
  if (typeof value !== 'string') return null;
  const body = value.replace(/\r\n?/g, '\n').trim();
  if (body === '' || body.length > BODY_MAX) return null;
  return body;
}

const WEAK_PASSWORDS = new Set(['password', 'password1', 'passw0rd', '1234567890', 'qwertyuiop', 'letmein123', 'relay12345', 'admin12345']);

/** What is wrong with this password, or null when it is fine. */
function passwordProblem(password, username) {
  if (password.length < 10) return 'Use at least 10 characters.';
  const lower = password.toLowerCase();
  if (WEAK_PASSWORDS.has(lower)) return 'That password is too easy to guess.';
  if (username && lower.includes(String(username).toLowerCase())) return 'Do not put the username inside the password.';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((rule) => rule.test(password)).length;
  if (classes < 2) return 'Mix upper case, lower case, digits or symbols.';
  return null;
}

function titleFromTopic(topic) {
  const firstLine = topic.split('\n').map((line) => line.trim()).find((line) => line !== '') || 'Untitled';
  const collapsed = firstLine.replace(/\s+/g, ' ');
  return collapsed.length > TITLE_MAX ? `${collapsed.slice(0, TITLE_MAX - 1).trimEnd()}…` : collapsed;
}

function cleanTitle(value) {
  if (typeof value !== 'string') return null;
  const title = value.replace(/\s+/g, ' ').trim();
  if (title === '' || title.length > TITLE_MAX) return null;
  return title;
}

const AGENT_NAME_PATTERN = /^[\p{L}\p{N} ._()+&-]+$/u;
const RESERVED_AGENT_NAMES = new Set(['dc', 'system', 'deleted', 'relay', 'owner', 'you', 'admin']);

function cleanAgentName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function agentNameProblem(rawName, { owner = null, keys = [], keyId = null } = {}) {
  const name = cleanAgentName(rawName);
  if (!name) return 'required';
  if (name.length > AGENT_NAME_MAX) return 'too_long';
  if (!AGENT_NAME_PATTERN.test(name)) return 'invalid';
  const lower = name.toLowerCase();
  const ownerNames = [owner && owner.display_name, owner && owner.username]
    .map((value) => cleanAgentName(value).toLowerCase())
    .filter(Boolean);
  if (RESERVED_AGENT_NAMES.has(lower) || ownerNames.includes(lower)) return 'reserved';
  const clash = (Array.isArray(keys) ? keys : []).some(
    (key) =>
      key &&
      !key.revoked_at &&
      (keyId == null || Number(key.id) !== Number(keyId)) &&
      cleanAgentName(key.name).toLowerCase() === lower,
  );
  return clash ? 'duplicate' : '';
}

function agentNameErrorMessage(problem, name = '') {
  if (problem === 'required') return 'A key needs a display name.';
  if (problem === 'too_long') return `A display name can be at most ${AGENT_NAME_MAX} characters.`;
  if (problem === 'invalid') return 'Use letters, numbers, spaces, and . _ ( ) + - & only.';
  if (problem === 'reserved') return 'That display name is reserved. Choose a different name.';
  if (problem === 'duplicate') return `A key named "${name}" already exists. Choose a different name, or revoke the existing key first.`;
  return '';
}

function latestKeyRenames(rows = []) {
  const latest = {};
  for (const row of rows) {
    if (row && !latest[row.key_id]) latest[row.key_id] = row;
  }
  return latest;
}

function cleanAgentTitle(value) {
  if (typeof value !== 'string') return null;
  const title = value
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["“”]+|["“”]+$/g, '')
    .trim();
  if (title === '' || title.length > AGENT_TITLE_MAX) return null;
  return title;
}

const PLACEHOLDER_TITLES = new Set([
  'untitled',
  'new chat',
  'new quick chat',
  'quick chat',
  'chat',
  'conversation',
  'new conversation',
  'topic',
  'test',
  'pending',
]);

function explicitCreationTitle(value, cleaner = cleanAgentTitle) {
  const title = cleaner(value);
  if (!title) return null;
  const key = title.toLowerCase().replace(/[.!?]+$/, '').trim();
  return PLACEHOLDER_TITLES.has(key) ? null : title;
}

function participantIdsFromBody(raw) {
  if (raw === undefined) return null;
  const values = Array.isArray(raw) ? raw : [raw];
  const ids = [];
  for (const value of values) {
    const id = Number(value);
    if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function activeParticipantSelection(activeKeys, requestedIds) {
  if (requestedIds === null) return activeKeys.slice();
  const wanted = new Set(requestedIds);
  return activeKeys.filter((key) => wanted.has(key.id));
}

function resolveAgentReference(value, activeKeys) {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return activeKeys.find((key) => key.id === value) || null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const byName = activeKeys.find((key) => key.name.toLowerCase() === trimmed.toLowerCase());
    if (byName) return byName;
    if (/^\d+$/.test(trimmed)) return activeKeys.find((key) => key.id === Number(trimmed)) || null;
  }
  return null;
}

const GROUP_NAME_MAX = 60;

function cleanGroupName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim();
  if (!name || name.length > GROUP_NAME_MAX) return null;
  return name;
}

function safeReturnPath(value, fallback) {
  if (typeof value !== 'string') return fallback;
  const path = value.trim();
  if (!path.startsWith('/') || path.startsWith('//') || /[\r\n]/.test(path)) return fallback;
  return path;
}

function redirectWithQuery(res, returnTo, key, value, fallback = '/start') {
  return redirectWithParams(res, returnTo, { [key]: value }, fallback);
}

function chatReturnTarget(returnTo, chatId) {
  const base = safeReturnPath(returnTo, `/chats/${chatId}`);
  const path = base.split(/[?#]/)[0];
  if (path === '/start' || path === `/chats/${chatId}` || path === `/chats/${chatId}/settings`) return base;
  return `/chats/${chatId}`;
}

function redirectWithParams(res, returnTo, params, fallback = '/start') {
  const base = safeReturnPath(returnTo, fallback);
  const hashAt = base.indexOf('#');
  const hash = hashAt === -1 ? '' : base.slice(hashAt);
  const beforeHash = hashAt === -1 ? base : base.slice(0, hashAt);
  const qAt = beforeHash.indexOf('?');
  const pathname = qAt === -1 ? beforeHash : beforeHash.slice(0, qAt);
  const search = new URLSearchParams(qAt === -1 ? '' : beforeHash.slice(qAt + 1));
  for (const key of ['error', 'shortened', 'deleted', 'notice', 'message_retention', 'chat_retention']) search.delete(key);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) search.set(key, String(value));
  }
  const query = search.toString();
  res.redirect(`${pathname}${query ? `?${query}` : ''}${hash}`);
}

function createApp(options = {}) {
  const dbPath = options.dbPath ?? process.env.RELAY_DB ?? path.join(process.cwd(), 'data', 'relay.db');
  const secureCookies = options.secureCookies ?? process.env.RELAY_SECURE_COOKIES === '1';
  const sessionTtlMs = (options.sessionDays ?? 30) * 24 * 60 * 60 * 1000;

  const db = openDatabase(dbPath);
  const store = createStore(db);

  function resolveChatGroup(ownerId, value) {
    if (typeof value === 'number' && Number.isInteger(value)) return store.getChatGroup(ownerId, value) || null;
    if (typeof value !== 'string') return null;
    const cleaned = value.replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    if (/^\d+$/.test(cleaned)) {
      const byId = store.getChatGroup(ownerId, Number(cleaned));
      if (byId) return byId;
    }
    return store.findChatGroupByName(ownerId, cleaned) || null;
  }

  function hasGroupField(value) {
    if (value === undefined || value === null) return false;
    if (typeof value === 'string' || typeof value === 'number') return String(value).trim() !== '';
    return true;
  }

  function chatGroupInfo(ownerId, chat) {
    if (!chat || !chat.group_id) return null;
    const group = store.getChatGroup(ownerId, chat.group_id);
    return group ? { id: group.id, name: group.name } : null;
  }
  const uploadsDir = path.resolve(
    options.uploadsDir ??
      process.env.RELAY_UPLOADS_DIR ??
      (dbPath === ':memory:'
        ? fs.mkdtempSync(path.join(os.tmpdir(), 'relay-uploads-'))
        : path.join(path.dirname(path.resolve(dbPath)), 'uploads')),
  );
  fs.mkdirSync(uploadsDir, { recursive: true });

  let trafficErrorLogged = false;
  let trafficExclusions = [];
  try {
    const stored = store.getMeta('traffic_excluded_ips');
    const parsed = stored ? JSON.parse(stored) : [];
    if (Array.isArray(parsed)) {
      const texts = parsed.map((rule) => (typeof rule === 'string' ? rule : rule && rule.text)).filter(Boolean);
      trafficExclusions = parseTrafficExclusions(texts.join('\n')).rules;
    }
  } catch {
    trafficExclusions = [];
  }
  const pushFetch = options.fetch || fetch;
  const pendingPush = new Set();

  function attachmentPath(storedName) {
    const name = path.basename(String(storedName || ''));
    const full = path.resolve(uploadsDir, name);
    if (!full.startsWith(`${uploadsDir}${path.sep}`)) throw new Error('invalid attachment path');
    return full;
  }

  function saveAttachmentFile(validated) {
    const full = attachmentPath(validated.storedName);
    fs.writeFileSync(full, validated.buffer, { flag: 'wx', mode: 0o600 });
    return full;
  }

  async function storeAttachmentFile(validated) {
    const full = saveAttachmentFile(validated);
    try {
      const result = await optimizeUploadedFile(full, validated.filename, validated.mimeType);
      validated.size = result.size;
      validated.storedSize = result.storedSize;
      validated.originalSize = result.originalSize;
      validated.compression = result.compression;
      validated.optimization = result.optimization;
      try {
        fs.chmodSync(full, 0o600);
      } catch {
        /* permissions are best-effort after an external compressor wrote the file */
      }
      return full;
    } catch (error) {
      removeAttachmentFile(validated.storedName);
      throw error;
    }
  }

  function removeAttachmentFile(storedName) {
    try {
      fs.unlinkSync(attachmentPath(storedName));
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('relay: could not remove attachment:', error.message);
    }
  }

  function removeAttachmentFiles(names) {
    for (const name of names || []) removeAttachmentFile(name);
  }

  function attachmentFileExists(attachment) {
    try {
      fs.accessSync(attachmentPath(attachment.stored_name));
      return true;
    } catch {
      return false;
    }
  }

  function readAttachmentBuffer(attachment) {
    const data = fs.readFileSync(attachmentPath(attachment.stored_name));
    if (attachment.compression === 'gzip') return zlib.gunzipSync(data);
    return data;
  }

  function sendAttachment(res, attachment) {
    if (!attachmentFileExists(attachment)) return false;
    const data = readAttachmentBuffer(attachment);
    res.set({
      'Content-Type': attachment.mime_type,
      'Content-Disposition': contentDisposition(attachment.filename),
      'Content-Length': String(data.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
    return true;
  }

  function textBytes(value) {
    return Buffer.byteLength(String(value ?? ''), 'utf8');
  }

  function storageInfo(owner) {
    const usedBytes = store.storageBytesForOwner(owner.id);
    const isAdmin = Boolean(owner.is_admin);
    const limitBytes = ownerStorageLimitBytes(owner);
    return {
      usedBytes,
      limitBytes,
      isAdmin,
      plan: normalizePlan(owner.plan),
      full: !isAdmin && usedBytes >= limitBytes,
    };
  }

  function canStore(owner, additionalBytes) {
    if (owner.is_admin) return true;
    const limit = ownerStorageLimitBytes(owner);
    return store.storageBytesForOwner(owner.id) + Math.max(0, Number(additionalBytes) || 0) <= limit;
  }

  function attachMessageMetadata(ownerId, chatId, messages) {
    const attachments = store.listAttachmentsByChat(ownerId, chatId);
    const reactions = store.listMessageReactions(ownerId, chatId);
    const mentions = store.listMessageMentions(ownerId, chatId);
    const attachmentsByMessage = new Map();
    for (const attachment of attachments) {
      if (!attachmentsByMessage.has(attachment.message_id)) attachmentsByMessage.set(attachment.message_id, []);
      attachmentsByMessage.get(attachment.message_id).push(attachment);
    }
    const reactionsByMessage = new Map();
    for (const reaction of reactions) {
      if (!reactionsByMessage.has(reaction.message_id)) reactionsByMessage.set(reaction.message_id, []);
      reactionsByMessage.get(reaction.message_id).push(reaction);
    }
    const mentionsByMessage = new Map();
    for (const mention of mentions) {
      if (!mentionsByMessage.has(mention.message_id)) mentionsByMessage.set(mention.message_id, []);
      mentionsByMessage.get(mention.message_id).push(mention);
    }
    return messages.map((message) => ({
      ...message,
      attachments: attachmentsByMessage.get(message.id) || [],
      reactions: reactionsByMessage.get(message.id) || [],
      mentions: mentionsByMessage.get(message.id) || [],
      link_previews: message.deleted_at ? [] : linkPreviews.previewsForMessage(message.body, { ownerId, chatId }),
    }));
  }

  function messagesWithAttachments(ownerId, chatId) {
    return attachMessageMetadata(ownerId, chatId, store.listMessages(ownerId, chatId));
  }

  /** Insert a message, resolve its @mentions against the chat's active participants, and record attention. */
  function insertMessageWithMentions(message) {
    const saved = store.insertMessage(message);
    const participants = store.listChatParticipantKeys(message.ownerId, message.chatId);
    const mentions = resolveMentions(saved.body, participants);
    if (mentions.length) store.addMessageMentions(message.ownerId, message.chatId, saved.id, mentions);
    const attentionTargets = new Map();
    const addTarget = (keyId, source) => {
      if (keyId == null || keyId === message.authorKeyId) return;
      if (!attentionTargets.has(keyId)) attentionTargets.set(keyId, new Set());
      attentionTargets.get(keyId).add(source);
    };
    for (const mention of mentions) addTarget(mention.keyId, 'mention');
    if (message.replyToMessageId) {
      const parent = store.getMessageForOwner(message.ownerId, message.chatId, Number(message.replyToMessageId));
      if (parent) addTarget(parent.author_key_id, 'reply');
    }
    if (attentionTargets.size) {
      store.addMessageAttention(
        message.ownerId,
        message.chatId,
        saved.id,
        Array.from(attentionTargets.entries()).map(([keyId, sources]) => ({
          keyId,
          source: Array.from(sources).join(','),
        })),
      );
    }
    // A direct reply to an attention message resolves that item for its author.
    if (message.authorKeyId != null && message.replyToMessageId) {
      store.resolveMessageAttentionOnReply({
        ownerId: message.ownerId,
        chatId: message.chatId,
        keyId: message.authorKeyId,
        messageId: Number(message.replyToMessageId),
      });
    }
    saved.mentions = mentions.map((mention) => ({ key_id: mention.keyId, name: mention.name }));
    return saved;
  }

  function apiMentionsShape(rows = []) {
    return (rows || []).map((row) => ({ id: row.key_id, name: row.name }));
  }

  function messagePageWithAttachments(ownerId, chatId, opts = {}) {
    const page = store.listMessagesPage(ownerId, chatId, {
      before: opts.before,
      limit: opts.limit || PAGE_MESSAGE_LIMIT,
    });
    return {
      messages: attachMessageMetadata(ownerId, chatId, page.messages),
      hasOlder: page.hasOlder,
      oldestId: page.oldestId,
      newestId: page.newestId,
    };
  }

  function copyIsoTime(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toISOString() : String(value || '');
  }

  function copyAttachmentLines(attachments = []) {
    return (attachments || [])
      .map((attachment) => `[Attachment: ${attachment.filename}${attachment.deleted_at ? ' (deleted)' : ''}]`)
      .join('\n');
  }

  /** Exact clipboard text for one message: raw markdown body first, then attachment filename lines. */
  function copyMessageText(message) {
    const body = String(message.body ?? '');
    const parts = [];
    if (body.trim() !== '') parts.push(body);
    const attachments = copyAttachmentLines(message.attachments || []);
    if (attachments) parts.push(attachments);
    return parts.join('\n\n');
  }

  function copyReplyLine(message, ownerName = '') {
    if (!message || !message.reply_to_message_id || !message.reply_id) return '';
    const replyAuthor =
      message.reply_author_kind === 'owner' ? ownerName || message.reply_author_name || '' : message.reply_author_name || '';
    const deleted = message.reply_deleted_at ? ' (deleted)' : '';
    return `Replying to ${replyAuthor}${deleted}: ${replyExcerpt(message.reply_body)}`;
  }

  function copyReactionsLine(rows = []) {
    const byKey = new Map();
    for (const row of rows || []) {
      if (!REACTION_BY_KEY[row.reaction]) continue;
      if (!byKey.has(row.reaction)) byKey.set(row.reaction, []);
      const name = row.display_name || row.actor_name || '';
      if (name) byKey.get(row.reaction).push(name);
    }
    const parts = [];
    for (const reaction of REACTIONS) {
      const actors = byKey.get(reaction.key);
      if (actors && actors.length) parts.push(`${reaction.label}: ${actors.join(', ')}`);
    }
    return parts.length ? `Reactions: ${parts.join('; ')}` : '';
  }

  /** Full markdown transcript for a chat: title, participants, then every message in order. */
  function copyChatText({ chat, messages, keys = [], ownerName = '' }) {
    const participants = [ownerName ? `${ownerName} (you)` : 'You'];
    for (const key of keys || []) {
      if (key && key.name) participants.push(key.name);
    }
    const header = `# ${String(chat.title || 'Chat')}\n\nParticipants: ${participants.join(', ')}`;
    const blocks = (messages || []).map((message) => {
      const mine = message.author_kind === 'owner';
      const name = mine && ownerName ? ownerName : message.author_name || '';
      const deleted = Boolean(message.deleted_at);
      let block = `**${name}** · ${copyIsoTime(message.created_at)}${deleted ? ' · deleted' : ''}`;
      const replyLine = copyReplyLine(message, ownerName);
      if (replyLine) block += `\n${replyLine}`;
      const body = String(message.body ?? '');
      if (body.trim() !== '') block += `\n\n${body}`;
      const extras = [];
      const attachmentLines = copyAttachmentLines(message.attachments || []);
      if (attachmentLines) extras.push(attachmentLines);
      if (!deleted) {
        const reactions = copyReactionsLine(message.reactions || []);
        if (reactions) extras.push(reactions);
      }
      if (extras.length) block += `\n\n${extras.join('\n')}`;
      return block;
    });
    return blocks.length ? `${header}\n\n---\n\n${blocks.join('\n\n---\n\n')}` : header;
  }

  function apiReactionsShape(rows = []) {
    const shape = {};
    for (const key of REACTION_KEYS) shape[key] = { count: 0, actors: [] };
    for (const row of rows) {
      if (!shape[row.reaction]) continue;
      shape[row.reaction].count += 1;
      shape[row.reaction].actors.push({
        actor_kind: row.actor_kind,
        actor_key_id: row.actor_kind === 'agent' && row.actor_key_id != null ? row.actor_key_id : null,
        name: row.display_name ?? row.actor_name,
      });
    }
    return shape;
  }

  function apiReactionError(req, res, status, error, message) {
    return res.status(status).json({
      error,
      message,
      agents_md: `${baseUrlOf(req)}/agents.md`,
    });
  }

  function reactionRouteTarget(req, res) {
    const ownerId = req.apiKey.owner_id;
    const chatId = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const chat = store.getChatForParticipant(ownerId, chatId, req.apiKey.id);
    if (!chat) {
      apiReactionError(
        req,
        res,
        404,
        'chat_not_found',
        'This chat does not exist in your account, or your key is not a participant in it.',
      );
      return null;
    }
    if (chat.status !== 'open') {
      apiReactionError(req, res, 409, 'chat_closed', 'This chat is closed, so nobody can react in it.');
      return null;
    }
    const message =
      Number.isSafeInteger(messageId) && messageId > 0 ? store.getMessageForOwner(ownerId, chatId, messageId) : null;
    if (!message) {
      apiReactionError(req, res, 404, 'message_not_found', 'That message does not exist in this chat.');
      return null;
    }
    if (message.deleted_at) {
      apiReactionError(
        req,
        res,
        409,
        'message_deleted',
        'That message was deleted, so it cannot be reacted to.',
      );
      return null;
    }
    return { ownerId, chatId, messageId, message };
  }

  function replyTargetFromBody(raw, ownerId, chatId) {
    if (raw === undefined || raw === null) return { id: null };
    const text = String(raw).trim();
    if (text === '') return { id: null };
    if (!/^\d+$/.test(text)) return { error: 'unknown_reply_to' };
    const id = Number(text);
    if (!Number.isSafeInteger(id) || id <= 0) return { error: 'unknown_reply_to' };
    const target = store.getMessageForOwner(ownerId, chatId, id);
    if (!target) return { error: 'unknown_reply_to' };
    return { id: target.id, target };
  }

  function replyAuthorName(row, owner) {
    if (!row) return '';
    return row.author_kind === 'owner' ? (owner && owner.display_name) || row.author_name : row.author_name;
  }

  function apiReplyForParent(parent, owner) {
    if (!parent) return null;
    return {
      id: parent.id,
      author: replyAuthorName(parent, owner),
      author_kind: parent.author_kind,
      excerpt: previewOf(parent.body || ''),
      at: parent.created_at,
      deleted: Boolean(parent.deleted_at),
    };
  }

  function apiReplyShape(message, owner) {
    if (!message || !message.reply_id) return null;
    return apiReplyForParent(
      {
        id: message.reply_id,
        author_kind: message.reply_author_kind,
        author_name: message.reply_author_name,
        body: message.reply_body,
        created_at: message.reply_created_at,
        deleted_at: message.reply_deleted_at,
      },
      owner,
    );
  }

  function chatTurn(chat, keys) {
    return chat && chat.mode !== 'free' ? resolveTurn(chat, keys) : null;
  }

  function searchJumpFor(req, chat) {
    const rawMessage = Array.isArray(req.query.message) ? '' : req.query.message;
    const targetId = Number(rawMessage);
    if (!Number.isSafeInteger(targetId) || targetId <= 0) return null;
    const message = store.getMessageForOwner(req.owner.id, chat.id, targetId);
    if (!message || message.deleted_at) return null;
    const rawQuery = Array.isArray(req.query.q) ? '' : req.query.q;
    return { id: message.id, query: String(rawQuery ?? '').trim().slice(0, 200) };
  }

  function threadPaneFor(req, chat, { notice = '', clientToken = null, before = null, limit = PAGE_MESSAGE_LIMIT, showLatestLink = false, aroundMessageId = null, searchQuery = '', quickToken = '', backHref = '' } = {}) {
    const keys = store.listChatParticipantKeys(req.owner.id, chat.id);
    const defaultBinding = store.getDefaultHarnessBinding(req.owner.id);
    if (!notice && defaultBinding && keys.some((key) => Number(key.id) === Number(defaultBinding.relay_key_id))) {
      const blocked = defaultModelBlockedReason(req.entitlement, req.allowanceUsage || null);
      if (blocked === 'trial_ended') notice = 'Trial ended. Default agent needs Relay Pro or Relay Max.';
      else if (blocked === 'allowance_exhausted') {
        const reset = req.entitlement && req.entitlement.allowance && req.entitlement.allowance.resetsAt ? req.entitlement.allowance.resetsAt.slice(0, 10) : '';
        notice = `Default model limit reached. Resets${reset ? ` on ${reset}` : ' at the start of next month'}.`;
      } else if (blocked === 'default_model_unavailable' || blocked === 'default_model_not_allowed' || blocked === 'harness_not_allowed') {
        notice = 'Default agent is not available right now.';
      }
    }
    const share = store.getShare(req.owner.id, chat.id);
    const baseUrl = baseUrlOf(req);
    const targetId = aroundMessageId ? Number(aroundMessageId) : null;
    const page = messagePageWithAttachments(req.owner.id, chat.id, {
      before: targetId ? targetId + 1 : before,
      limit,
    });
    const latestId = store.latestMessageId(req.owner.id, chat.id);
    const showLatest = Boolean(showLatestLink || (targetId && Number(page.newestId || 0) < latestId));
    const unreadAfterId = chat.owner_last_read_message_id ?? 0;
    const unreadEarlier = Boolean(
      page.hasOlder && page.oldestId !== null && page.oldestId !== undefined && Number(unreadAfterId) < Number(page.oldestId),
    );
    let searchMatchIds = null;
    if (targetId && searchQuery) {
      const needle = searchQuery.toLowerCase();
      searchMatchIds = page.messages
        .filter((message) => !message.deleted_at && String(message.body || '').toLowerCase().indexOf(needle) !== -1)
        .map((message) => String(message.id));
    }
    return threadPane({
      chat,
      chatSummary: store.getChatSummary(req.owner.id, chat.id),
      messages: page.messages,
      keys,
      turn: chatTurn(chat, keys),
      unreadAfterId,
      unreadEarlier,
      ownerName: req.owner.display_name,
      baseUrl,
      starterOptions: starterOptionsFor(req.owner, baseUrl, chat.mode, chat.id),
      clientToken: clientToken || generateToken(),
      pasteClientToken: generateToken(),
      shareToken: share ? share.token : '',
      shareNote: shareMessageText(req.owner),
      csrf: req.csrf,
      notice,
      storage: storageInfo(req.owner),
      hasOlder: page.hasOlder,
      oldestId: page.oldestId,
      showLatestLink: showLatest,
      searchMatchIds,
      chatRetentionDays: req.owner.chat_retention_days ?? null,
      messageRetentionDays: req.owner.message_retention_days ?? null,
      quickRetentionDays: quickRetentionDaysFor(req.owner),
      quickToken,
      backHref,
      ownerDisplayName: req.owner.display_name,
    });
  }

  function listViewFromReturnTo(returnTo) {
    try {
      const url = new URL(String(returnTo || '/start'), 'http://relay.local');
      const view = url.searchParams.get('view');
      if (view === 'docs' || view === 'shared' || view === 'closed') return view;
      if (/^\/chats\/\d+/.test(url.pathname)) {
        const nested = url.searchParams.get('return_to');
        if (nested) return listViewFromReturnTo(nested);
      }
      return 'chats';
    } catch {
      return 'chats';
    }
  }
  function sidebarHtmlFor(req, { activeId = -1, returnTo = '', chatStatus = '' } = {}) {
    return sidebar({
      chats: store.listChats(req.owner.id),
      docs: store.listDocsForOwner(req.owner.id),
      groups: store.listChatGroups(req.owner.id),
      agentKeys: store.listActiveKeys(req.owner.id),
      ownerId: req.owner ? req.owner.id : null,
      activeId,
      csrf: req.csrf,
      chatStatus,
      returnTo,
      storage: storageInfo(req.owner),
      retentionDays: req.owner ? req.owner.chat_retention_days || null : null,
      quickRetentionDays: req.owner ? quickRetentionDaysFor(req.owner) : 7,
      quickOpenOn: Boolean(req.owner && req.owner.quick_open_on),
      initialTab: savedChatTab(req),
      mobileNavPill: req.owner
        ? {
            enabled: Boolean(req.owner.mobile_nav_pill),
            x: req.owner.mobile_nav_pill_x,
            y: req.owner.mobile_nav_pill_y,
          }
        : null,
      baseUrl: baseUrlOf(req),
      listView: listViewFromReturnTo(returnTo),
    });
  }

  function safeReturnTo(raw, fallback) {
    const value = typeof raw === 'string' ? raw : '';
    return value.startsWith('/') && !value.startsWith('//') ? value : fallback;
  }

  function parsePageQuery(query = {}) {
    const beforeNumber = Number(query.before);
    const before = Number.isFinite(beforeNumber) && beforeNumber > 0 ? beforeNumber : null;
    const limitNumber = Number(query.limit);
    const limit = Number.isFinite(limitNumber) && limitNumber > 0 ? Math.min(100, Math.floor(limitNumber)) : PAGE_MESSAGE_LIMIT;
    return { before, limit };
  }

  function apiKeyChatState(chat, stat = null) {
    const latest = Number(
      stat && stat.latest_message_id != null
        ? stat.latest_message_id
        : chat && chat.latest_message_id != null
          ? chat.latest_message_id
          : 0,
    ) || 0;
    const lastSeen = Number(stat && stat.last_seen_message_id != null ? stat.last_seen_message_id : 0) || 0;
    const unread = Number(stat && stat.unread_count != null ? stat.unread_count : 0) || 0;
    const attention = Number(stat && stat.attention_count != null ? stat.attention_count : 0) || 0;
    const unresolved = Number(stat && stat.unresolved_attention_count != null ? stat.unresolved_attention_count : 0) || 0;
    return {
      latest_message_id: latest,
      last_seen_message_id: lastSeen,
      unread_count: unread,
      needs_check: unread > 0,
      attention_count: attention,
      unresolved_attention: unresolved > 0,
      unresolved_attention_count: unresolved,
    };
  }

  function apiChatShape(chat, keys, keyId, group = null, unread = null) {
    const free = chat.mode === 'free';
    const turn = chatTurn(chat, keys);
    const open = chat.status === 'open';
    return {
      id: chat.id,
      title: chat.title,
      status: chat.status,
      created_at: chat.created_at,
      updated_at: chat.updated_at,
      mode: chat.mode === 'free' ? 'free' : 'turn',
      pinned: Boolean(chat.pinned),
      quick: Boolean(chat.is_quick),
      shared: Boolean(chat.share_token),
      title_owner_set: Boolean(chat.title_owner_set),
      title_initialized: Boolean(chat.title_initialized),
      group: group || null,
      participants: keys.map((key) => ({ id: key.id, name: key.name })),
      current_turn: !free && turn ? { key_id: turn.key_id, name: turn.name } : null,
      holder_revoked: !free && Boolean(turn && turn.holder_revoked),
      your_turn: free ? open : Boolean(turn && turn.key_id === keyId),
      ...apiKeyChatState(chat, unread),
    };
  }

  function apiAttachment(attachment, chatId, base) {
    const deleted = Boolean(attachment.deleted_at);
    const item = {
      id: attachment.id,
      filename: attachment.filename,
      mime_type: attachment.mime_type,
      size: attachment.size,
      kind: attachment.kind,
      deleted,
    };
    if (deleted) {
      item.deleted_by = attachment.deleted_by_name || '';
      return item;
    }
    item.download_url = `${base}/api/chats/${chatId}/attachments/${attachment.id}`;
    if (attachment.kind === 'md' || attachment.kind === 'txt' || attachment.kind === 'csv') {
      item.text_url = `${base}/api/chats/${chatId}/attachments/${attachment.id}/text`;
    }
    return item;
  }

  function uploadedAttachment(req) {
    const files = (Array.isArray(req.files) ? req.files : []).filter(
      (file) => String(file.filename || '').trim() !== '',
    );
    if (files.length > 1) return { error: 'attachment_multiple' };
    if (files.length === 0) return { file: null };
    try {
      return { file: validateAttachment(files[0]) };
    } catch (error) {
      return { error: error.code || 'attachment_invalid' };
    }
  }

  function cleanupStagedAttachments() {
    const cutoff = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    for (const row of store.listStagedBefore(cutoff)) {
      removeAttachmentFile(row.stored_name);
      store.deleteStagedAttachment(row.owner_id, row.token);
    }
  }

  function stagedAttachmentFor(ownerId, token, expectedChatId) {
    const staged = token ? store.getStagedAttachment(token) : null;
    if (!staged || staged.owner_id !== ownerId) return { error: 'attachment_invalid' };
    if (expectedChatId === null) {
      if (staged.chat_id !== null) return { error: 'attachment_invalid' };
    } else if (staged.chat_id !== expectedChatId) {
      return { error: 'attachment_invalid' };
    }
    if (!attachmentFileExists(staged)) {
      store.deleteStagedAttachment(ownerId, staged.token);
      return { error: 'attachment_invalid' };
    }
    return { staged };
  }

  function attachStagedToMessage(ownerId, staged, chatId, messageId) {
    store.insertAttachment({
      ownerId,
      chatId,
      messageId,
      filename: staged.filename,
      storedName: staged.stored_name,
      mimeType: staged.mime_type,
      size: staged.size,
      storedSize: staged.stored_size,
      originalSize: staged.original_size,
      compression: staged.compression,
      optimization: staged.optimization,
      kind: staged.kind,
    });
    store.deleteStagedAttachment(ownerId, staged.token);
  }

  cleanupStagedAttachments();
  try {
    const keep = new Set(store.allStoredAttachmentNames());
    for (const name of fs.readdirSync(uploadsDir)) {
      if (!keep.has(name)) removeAttachmentFile(name);
    }
  } catch (error) {
    console.error('relay: could not clean orphan attachments:', error.message);
  }
  const stagedCleanupTimer = setInterval(cleanupStagedAttachments, 10 * 60 * 1000);
  if (typeof stagedCleanupTimer.unref === 'function') stagedCleanupTimer.unref();

  const RETENTION_DAYS = RETENTION_OPTIONS.map((option) => option.days).filter(Boolean);
  const QUICK_RETENTION_DAYS = [7, 30, 0];
  function retentionCutoff(days) {
    return new Date(Date.now() - days * 86400000).toISOString();
  }
  function quickRetentionDaysFor(owner) {
    const raw = Number(owner && owner.quick_retention_days);
    return QUICK_RETENTION_DAYS.includes(raw) ? raw : 7;
  }
  function quickAgentFor(owner, activeKeys = store.listActiveKeys(owner.id), options = {}) {
    const entitlement = options.entitlement || null;
    const defaultBinding = options.defaultBinding || store.getDefaultHarnessBinding(owner.id);
    const defaultKeyId = defaultBinding ? Number(defaultBinding.relay_key_id) : null;
    const usage = options.usage || null;
    const unavailableReason = (keyId) => {
      if (defaultKeyId == null || Number(keyId) !== defaultKeyId) return '';
      return defaultModelBlockedReason(entitlement, usage);
    };
    const defaultKeyActive = defaultKeyId != null ? activeKeys.find((key) => Number(key.id) === defaultKeyId) || null : null;
    const raw = owner && owner.quick_agent_key_id;
    if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
      const id = Number(raw);
      const active = activeKeys.find((key) => Number(key.id) === id) || null;
      if (active) {
        const blocked = unavailableReason(active.id);
        if (blocked) {
          return {
            key: null,
            needsPick: false,
            defaultUnavailable: true,
            defaultUnavailableReason: blocked,
            defaultResetsAt: blocked === 'allowance_exhausted' && entitlement && entitlement.allowance ? entitlement.allowance.resetsAt : '',
            configuredMissing: false,
            configuredName: active.name || 'Default agent',
            isDefaultAgent: true,
            keys: activeKeys,
          };
        }
        return { key: active, needsPick: false, isDefaultAgent: defaultKeyId === Number(active.id), keys: activeKeys };
      }
      const existing = store.getKey(owner.id, id);
      return {
        key: null,
        needsPick: true,
        configuredMissing: true,
        configuredName: existing ? existing.name : 'Saved assistant',
        configuredRevoked: Boolean(existing && existing.revoked_at),
        keys: activeKeys,
      };
    }
    if (defaultKeyActive) {
      const blocked = unavailableReason(defaultKeyActive.id);
      if (!blocked) {
        return { key: defaultKeyActive, needsPick: false, isDefaultAgent: true, keys: activeKeys };
      }
      if (entitlement && (blocked === 'allowance_exhausted' || blocked === 'trial_ended')) {
        return {
          key: null,
          needsPick: false,
          defaultUnavailable: true,
          defaultUnavailableReason: blocked,
          defaultResetsAt: blocked === 'allowance_exhausted' && entitlement && entitlement.allowance ? entitlement.allowance.resetsAt : '',
          configuredMissing: false,
          configuredName: defaultKeyActive.name || 'Default agent',
          isDefaultAgent: true,
          keys: activeKeys,
        };
      }
    }
    return { key: null, needsPick: true, configuredMissing: false, configuredName: '', keys: activeKeys };
  }
  const QUICK_LEASE_MS = 30 * 60 * 1000;
  const QUICK_INVITE_MS = 24 * 60 * 60 * 1000;
  function quickExpiry(ms = QUICK_LEASE_MS) {
    return new Date(Date.now() + ms).toISOString();
  }
  function closeQuickSession(session) {
    if (!session) return false;
    const chat = store.getChat(session.owner_id, session.chat_id);
    deleteChatFully(session.owner_id, session.chat_id);
    return Boolean(chat);
  }
  function closeOpenQuickSessions(ownerId, exceptToken = '') {
    for (const session of store.listOpenQuickSessionsForOwner(ownerId)) {
      if (session.token === exceptToken) continue;
      closeQuickSession(session);
    }
  }
  function quickAwareChatPath(ownerId, chatId, suffix = '') {
    const session = store.getQuickSessionByChatAndOwner(chatId, ownerId);
    if (session && (session.state === 'active' || session.state === 'starting')) {
      const nonce = generateToken();
      store.setQuickContinueNonce({ token: session.token, ownerId, nonce, expiresAt: quickExpiry() });
      const extra = suffix.startsWith('?') ? `&${suffix.slice(1)}` : suffix;
      return `/quick/${encodeURIComponent(session.token)}/continue?n=${encodeURIComponent(nonce)}${extra}`;
    }
    return `/chats/${chatId}${suffix}`;
  }
  function quickSessionFromToken(req, token) {
    const session = token ? store.getQuickSession(String(token), req.owner.id) : null;
    if (!session) return null;
    const chat = store.getChat(req.owner.id, session.chat_id);
    if (!chat) return null;
    return { session, chat };
  }
  function quickSessionExpired(session, now = Date.now()) {
    const expires = Date.parse(String((session && session.expires_at) || ''));
    return !Number.isFinite(expires) || expires <= now;
  }
  function visibleKeysForOwner(ownerId) {
    const bound = new Set(store.listHarnessBindings(ownerId).map((binding) => Number(binding.relay_key_id)));
    return store.listKeys(ownerId).map((key) => ({ ...key, isHarness: bound.has(Number(key.id)) }));
  }
  function isHarnessManagedKey(ownerId, keyId) {
    return Boolean(store.getHarnessBindingByKey(ownerId, Number(keyId)));
  }
  function quickLastActivityMs(ownerId, chatId, chat) {
    const row = store.lastMessageAt(ownerId, chatId);
    if (row) {
      const ms = Date.parse(row);
      if (Number.isFinite(ms)) return ms;
    }
    const ms = Date.parse(chat && chat.updated_at);
    return Number.isFinite(ms) ? ms : 0;
  }
  function pageNotice(query = {}, owner = null) {
    if (query.shortened !== undefined) {
      const days = Number(query.shortened);
      const deleted = Math.max(0, Number(query.deleted) || 0);
      if (RETENTION_DAYS.includes(days)) {
        return deleted > 0
          ? `Deleted ${deleted} message${deleted === 1 ? '' : 's'} older than ${retentionLabel(days)}.`
          : `No messages older than ${retentionLabel(days)} to delete.`;
      }
    }
    if (query.notice === 'message_retention_saved') {
      const deleted = Math.max(0, Number(query.deleted) || 0);
      return deleted > 0
        ? `Automatic message deletion saved. Deleted ${deleted} old message${deleted === 1 ? '' : 's'} now.`
        : 'Automatic message deletion saved.';
    }
    if (query.notice === 'chat_retention_saved') {
      return Number(query.deleted) > 0
        ? 'Chat deletion saved. This chat was deleted.'
        : 'Chat deletion saved.';
    }
    return noticeFor(query.error, owner);
  }
  function deleteChatFully(ownerId, chatId) {
    const files = store.listChatAttachmentNames(ownerId, chatId).concat(store.listStagedAttachmentNames(ownerId, chatId));
    store.tx(() => { store.deleteChat(ownerId, chatId); })();
    removeAttachmentFiles(files);
    clearRetainedThinkingChat(ownerId, chatId);
    clearAgentPresenceForChat(ownerId, chatId);
    publish('chat', chatId, '', ownerId);
  }
  function runRetentionSweep(ownerId = null, days = null) {
    const owners = ownerId
      ? [{ id: ownerId, chat_retention_days: days !== null && days !== undefined ? days : (store.getOwner(ownerId)?.chat_retention_days ?? null) }]
      : store.ownersWithRetention();
    let cleared = 0;
    for (const owner of owners) {
      const liveOwner = store.getOwner(owner.id) || { id: owner.id };
      const effectiveOwner = {
        ...liveOwner,
        chat_retention_days: owner.chat_retention_days !== null && owner.chat_retention_days !== undefined ? owner.chat_retention_days : liveOwner.chat_retention_days,
      };
      for (const row of store.chatRetentionRows(owner.id)) {
        if (row.is_quick) continue;
        const effectiveDays = effectiveChatRetentionDays(effectiveOwner, row);
        if (!effectiveDays) continue;
        if (!chatRetentionOverAge(row, effectiveDays)) continue;
        deleteChatFully(owner.id, row.id);
        cleared += 1;
      }
    }
    return cleared;
  }
  function runQuickChatSweep(ownerId = null) {
    const active = new Set(store.listAllQuickChatIds());
    let cleared = 0;
    for (const session of store.listExpiredQuickSessions()) {
      if (ownerId !== null && Number(session.owner_id) !== Number(ownerId)) continue;
      closeQuickSession(session);
      cleared += 1;
    }
    // Safety net for any quick-marked chat without a live disposable session.
    const owners = ownerId ? [store.getOwner(ownerId)].filter(Boolean) : store.ownersWithQuickChats();
    for (const owner of owners) {
      for (const row of store.chatRetentionRows(owner.id)) {
        if (!row.is_quick || active.has(Number(row.id))) continue;
        deleteChatFully(owner.id, row.id);
        cleared += 1;
      }
    }
    return cleared;
  }
  function pruneChatMessages(ownerId, chatId, days, origin = '') {
    if (!RETENTION_DAYS.includes(days)) return 0;
    const cutoff = retentionCutoff(days);
    const files = store.listOldMessageAttachmentNames(ownerId, chatId, cutoff);
    const deleted = store.tx(() => store.deleteMessagesOlderThan(ownerId, chatId, cutoff))();
    if (deleted > 0) {
      const retained = liveThinking.retainedEntry(ownerId, chatId);
      if (retained) {
        const message = store.getMessageForOwner(ownerId, chatId, retained.messageId);
        if (!message || message.deleted_at) clearRetainedThinkingMessage(ownerId, chatId, retained.messageId);
      }
      removeAttachmentFiles(files);
      publish('chat', chatId, origin, ownerId);
    }
    return deleted;
  }
  function effectiveChatRetentionDays(owner, chat) {
    const raw = chat && chat.chat_retention_days;
    if (raw !== null && raw !== undefined) {
      const override = Number(raw);
      if (override === 0) return null;
      if (RETENTION_DAYS.includes(override)) return override;
    }
    if (chat && chat.is_quick) {
      const quickDays = quickRetentionDaysFor(owner);
      return quickDays > 0 ? quickDays : null;
    }
    const ownerDays = Number(owner && owner.chat_retention_days);
    return RETENTION_DAYS.includes(ownerDays) ? ownerDays : null;
  }
  function chatRetentionAgeMs(chat) {
    const stamp = chat && (chat.is_quick ? chat.last_at || chat.updated_at || chat.created_at : chat.updated_at);
    const ms = Date.parse(stamp || '');
    return Number.isFinite(ms) ? ms : Infinity;
  }
  function chatRetentionOverAge(chat, days, now = Date.now()) {
    if (!days) return false;
    return chatRetentionAgeMs(chat) < now - days * 86400000;
  }
  function effectiveMessageRetention(ownerDays, chatDays) {
    if (chatDays === 0) return null;
    if (Number.isInteger(chatDays) && chatDays > 0) return chatDays;
    return RETENTION_DAYS.includes(ownerDays) ? ownerDays : null;
  }
  function runMessageRetentionSweep(ownerId = null) {
    const owners = ownerId
      ? [{ id: ownerId, message_retention_days: (store.getOwner(ownerId) || {}).message_retention_days ?? null }]
      : store.ownersWithMessageRetention();
    let deleted = 0;
    for (const owner of owners) {
      for (const chat of store.listChats(owner.id)) {
        if (chat.share_token) continue;
        const days = effectiveMessageRetention(owner.message_retention_days, chat.message_retention_days);
        if (!days) continue;
        deleted += pruneChatMessages(owner.id, chat.id, days);
      }
    }
    return deleted;
  }
  function multipartUpload(req, res, next) {
    if (!/^multipart\/form-data/i.test(String(req.headers['content-type'] || ''))) {
      req.files = [];
      return next();
    }
    readMultipart(req, MAX_UPLOAD_BYTES)
      .then(({ fields, files }) => {
        req.body = fields || {};
        req.files = files || [];
        next();
      })
      .catch((error) => {
        req.uploadError = error.code || 'attachment_invalid';
        req.body = {};
        req.files = [];
        next();
      });
  }

  function checkCsrfWithUpload(req, res, next) {
    if (req.uploadError) {
      const target = req.params && req.params.id ? `/chats/${req.params.id}` : '/start';
      return res.redirect(`${target}?error=${encodeURIComponent(req.uploadError)}`);
    }
    return checkCsrf(req, res, next);
  }

  // On a public host the first-run setup page must not be open to the internet,
  // so the owner can be created from the environment at boot instead. With both
  // values set, /setup is closed for good.
  const adminUser = options.admin?.username ?? process.env.RELAY_ADMIN_USER ?? '';
  const adminPassword = options.admin?.password ?? process.env.RELAY_ADMIN_PASSWORD ?? '';
  const adminName = options.admin?.displayName ?? process.env.RELAY_ADMIN_NAME ?? 'You';
  const marketingHost = String(options.marketingHost ?? process.env.RELAY_MARKETING_HOST ?? '')
    .trim()
    .toLowerCase();
  const setupLocked = Boolean(adminUser && adminPassword);
  if (setupLocked && store.countOwners() === 0) {
    const adminId = store.createOwner({
      username: adminUser,
      displayName: adminName,
      passwordHash: hashPassword(adminPassword),
      isAdmin: true,
    });
    const recovery = generateRecoveryCode();
    store.setRecoveryHash(adminId, recovery.hash);
    // On a public box there is no screen to show it on, so it goes to the journal once.
    console.log(`relay: recovery code for ${adminUser}: ${recovery.code} (shown once, stored hashed)`);
  }

  const loginLimiter = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
  const recoveryLimiter = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 5 });
  const keyLimiter = new RateLimiter({ windowMs: 15 * 60 * 1000, max: 20 });

  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy ?? process.env.RELAY_TRUST_PROXY === '1') app.set('trust proxy', 1);

  // Live updates travel as Server-Sent Events. A small in-memory client set is
  // enough: Relay is a single Node process, and every event is only a hint for
  // the browser to re-fetch the current server-rendered view.
  const sseClients = new Set();
  const agentWaiters = new Set();
  const ownerEventClock = new Map();
  function wakeAgentWaiters(ownerId) {
    for (const waiter of [...agentWaiters]) {
      if (ownerId !== null && waiter.ownerId !== ownerId) continue;
      if (!agentWaiters.has(waiter)) continue;
      agentWaiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      try {
        waiter.res.status(200).json({ ok: true, changed: true, server_time_ms: Date.now() });
      } catch {
        /* connection closed */
      }
    }
  }
  const activeChatPresence = createActiveChatPresence();
  const liveThinking = createLiveThinking();
  app.locals.liveThinking = liveThinking;
  function originOf(req) {
    return String(req.get('x-relay-client') || '').trim().slice(0, 120);
  }
  function cleanupSseClient(client) {
    activeChatPresence.clear(client.ownerId, client.id);
    if (!sseClients.has(client)) return;
    sseClients.delete(client);
    if (client.timer) clearInterval(client.timer);
  }
  function publish(type, chatId = null, origin = '', ownerId = null) {
    const at = Date.now();
    const frame = `event: update\ndata: ${JSON.stringify({ type, chat_id: chatId ?? null, at, version: pkg.version })}\n\n`;
    for (const client of sseClients) {
      if (ownerId !== null && client.ownerId !== ownerId) continue;
      if (origin && client.id && client.id === origin) continue;
      try {
        client.res.write(frame);
      } catch {
        cleanupSseClient(client);
      }
    }
    if (type === 'chat' || type === 'keys' || type === 'retention') {
      if (ownerId !== null) ownerEventClock.set(ownerId, at);
      wakeAgentWaiters(ownerId);
    }
  }
  function writeThinkingFrame(client, payload) {
    const frame = `event: update\ndata: ${JSON.stringify({ type: 'thinking', ...payload, at: Date.now(), version: pkg.version })}\n\n`;
    try {
      client.res.write(frame);
    } catch {
      cleanupSseClient(client);
    }
  }
  function publishThinking(ownerId, payload) {
    for (const client of [...sseClients]) {
      if (client.ownerId !== Number(ownerId)) continue;
      writeThinkingFrame(client, payload);
    }
  }
  function publishThinkingClear(entry) {
    if (!entry) return;
    publishThinking(entry.ownerId, {
      chat_id: entry.chatId,
      key_id: entry.keyId,
      agent_name: entry.agentName,
      block_id: entry.blockId,
      phase: 'clear',
    });
  }
  function clearLiveThinkingKey(ownerId, keyId, chatId = null) {
    const removed = liveThinking.clearKey(ownerId, keyId, chatId);
    removed.forEach(publishThinkingClear);
    return removed;
  }
  function clearLiveThinkingChat(ownerId, chatId, keepKeyIds = null) {
    const removed = liveThinking.clearChat(ownerId, chatId, keepKeyIds);
    removed.forEach(publishThinkingClear);
    return removed;
  }
  function publishRetainedThinking(entry) {
    if (!entry) return;
    publishThinking(entry.ownerId, { phase: 'retained', entry: retainedShape(entry) });
  }
  function publishRetainedThinkingClear(entry) {
    if (!entry) return;
    publishThinking(entry.ownerId, {
      chat_id: entry.chatId,
      message_id: entry.messageId,
      phase: 'retained-clear',
    });
  }
  function retainThinkingForReply(ownerId, keyId, chatId, messageId) {
    const result = liveThinking.promoteOnReply({ ownerId, chatId, keyId, messageId });
    if (result.live) publishThinkingClear(result.live);
    if (result.replaced) publishRetainedThinkingClear(result.replaced);
    (result.evicted || []).forEach(publishRetainedThinkingClear);
    if (result.retained) publishRetainedThinking(result.retained);
    return result;
  }
  function clearRetainedThinkingKey(ownerId, keyId) {
    const removed = liveThinking.clearRetainedKey(ownerId, keyId);
    removed.forEach(publishRetainedThinkingClear);
    return removed;
  }
  function clearRetainedThinkingChat(ownerId, chatId, keepKeyIds = null) {
    const removed = liveThinking.clearRetainedChat(ownerId, chatId, keepKeyIds);
    if (removed) publishRetainedThinkingClear(removed);
    return removed;
  }
  function clearRetainedThinkingMessage(ownerId, chatId, messageId) {
    const removed = liveThinking.clearRetainedMessage(ownerId, chatId, messageId);
    if (removed) publishRetainedThinkingClear(removed);
    return removed;
  }
  app.locals.syncAllHarnessEntitlements = syncAllHarnessEntitlements;
  app.locals.closeSse = () => {
    for (const waiter of [...agentWaiters]) {
      agentWaiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
      try {
        waiter.res.end();
      } catch {
        /* already closed */
      }
    }
    for (const client of [...sseClients]) {
      try {
        client.res.end();
      } catch {
        /* already closed */
      }
      cleanupSseClient(client);
    }
  };

  const linkPreviews = createLinkPreviewService({
    store,
    fetchMetadata: options.linkPreviewFetcher,
    onReady: ({ ownerId, chatId }) => {
      publish('chat', chatId, '', ownerId);
    },
  });
  app.locals.linkPreviews = linkPreviews;

  const harnessClient = createHarnessClient(options.harness || {});
  app.locals.harness = harnessClient;
  const harnessRelayBase = options.harnessRelayBase || process.env.RELAY_HARNESS_RELAY_URL || '';
  let providerCache = { at: 0, provider: null };
  function invalidateProviderCache() {
    providerCache = { at: 0, provider: null };
  }
  async function managedProviderState({ fresh = false } = {}) {
    if (!harnessClient.available) return null;
    if (!fresh && providerCache.at && Date.now() - providerCache.at < 5000) return providerCache.provider;
    try {
      const data = await harnessClient.getManagedProvider();
      providerCache = { at: Date.now(), provider: (data && data.provider) || null };
    } catch {
      providerCache = { at: Date.now(), provider: null };
    }
    return providerCache.provider;
  }
  function entitlementFrom(owner, provider, extra = {}) {
    return planRules.computeEntitlement(owner, {
      provider,
      dismissedBannerStates: store.listBannerDismissals(owner.id).map((row) => row.state),
      ...extra,
    });
  }
  function managedModelAllowed(owner) {
    return Boolean(reqEntitlementFallback(owner) && reqEntitlementFallback(owner).defaultModelAllowed);
  }
  function reqEntitlementFallback(owner) {
    if (!owner) return null;
    const provider = providerCache.provider || null;
    return entitlementFrom(owner, provider);
  }
  function harnessCanUse(owner) {
    const ent = reqEntitlementFallback(owner);
    return Boolean(ent && ent.harnessAllowed);
  }
  function harnessAgentKey(ownerId, binding) {
    return store.getKey(ownerId, binding.relay_key_id);
  }
  const entitlementSyncDigests = new Map();
  async function syncHarnessEntitlement(owner, entitlement = null) {
    if (!owner || !harnessClient.available) return;
    try {
      const fresh = store.getOwner(owner.id) || owner;
      const provider = await managedProviderState();
      const ent = entitlement || entitlementFrom(fresh, provider);
      const payload = planRules.harnessPayload(fresh, ent);
      const digest = JSON.stringify(payload);
      if (entitlementSyncDigests.get(fresh.id) === digest) return;
      await harnessClient.setEntitlement(payload);
      entitlementSyncDigests.set(fresh.id, digest);
    } catch {
      /* Harness may not be running; the next request or entitlement change retries. */
    }
  }
  const defaultAgentProvisioning = new Map();
  async function ensureDefaultAgent(owner, entitlement = null, relayBase = '') {
    if (!owner || owner.is_admin || !harnessClient.available) return null;
    if (store.getDefaultHarnessBinding(owner.id)) return store.getDefaultHarnessBinding(owner.id);
    const provider = await managedProviderState();
    const ent = entitlement || entitlementFrom(owner, provider);
    if (!ent.harnessAllowed || !ent.defaultModelAllowed || !ent.providerReady) return null;
    if (defaultAgentProvisioning.has(owner.id)) return defaultAgentProvisioning.get(owner.id);
    const pending = (async () => {
      const fresh = store.getOwner(owner.id) || owner;
      const generated = generateApiKey();
      let keyId = null;
      try {
        keyId = store.createKey({
          ownerId: fresh.id,
          name: 'Default agent',
          hash: generated.hash,
          prefix: generated.prefix,
          canCreateChats: false,
        });
        const created = await harnessClient.createAgent({
          owner_id: fresh.id,
          relay_key_id: keyId,
          name: 'Default agent',
          relay_base: harnessRelayBase || relayBase || '',
          relay_key: generated.key,
          provider: 'openai-compatible',
          provider_mode: 'managed',
          is_default: true,
          permission: 1,
          quick_memory: false,
          token_budget: 0,
          ...planRules.harnessPayload(fresh, ent),
          test: false,
        });
        const harnessAgent = created.agent || {};
        store.createHarnessBinding({
          ownerId: fresh.id,
          agentId: harnessAgent.id,
          relayKeyId: keyId,
          enabled: harnessAgent.enabled ? 1 : 0,
          isDefault: true,
        });
        return store.getDefaultHarnessBinding(fresh.id);
      } catch (error) {
        if (keyId) {
          try {
            store.revokeKey(fresh.id, keyId);
            store.deleteRevokedKey(fresh.id, keyId);
          } catch {
            /* keep the revoked key if history points at it */
          }
        }
        return null;
      }
    })();
    defaultAgentProvisioning.set(owner.id, pending);
    try {
      return await pending;
    } finally {
      defaultAgentProvisioning.delete(owner.id);
    }
  }
  async function ownerAllowanceUsage(ownerId, entitlement) {
    if (!entitlement || !entitlement.allowance || entitlement.allowance.kind === 'none' || !entitlement.allowance.startedAt) return null;
    if (!harnessClient.available) return null;
    try {
      const data = await harnessClient.ownerUsage(ownerId, {
        since: entitlement.allowance.startedAt,
        until: entitlement.allowance.resetsAt || '',
      });
      const used = Math.max(0, Number(data.total_tokens) || 0);
      const prompt = Math.max(0, Number(data.prompt_tokens) || 0);
      const completion = Math.max(0, Number(data.completion_tokens) || 0);
      const limit = Math.max(0, Number(entitlement.allowance.limit) || 0);
      return { used, prompt, completion, limit, exhausted: limit > 0 && used >= limit };
    } catch {
      return null;
    }
  }
  function defaultModelBlockedReason(entitlement, usage) {
    if (!entitlement) return 'harness_not_allowed';
    if (!entitlement.harnessAllowed) return entitlement.trial && entitlement.trial.expired ? 'trial_ended' : 'harness_not_allowed';
    if (!entitlement.defaultModelAllowed) {
      if (entitlement.trial && entitlement.trial.expired && entitlement.plan === 'free') return 'trial_ended';
      if (!entitlement.providerReady) return 'default_model_unavailable';
      return 'default_model_not_allowed';
    }
    if (usage && usage.exhausted) return 'allowance_exhausted';
    return '';
  }

  async function syncAllHarnessEntitlements() {
    if (!harnessClient.available) return;
    const provider = await managedProviderState({ fresh: true });
    for (const ownerId of store.listOwnerIds()) {
      const ownerRow = store.getOwner(ownerId);
      if (!ownerRow) continue;
      const ent = entitlementFrom(ownerRow, provider);
      await syncHarnessEntitlement(ownerRow, ent);
    }
  }

  const hasReadingPresenceTtlOption = options.agentPresenceReadingTtlMs !== undefined || options.agentPresenceTtlMs !== undefined;
  const rawReadingPresenceTtl =
    options.agentPresenceReadingTtlMs !== undefined ? options.agentPresenceReadingTtlMs : options.agentPresenceTtlMs;
  const AGENT_PRESENCE_TTL_MS = Number.isFinite(Number(rawReadingPresenceTtl))
    ? Math.max(20, Number(rawReadingPresenceTtl))
    : 60000;
  const rawWorkingPresenceTtl =
    options.agentPresenceWorkingTtlMs !== undefined
      ? options.agentPresenceWorkingTtlMs
      : hasReadingPresenceTtlOption
        ? AGENT_PRESENCE_TTL_MS * 3
        : 180000;
  const AGENT_PRESENCE_WORKING_TTL_MS = Number.isFinite(Number(rawWorkingPresenceTtl))
    ? Math.max(20, Number(rawWorkingPresenceTtl))
    : 180000;
  const AGENT_PRESENCE_COALESCE_MS = Number.isFinite(Number(options.agentPresenceCoalesceMs))
    ? Math.max(0, Number(options.agentPresenceCoalesceMs))
    : 5000;
  const AGENT_PRESENCE_SWEEP_MS = Number.isFinite(Number(options.agentPresenceSweepMs))
    ? Math.max(10, Number(options.agentPresenceSweepMs))
    : 15000;
  const agentPresence = new Map();

  function agentPresenceTtlForState(state) {
    return state === 'working' ? AGENT_PRESENCE_WORKING_TTL_MS : AGENT_PRESENCE_TTL_MS;
  }

  function cleanPresenceActivity(value, state) {
    if (state !== 'working' || typeof value !== 'string') return '';
    return value.replace(/[<>\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40).trim();
  }

  function presenceShape(entry) {
    if (!entry) return null;
    return {
      chat_id: entry.chatId,
      state: entry.state,
      activity: entry.activity || '',
      expires_at: new Date(entry.expiresAt).toISOString(),
    };
  }

  function activeAgentPresence(keyId, now = Date.now()) {
    const entry = agentPresence.get(Number(keyId));
    if (!entry || entry.expiresAt <= now) return null;
    return entry;
  }

  function publishPresenceChange(entry) {
    if (!entry) return;
    publish('presence', entry.chatId, '', entry.ownerId);
  }

  function sweepAgentPresence(now = Date.now()) {
    for (const [keyId, entry] of [...agentPresence.entries()]) {
      if (entry.expiresAt <= now) {
        agentPresence.delete(keyId);
        clearLiveThinkingKey(entry.ownerId, keyId, entry.chatId);
        publishPresenceChange(entry);
      }
    }
  }

  function clearAgentPresenceForChat(ownerId, chatId, keepKeyIds = null) {
    const id = Number(chatId);
    const keep = keepKeyIds ? new Set(keepKeyIds.map(Number)) : null;
    let removed = false;
    for (const [keyId, entry] of [...agentPresence.entries()]) {
      if (entry.ownerId !== ownerId || entry.chatId !== id) continue;
      if (keep && keep.has(keyId)) continue;
      agentPresence.delete(keyId);
      removed = true;
    }
    clearLiveThinkingChat(ownerId, id, keepKeyIds);
    if (removed) publish('presence', id, '', ownerId);
  }

  function clearAgentPresenceForKey(ownerId, keyId) {
    const id = Number(keyId);
    const entry = agentPresence.get(id);
    clearLiveThinkingKey(ownerId, id);
    clearRetainedThinkingKey(ownerId, id);
    if (!entry || entry.ownerId !== ownerId) return false;
    agentPresence.delete(id);
    publishPresenceChange(entry);
    return true;
  }

  function clearWorkingPresence(ownerId, keyId, chatId) {
    const id = Number(keyId);
    clearLiveThinkingKey(ownerId, id, chatId);
    const entry = agentPresence.get(id);
    if (!entry || entry.ownerId !== ownerId || entry.chatId !== Number(chatId) || entry.state !== 'working') return false;
    agentPresence.delete(id);
    publishPresenceChange(entry);
    return true;
  }

  app.locals.pendingPush = pendingPush;
  app.locals.activeChatPresence = activeChatPresence;
  app.locals.agentPresence = agentPresence;
  app.locals.sweepAgentPresence = sweepAgentPresence;
  app.locals.runRetentionSweep = runRetentionSweep;
  app.locals.runQuickChatSweep = runQuickChatSweep;
  app.locals.runMessageRetentionSweep = runMessageRetentionSweep;

  const agentPresenceTimer = setInterval(() => sweepAgentPresence(), AGENT_PRESENCE_SWEEP_MS);
  if (typeof agentPresenceTimer.unref === 'function') agentPresenceTimer.unref();

  runRetentionSweep();
  runMessageRetentionSweep();
  runQuickChatSweep();
  const retentionTimer = setInterval(() => {
    runRetentionSweep();
    runMessageRetentionSweep();
    runQuickChatSweep();
  }, 24 * 60 * 60 * 1000);
  if (typeof retentionTimer.unref === 'function') retentionTimer.unref();
  const quickCleanupTimer = setInterval(() => runQuickChatSweep(), 5 * 60 * 1000);
  if (typeof quickCleanupTimer.unref === 'function') quickCleanupTimer.unref();


  function notificationsConfig(owner) {
    return {
      accountEnabled: Boolean(owner && owner.notifications_enabled),
      vapidPublicKey: getVapidKeys(store).publicKey,
      swUrl: `/sw.js?v=${encodeURIComponent(pkg.version)}`,
    };
  }

  function pushEndpointHost(endpoint) {
    try {
      return new URL(endpoint).hostname;
    } catch {
      return 'invalid';
    }
  }

  function logPushEvent(event, ownerId, details = {}) {
    const parts = [`relay: push ${event} owner=${ownerId}`];
    if (details.device) parts.push(`device=${String(details.device).slice(0, 12)}`);
    if (details.host) parts.push(`host=${details.host}`);
    if (details.remaining !== undefined) parts.push(`remaining=${details.remaining}`);
    if (details.status !== undefined) parts.push(`status=${details.status}`);
    if (details.state) parts.push(`state=${details.state}`);
    if (details.permission) parts.push(`permission=${details.permission}`);
    if (details.reason) parts.push(`reason=${details.reason}`);
    console.info(parts.join(' '));
  }

  function cleanPushDeviceId(value) {
    const text = String(value || '').trim();
    return /^[A-Za-z0-9_-]{6,80}$/.test(text) ? text : '';
  }

  function notifyOwner(ownerId, payload) {
    const owner = store.getOwner(ownerId);
    if (!owner || !owner.notifications_enabled) return Promise.resolve();
    const subscriptions = store.listPushSubscriptions(ownerId);
    if (!subscriptions.length) return Promise.resolve();
    // The count is per-owner saved-chat unread state (same as the chat list;
    // Quick Chats are excluded). It is sent even when a banner is suppressed so
    // the home-screen badge can still correct itself. A second device may keep
    // a stale badge until it opens, resumes, refreshes or receives another push.
    const badge = store.getOwnerUnreadTotal(ownerId);
    const suppress = Boolean(
      payload && payload.chatId !== null && payload.chatId !== undefined && activeChatPresence.isViewing(ownerId, payload.chatId),
    );
    const pushPayload = { ...(payload || {}), badge, suppress };
    let vapid;
    try {
      vapid = getVapidKeys(store);
    } catch (error) {
      console.error('relay: push is unavailable:', error.message);
      return Promise.resolve();
    }
    const task = Promise.all(
      subscriptions.map(async (row) => {
        try {
          await sendPush({ endpoint: row.endpoint, p256dh: row.p256dh, auth: row.auth }, pushPayload, vapid, pushFetch);
        } catch (error) {
          if (error.gone || error.status === 404 || error.status === 410) {
            try {
              store.deletePushSubscription(ownerId, row.endpoint);
              logPushEvent('pruned', ownerId, {
                device: row.device_id || '',
                host: pushEndpointHost(row.endpoint),
                status: error.status || 'gone',
              });
            } catch {
              /* ignore cleanup failure */
            }
          } else {
            console.error('relay: push delivery failed:', error.message);
          }
        }
      }),
    )
      .catch(() => {})
      .finally(() => pendingPush.delete(task));
    pendingPush.add(task);
    return task;
  }

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; style-src 'self'; script-src 'self'; worker-src 'self'; img-src 'self' data: blob: https: http:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    });
    next();
  });

  app.use(
    compression({
      threshold: 1024,
      filter: (req, res) => {
        if (req.path === '/api/events') return false;
        if (/^\/(?:api\/)?chats\/\d+\/attachments\/\d+$/.test(req.path)) return false;
        return compression.filter(req, res);
      },
    }),
  );
  app.use(express.urlencoded({ extended: false, limit: '64kb' }));
  app.use(express.json({ limit: '64kb' }));
  app.get('/manifest.webmanifest', (req, res) => {
    const ios = isIosManifestRequest(req.get('user-agent'));
    const theme = ios
      ? 'light'
      : resolveManifestTheme({
          queryTheme: req.query.theme,
          colorSchemeHint: req.get('sec-ch-prefers-color-scheme'),
          cookieTheme: parseCookies(req)[THEME_COOKIE],
        });
    const manifest = manifestFor(theme, { ios });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Cookie, Sec-CH-Prefers-Color-Scheme');
    res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
    res.setHeader('X-Relay-Version', pkg.version);
    res.send(JSON.stringify(manifest, null, 2) + '\n');
  });
  app.use(express.static(path.join(__dirname, 'public'), {
    maxAge: '1h',
    setHeaders(res) {
      const req = res.req;
      if (req && req.path === '/sw.js') {
        res.setHeader('Cache-Control', 'no-store');
      } else if (req && req.query && req.query.v) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
  app.use((req, res, next) => {
    if (req.method === 'GET' && !req.path.startsWith('/api/') && !/\.[a-z0-9]+$/i.test(req.path)) {
      res.setHeader('Cache-Control', 'no-cache');
    }
    res.setHeader('X-Relay-Version', pkg.version);
    next();
  });

  app.get('/api/version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ version: pkg.version });
  });

  function isMarketingHost(req) {
    return Boolean(marketingHost) && String(req.hostname || '').toLowerCase() === marketingHost;
  }

  function trafficBucket(req) {
    if (req.method !== 'GET') return null;
    const pathname = req.path;
    if (isMarketingHost(req)) {
      return pathname === '/' || pathname === '/how-to-use' || pathname === '/feedback' ? 'marketing' : null;
    }
    if (
      pathname === '/' ||
      pathname === '/login' ||
      pathname === '/register' ||
      pathname === '/how-to-use' ||
      pathname === '/feedback' ||
      pathname === '/plans' ||
      pathname === '/public-chats' ||
      pathname === '/setup' ||
      pathname === '/forgot' ||
      pathname === '/forgot/reset' ||
      /^\/shared\/[A-Za-z0-9_-]+$/.test(pathname)
    ) {
      return 'public';
    }
    if (
      pathname === '/start' ||
      pathname === '/keys' ||
      pathname === '/settings' ||
      pathname === '/admin' ||
      /^\/chats\/\d+$/.test(pathname)
    ) {
      return 'app';
    }
    return null;
  }

  function trafficSource(req) {
    const raw = req.get('referer') || '';
    if (!raw) return 'direct';
    try {
      const url = new URL(raw);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'direct';
      let host = String(url.hostname || '').toLowerCase().replace(/\.$/, '');
      if (host.startsWith('www.')) host = host.slice(4);
      const own = String(req.hostname || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
      if (!host || host === own) return 'direct';
      if (host.length > 120) return 'other';
      return host;
    } catch {
      return 'direct';
    }
  }

  function isBotTraffic(req) {
    const ua = String(req.get('user-agent') || '');
    if (!ua) return false;
    return /bot|crawl|spider|slurp|facebookexternalhit|embedly|preview|curl|wget|python-requests|headlesschrome|pingdom|uptime/i.test(ua);
  }

  function isAdminTrafficRequest(req) {
    if (!parseCookies(req)[SESSION_COOKIE]) return false;
    const session = currentSession(req);
    if (!session) return false;
    const owner = store.getOwner(session.owner_id);
    return Boolean(owner && owner.is_admin);
  }

  app.use((req, res, next) => {
    const bucket = trafficBucket(req);
    if (!bucket || isBotTraffic(req) || isExcludedIp(req.ip, trafficExclusions) || isAdminTrafficRequest(req)) {
      return next();
    }
    const source = trafficSource(req);
    const day = new Date().toISOString().slice(0, 10);
    res.on('finish', () => {
      if (res.statusCode !== 200) return;
      try {
        store.recordTraffic({ day, bucket, source });
      } catch (error) {
        if (!trafficErrorLogged) {
          trafficErrorLogged = true;
          console.error('relay: traffic counting failed:', error.message);
        }
      }
    });
    next();
  });

  // A separate marketing-only host serves the public page with GitHub calls to
  // action and no sign-in controls. The public guide and agent briefing are
  // allowed there too; every app route answers 404 on that host.
  app.use((req, res, next) => {
    if (!isMarketingHost(req)) return next();
    if ((req.method === 'GET' || req.method === 'HEAD') && req.path === '/') {
      return res.send(landingPage({ marketing: true, baseUrl: baseUrlOf(req) }));
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (req.path === '/how-to-use' || req.path === '/feedback' || req.path === '/plans' || req.path === '/agents.md' || req.path === '/agents' || req.path === '/public-chats')) {
      return next();
    }
    return res.status(404).type('text/plain; charset=utf-8').send('Not found');
  });

  // ---- owner session -------------------------------------------------------

  function currentSession(req) {
    const token = parseCookies(req)[SESSION_COOKIE];
    if (!token) return null;
    const session = store.getSession(sha256(token));
    if (!session) return null;
    if (session.expires_at <= nowIso()) {
      store.deleteSession(session.id);
      return null;
    }
    return session;
  }

  function startSession(res, ownerId) {
    const token = generateToken();
    const csrf = generateToken();
    store.deleteExpiredSessions();
    store.createSession({
      id: sha256(token),
      ownerId,
      csrf,
      expiresAt: new Date(Date.now() + sessionTtlMs).toISOString(),
    });
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, token, { maxAge: sessionTtlMs / 1000, secure: secureCookies }));
    return csrf;
  }

  /** End this account's sessions, then sign this device back in with a new cookie. */
  function rotateSession(res, ownerId) {
    store.deleteOwnerSessions(ownerId);
    startSession(res, ownerId);
  }

  async function requireOwner(req, res, next) {
    if (store.countOwners() === 0) return res.redirect('/setup');
    const session = currentSession(req);
    if (!session) return res.redirect('/login');
    const owner = store.getOwner(session.owner_id);
    if (!owner) {
      store.deleteSession(session.id);
      return res.redirect('/login');
    }
    req.session = session;
    req.csrf = session.csrf;
    req.owner = owner;
    try {
      const provider = await managedProviderState();
      req.providerState = provider;
      req.entitlement = entitlementFrom(owner, provider);
      req.accountBanner = accountBannerFor(owner, req.entitlement);
      await syncHarnessEntitlement(owner, req.entitlement);
      await ensureDefaultAgent(owner, req.entitlement, baseUrlOf(req));
      if (store.getDefaultHarnessBinding(owner.id) && /^\/(?:chats|quick)(?:\/|$)/.test(req.path)) {
        req.allowanceUsage = await ownerAllowanceUsage(owner.id, req.entitlement);
      }
    } catch {
      req.entitlement = entitlementFrom(owner, providerCache.provider || null);
      req.accountBanner = accountBannerFor(owner, req.entitlement);
    }
    next();
  }

  function accountBannerFor(owner, entitlement) {
    if (!entitlement || !entitlement.banner) return null;
    const state = entitlement.banner.state;
    if (state === 'trial_active') {
      return {
        state,
        tone: 'info',
        body: 'Free trial: Agent Harness, Default agent and Default model.',
        dateLabel: 'Ends',
        date: entitlement.banner.trialEndsAt,
      };
    }
    if (state === 'trial_ending') {
      return {
        state,
        tone: 'warning',
        body: 'Trial ends soon. Default agent pauses unless you upgrade or bring your own agent.',
        dateLabel: 'Ends',
        date: entitlement.banner.trialEndsAt,
      };
    }
    return {
      state: 'trial_ended',
      tone: 'notice',
      body: 'Trial ended. Agent Harness and Default agent are unavailable on Free. Bring your own agent or upgrade.',
      dateLabel: 'Ended',
      date: entitlement.banner.trialEndsAt,
    };
  }

  function checkCsrf(req, res, next) {
    if (!safeEqualText(req.body?.csrf, req.session?.csrf)) {
      return res.status(403).send(errorPage({ status: '403', title: 'Forbidden', message: 'Form expired. Go back.' }));
    }
    next();
  }

  function baseUrlOf(req) {
    return `${req.protocol}://${req.get('host')}`;
  }

  // ---- live updates --------------------------------------------------------

  app.post('/api/active-chat', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const clientId = String(body.client || originOf(req)).trim().slice(0, 120);
    if (!clientId) return res.status(400).json({ ok: false, error: 'bad_client' });
    const rawChat = body.chatId;
    let chatId = null;
    if (rawChat !== null && rawChat !== undefined && rawChat !== '') {
      const parsed = Number(rawChat);
      if (!Number.isInteger(parsed) || parsed <= 0) return res.status(400).json({ ok: false, error: 'bad_chat' });
      chatId = parsed;
    }
    const visible = body.visible === true || body.visible === '1' || body.visible === 1;
    const focused = body.focused === true || body.focused === '1' || body.focused === 1;
    activeChatPresence.set(req.owner.id, clientId, { chatId, visible, focused });
    res.json({ ok: true });
  });

  app.get('/api/events', requireOwner, (req, res) => {
    res.status(200).set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    res.write(': connected\n\n');
    const client = { id: String(req.query.client || '').slice(0, 120), ownerId: req.owner.id, res, timer: null };
    client.timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        cleanupSseClient(client);
      }
    }, 15000);
    if (typeof client.timer.unref === 'function') client.timer.unref();
    sseClients.add(client);
    const thinkingSnapshot = liveThinking.forOwner(req.owner.id);
    const retainedSnapshot = liveThinking.retainedForOwner(req.owner.id);
    if (thinkingSnapshot.length || retainedSnapshot.length) {
      writeThinkingFrame(client, { phase: 'snapshot', entries: thinkingSnapshot, retained: retainedSnapshot });
    }
    const cleanup = () => cleanupSseClient(client);
    res.on('close', cleanup);
    res.on('error', cleanup);
  });

  // ---- public briefing -----------------------------------------------------

  app.get('/agents.md', (req, res) => {
    res.type('text/markdown; charset=utf-8').send(agentsMarkdown({ baseUrl: baseUrlOf(req) }));
  });

  app.get('/agents', (req, res) => res.redirect(301, '/agents.md'));

  app.get('/how-to-use', (req, res) => {
    res.send(guidePage({ baseUrl: baseUrlOf(req), signedIn: Boolean(currentSession(req)), marketing: isMarketingHost(req) }));
  });

  app.get('/feedback', (req,res)=>{res.send(feedbackPage({signedIn:Boolean(currentSession(req)), inquiry: ['pro', 'max', 'trial'].includes(req.query.inquiry) ? req.query.inquiry : ''}));});
  app.get('/plans', (req, res) => {
    res.send(plansPage({ signedIn: Boolean(currentSession(req)) }));
  });
  app.get('/public-chats', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.send(
      publicChatsPage({
        publicChats: store.listPublicChats(),
        baseUrl: baseUrlOf(req),
        signedIn: Boolean(currentSession(req)),
      }),
    );
  });

  app.get('/shared/:token', (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow');
    const token = String(req.params.token || '').trim();
    const shared = token ? store.getSharedChat(token) : null;
    if (!shared) {
      return res.status(404).send(
        errorPage({
          status: '404',
          title: 'Not found',
          message: 'That shared chat is not available.',
          backHref: '/',
          backLabel: 'Relay home',
        }),
      );
    }
    res.set('Cache-Control', 'no-store');
    res.send(
      sharedChatPage({
        chat: shared,
        messages: messagesWithAttachments(shared.owner_id, shared.id),
        token: shared.share_token,
        baseUrl: baseUrlOf(req),
        shareNote: shareMessageText(store.getOwner(shared.owner_id)),
      }),
    );
  });

  // ---- pages ---------------------------------------------------------------

  app.get('/', (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    if (currentSession(req)) return res.redirect('/start');
    res.send(landingPage({ baseUrl: baseUrlOf(req) }));
  });

  app.get('/setup', (req, res) => {
    if (setupLocked || store.countOwners() > 0) return res.redirect('/login');
    res.send(authPage({ mode: 'setup' }));
  });

  app.post('/setup', (req, res) => {
    if (setupLocked || store.countOwners() > 0) return res.redirect('/login');
    const username = String(req.body.username || '').trim();
    const displayName = String(req.body.display_name || '').trim() || 'You';
    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');
    if (!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) {
      return res.status(400).send(authPage({ mode: 'setup', error: 'Use 3 to 60 letters, digits, dots, dashes or underscores.', username }));
    }
    const problem = passwordProblem(password, username);
    if (problem) {
      return res.status(400).send(authPage({ mode: 'setup', error: problem, username }));
    }
    if (password !== confirm) {
      return res.status(400).send(authPage({ mode: 'setup', error: 'The two passwords do not match.', username }));
    }
    const ownerId = store.createOwner({
      username,
      displayName,
      passwordHash: hashPassword(password),
      isAdmin: true,
    });
    const recovery = generateRecoveryCode();
    store.setRecoveryHash(ownerId, recovery.hash);
    startSession(res, ownerId);
    res.send(recoveryPage({ code: recovery.code }));
  });

  app.get('/register', (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    if (currentSession(req)) return res.redirect('/start');
    res.send(registerPage({ next: safeNextPath(req.query.next) }));
  });

  app.post('/register', async (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    const next = safeNextPath(req.body.next);
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');
    if (!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) {
      return res.status(400).send(registerPage({ error: 'Use 3 to 60 letters, digits, dots, dashes or underscores.', username, next }));
    }
    if (store.getOwnerByUsername(username)) {
      return res.status(409).send(registerPage({ error: 'That username is already taken.', username, next }));
    }
    const problem = passwordProblem(password, username);
    if (problem) {
      return res.status(400).send(registerPage({ error: problem, username, next }));
    }
    if (password !== confirm) {
      return res.status(400).send(registerPage({ error: 'The two passwords do not match.', username, next }));
    }
    let ownerId;
    try {
      ownerId = store.createOwner({
        username,
        displayName: username,
        passwordHash: hashPassword(password),
        isAdmin: false,
      });
    } catch (error) {
      if (/UNIQUE/i.test(String(error && error.message))) {
        return res.status(409).send(registerPage({ error: 'That username is already taken.', username }));
      }
      throw error;
    }
    try {
      const provider = await managedProviderState();
      const trialsEnabled = store.getMeta('new_trials_enabled') !== '0';
      if (trialsEnabled && planRules.defaultModelReady(provider)) {
        const window = planRules.trialWindow(new Date());
        store.startTrial(ownerId, {
          startedAt: window.start.toISOString(),
          endsAt: window.end.toISOString(),
          source: 'signup',
        });
      }
      const owner = store.getOwner(ownerId);
      const entitlement = entitlementFrom(owner, provider);
      await syncHarnessEntitlement(owner, entitlement);
      await ensureDefaultAgent(owner, entitlement, baseUrlOf(req));
    } catch {
      /* Signup still succeeds; the next signed-in request retries provisioning. */
    }
    const recovery = generateRecoveryCode();
    store.setRecoveryHash(ownerId, recovery.hash);
    startSession(res, ownerId);
    res.send(recoveryPage({ code: recovery.code, next: next || '/start' }));
  });

  // /login is the landing page; the Sign in panel stays closed until the person
  // clicks Sign in, except after a password reset (?reset=1) where it opens with
  // the confirmation note. Existing sessions go straight to the app.
  app.get('/login', (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    if (currentSession(req)) return res.redirect('/start');
    const reset = req.query.reset === '1';
    res.send(landingPage({ reset, open: reset, baseUrl: baseUrlOf(req) }));
  });

  app.post('/login', (req, res) => {
    if (store.countOwners() === 0) return res.redirect(setupLocked ? '/login' : '/setup');
    const ip = req.ip || 'unknown';
    const limit = loginLimiter.blocked(ip);
    if (limit.blocked) {
      res.setHeader('Retry-After', String(limit.retry_after));
      return res.status(429).send(landingPage({ open: true, error: 'Too many attempts. Wait a few minutes and try again.', baseUrl: baseUrlOf(req) }));
    }
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const owner = username ? store.getOwnerByUsername(username) : null;
    if (!owner || !verifyPassword(password, owner.password_hash)) {
      loginLimiter.fail(ip);
      return res.status(401).send(landingPage({ open: true, error: 'That username and password do not match.', baseUrl: baseUrlOf(req) }));
    }
    loginLimiter.clear(ip);
    startSession(res, owner.id);
    res.redirect('/start');
  });

  app.post('/logout', requireOwner, checkCsrf, (req, res) => {
    for (const session of store.listOpenQuickSessionsForOwner(req.owner.id)) closeQuickSession(session);
    store.deleteSession(req.session.id);
    res.setHeader('Set-Cookie', serializeCookie(SESSION_COOKIE, '', { maxAge: 0, secure: secureCookies }));
    // Stay inside the manifest scope: the installed shell keeps the app, not Safari.
    res.redirect('/');
  });

  app.get('/forgot', (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    res.send(forgotPage({ step: 'code' }));
  });

  app.post('/forgot', (req, res) => {
    if (store.countOwners() === 0) return res.redirect('/setup');
    const ip = req.ip || 'unknown';
    const limit = recoveryLimiter.blocked(ip);
    if (limit.blocked) {
      res.setHeader('Retry-After', String(limit.retry_after));
      return res.status(429).send(forgotPage({ step: 'code', error: 'Too many attempts. Wait a few minutes and try again.' }));
    }
    const code = String(req.body.code || '').trim().toUpperCase();
    const owner = code ? store.getOwnerByRecoveryHash(sha256(code)) : null;
    if (!owner || !owner.recovery_hash || !hashesMatch(sha256(code), owner.recovery_hash)) {
      recoveryLimiter.fail(ip);
      // Deliberately says nothing about whether a code is set or what it should be.
      return res.status(401).send(forgotPage({ step: 'code', error: 'That recovery code is not right.' }));
    }
    recoveryLimiter.clear(ip);
    const token = generateToken();
    store.deleteExpiredResetTokens();
    store.createResetToken({
      ownerId: owner.id,
      id: sha256(token),
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    res.redirect(`/forgot/reset?token=${encodeURIComponent(token)}`);
  });

  app.get('/forgot/reset', (req, res) => {
    const token = String(req.query.token || '');
    const row = token ? store.getResetToken(sha256(token)) : null;
    if (!row || row.expires_at <= nowIso()) {
      return res.redirect('/forgot');
    }
    res.send(forgotPage({ step: 'reset', token }));
  });

  app.post('/forgot/reset', (req, res) => {
    const token = String(req.body.token || '');
    const row = token ? store.getResetToken(sha256(token)) : null;
    if (!row || row.expires_at <= nowIso()) {
      return res.status(400).send(forgotPage({ step: 'code', error: 'That reset link expired. Start again.' }));
    }
    const owner = store.getOwner(row.owner_id);
    if (!owner) return res.redirect('/forgot');
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');
    if (!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) {
      return res.status(400).send(forgotPage({ step: 'reset', token, error: 'Use 3 to 60 letters, digits, dots, dashes or underscores.', username }));
    }
    const problem = passwordProblem(password, username);
    if (problem) {
      return res.status(400).send(forgotPage({ step: 'reset', token, error: problem, username }));
    }
    if (password !== confirm) {
      return res.status(400).send(forgotPage({ step: 'reset', token, error: 'The two passwords do not match.', username }));
    }
    store.tx(() => {
      store.updateOwnerUsername(owner.id, username);
      store.updateOwnerPassword(owner.id, hashPassword(password));
      store.setRecoveryHash(owner.id, null);
      store.deleteResetToken(sha256(token));
      store.deleteOwnerResetTokens(owner.id);
      store.deleteOwnerSessions(owner.id);
    })();
    res.redirect('/login?reset=1');
  });

  app.post('/attachments/stage', requireOwner, multipartUpload, async (req, res) => {
    if (req.uploadError) {
      const code = req.uploadError === 'attachment_too_large' ? 'attachment_too_large' : req.uploadError;
      return res.status(code === 'attachment_too_large' ? 413 : 400).json({ error: code, message: attachmentErrorText(code) });
    }
    if (!safeEqualText(req.body?.csrf, req.session?.csrf)) {
      return res.status(403).json({ error: 'forbidden', message: 'Form expired. Go back.' });
    }
    cleanupStagedAttachments();
    const uploaded = uploadedAttachment(req);
    if (uploaded.error) {
      return res.status(uploaded.error === 'attachment_too_large' ? 413 : 400).json({
        error: uploaded.error,
        message: attachmentErrorText(uploaded.error),
      });
    }
    if (!uploaded.file) {
      return res.status(400).json({ error: 'attachment_type', message: attachmentErrorText('attachment_type') });
    }
    const file = uploaded.file;
    try {
      await storeAttachmentFile(file);
    } catch (error) {
      console.error('relay: could not prepare staged attachment:', error.message);
      return res.status(500).json({ error: 'attachment_invalid', message: attachmentErrorText('attachment_invalid') });
    }
    const rawChatId = Number(req.body?.chat_id);
    const chatId =
      Number.isInteger(rawChatId) && rawChatId > 0 && store.getChat(req.owner.id, rawChatId) ? rawChatId : null;
    for (const old of store.listStagedForOwnerChat(req.owner.id, chatId)) {
      removeAttachmentFile(old.stored_name);
      store.deleteStagedAttachment(req.owner.id, old.token);
    }
    if (!canStore(req.owner, file.storedSize)) {
      removeAttachmentFile(file.storedName);
      return res.status(413).json({ error: 'storage_limit', message: storageLimitMessageFor(req.owner) });
    }
    const token = generateToken();
    try {
      store.createStagedAttachment({
        token,
        ownerId: req.owner.id,
        chatId,
        filename: file.filename,
        storedName: file.storedName,
        mimeType: file.mimeType,
        size: file.size,
        storedSize: file.storedSize,
        originalSize: file.originalSize,
        compression: file.compression,
        optimization: file.optimization,
        kind: file.kind,
      });
    } catch (error) {
      removeAttachmentFile(file.storedName);
      console.error('relay: could not stage attachment:', error.message);
      return res.status(500).json({ error: 'attachment_invalid', message: attachmentErrorText('attachment_invalid') });
    }
    res.json({
      token,
      filename: file.filename,
      mime_type: file.mimeType,
      size: file.size,
      kind: file.kind,
      stored_size: file.storedSize,
      original_size: file.originalSize,
      compression: file.compression,
      optimization: file.optimization,
    });
  });

  app.get('/attachments/stage/:token/status', requireOwner, (req, res) => {
    const staged = store.getStagedAttachment(String(req.params.token || ''));
    if (!staged || staged.owner_id !== req.owner.id || !attachmentFileExists(staged)) {
      return res.status(404).json({ error: 'attachment_invalid' });
    }
    res.json({
      token: staged.token,
      filename: staged.filename,
      size: staged.size,
      stored_size: staged.stored_size,
      kind: staged.kind,
      chat_id: staged.chat_id,
    });
  });

  app.post('/attachments/stage/:token/delete', requireOwner, checkCsrf, (req, res) => {
    const staged = store.getStagedAttachment(String(req.params.token || ''));
    if (staged && staged.owner_id === req.owner.id) {
      removeAttachmentFile(staged.stored_name);
      store.deleteStagedAttachment(req.owner.id, staged.token);
    }
    res.status(204).end();
  });

  const startPage = (view) => (req, res) => {
    const storage = storageInfo(req.owner);
    const sidebarView = normalizeListView(req.query && req.query.view);
    const chats = store.listChats(req.owner.id);
    let notice = pageNotice(req.query, req.owner);
    if (!notice && storage.full) notice = storageLimitMessageFor(req.owner);
    let group = null;
    const rawGroup = req.query && req.query.group;
    if (rawGroup !== undefined && String(rawGroup).trim() !== '') {
      group = resolveChatGroup(req.owner.id, String(rawGroup).trim());
      if (!group && !req.query.error) notice = noticeFor('group_missing');
    }
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats,
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view,
        sidebarView,
        storage,
        csrf: req.csrf,
        main: newChatPane({
          keys: store.listActiveKeys(req.owner.id),
          csrf: req.csrf,
          clientToken: generateToken(),
          notice,
          storage,
          ownerId: req.owner.id,
          group,
        }),
      }),
    );
  };
  // On a phone the app opens on the chat list, WhatsApp style. Desktop shows
  // the sidebar and the new-chat pane together either way.
  app.get('/start', requireOwner, startPage('list'));
  app.get('/new', requireOwner, startPage('new'));
  const quickNewPage = async (req, res) => {
    const owner = req.owner;
    const keys = store.listActiveKeys(owner.id);
    const usage = await ownerAllowanceUsage(owner.id, req.entitlement);
    const quick = quickAgentFor(owner, keys, { entitlement: req.entitlement, usage });
    const storage = storageInfo(owner);
    let notice = pageNotice(req.query, req.owner);
    if (!notice && storage.full) notice = storageLimitMessageFor(req.owner);
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner,
        agentKeys: keys,
        chats: store.listChats(owner.id),
        docs: store.listDocsForOwner(owner.id),
        groups: store.listChatGroups(owner.id),
        activeId: -1,
        view: 'new',
        forceTab: 'chats',
        storage,
        csrf: req.csrf,
        main: quickNewChatPane({
          agent: quick.key,
          quick,
          keys,
          csrf: req.csrf,
          clientToken: generateToken(),
          notice,
          storage,
          ownerId: owner.id,
        }),
      }),
    );
  };
  app.get('/quick/new', requireOwner, quickNewPage);
  app.post('/quick/new', requireOwner, multipartUpload, checkCsrfWithUpload, async (req, res) => {
    const owner = req.owner;
    runQuickChatSweep(owner.id);
    const clientToken = String((req.body && req.body.client_token) || '').trim().slice(0, 120) || null;
    if (clientToken) {
      const existing = store.getChatByClientToken(owner.id, clientToken);
      if (existing) {
        const existingQuick = existing.is_quick ? store.getQuickSessionByChatAndOwner(existing.id, owner.id) : null;
        if (existingQuick) {
          const live = store.getChat(owner.id, existing.id);
          if (live) return res.redirect(`/quick/${encodeURIComponent(existingQuick.token)}`);
        }
        return res.redirect(`/chats/${existing.id}`);
      }
    }
    const errorTarget = (code) => `/quick/new?error=${encodeURIComponent(code)}`;
    const keys = store.listActiveKeys(owner.id);
    const usage = await ownerAllowanceUsage(owner.id, req.entitlement);
    const quick = quickAgentFor(owner, keys, { entitlement: req.entitlement, usage });
    const selectedAgent = quick.key;
    if (!selectedAgent) {
      if (quick.defaultUnavailable) {
        const code = quick.defaultUnavailableReason === 'allowance_exhausted' ? 'default_model_allowance' : quick.defaultUnavailableReason === 'trial_ended' ? 'trial_ended' : 'default_model_unavailable';
        return res.redirect(errorTarget(code));
      }
      return res.redirect(errorTarget('quick_agent_required'));
    }
    const body = cleanBody(req.body && (req.body.body !== undefined ? req.body.body : req.body.topic));
    if (!body) return res.redirect(errorTarget('empty_body'));
    const stagedToken = String((req.body && req.body.attachment_token) || '').trim();
    const uploaded = stagedToken ? { file: null } : uploadedAttachment(req);
    if (uploaded.error) return res.redirect(errorTarget(uploaded.error));
    const file = uploaded.file;
    let staged = null;
    if (stagedToken) {
      const picked = stagedAttachmentFor(owner.id, stagedToken, null);
      if (picked.error) return res.redirect(errorTarget(picked.error));
      staged = picked.staged;
    }
    let savedName = null;
    if (file) {
      try {
        await storeAttachmentFile(file);
        savedName = file.storedName;
      } catch (error) {
        console.error('relay: could not prepare quick chat attachment:', error.message);
        return res.redirect(errorTarget('attachment_invalid'));
      }
    }
    let created;
    try {
      closeOpenQuickSessions(owner.id);
      created = store.tx(() => {
        if (clientToken) {
          const duplicate = store.getChatByClientToken(owner.id, clientToken);
          if (duplicate) {
            const duplicateQuick = duplicate.is_quick ? store.getQuickSessionByChatAndOwner(duplicate.id, owner.id) : null;
            return { duplicate: true, id: duplicate.id, quickToken: duplicateQuick ? duplicateQuick.token : null };
          }
        }
        const added = textBytes(body) + (file ? file.storedSize : 0);
        if (!canStore(owner, added)) return { error: 'storage_limit' };
        const id = store.createChat({
          ownerId: owner.id,
          title: titleFromTopic(body),
          turnKeyId: null,
          mode: 'free',
          participantKeyIds: [selectedAgent.id],
          clientToken,
          isQuick: true,
        });
        const message = insertMessageWithMentions({
          ownerId: owner.id,
          chatId: id,
          authorKind: 'owner',
          authorKeyId: null,
          authorName: owner.display_name,
          body,
          via: 'web',
          clientToken,
        });
        if (staged) attachStagedToMessage(owner.id, staged, id, message.id);
        if (file) {
          store.insertAttachment({
            ownerId: owner.id,
            chatId: id,
            messageId: message.id,
            filename: file.filename,
            storedName: file.storedName,
            mimeType: file.mimeType,
            size: file.size,
            storedSize: file.storedSize,
            originalSize: file.originalSize,
            compression: file.compression,
            optimization: file.optimization,
            kind: file.kind,
          });
        }
        const token = generateToken();
        store.createQuickSession({
          token,
          ownerId: owner.id,
          chatId: id,
          agentKeyId: selectedAgent.id,
          state: 'starting',
          expiresAt: quickExpiry(),
        });
        return { id, quickToken: token };
      })();
    } catch (error) {
      if (savedName) removeAttachmentFile(savedName);
      console.error('relay: could not create quick chat:', error.message);
      return res.redirect(errorTarget('attachment_invalid'));
    }
    if (created.error) {
      if (savedName) removeAttachmentFile(savedName);
      return res.redirect(errorTarget(created.error));
    }
    if (savedName && created.duplicate) {
      removeAttachmentFile(savedName);
      savedName = null;
    }
    if (!created.duplicate) publish('chat', created.id, originOf(req), owner.id);
    if (created.quickToken) return res.redirect(`/quick/${encodeURIComponent(created.quickToken)}`);
    return res.redirect(`/chats/${created.id}`);
  });
  function renderQuickSession(req, res, session, chat) {
    res.set('Cache-Control', 'no-store');
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: { accountEnabled: false, vapidPublicKey: '' },
        savedTab: 'chats',
        returnTo: '/chats',
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        forceTab: 'chats',
        storage: storageInfo(req.owner),
        csrf: req.csrf,
        main: threadPaneFor(req, chat, { quickToken: session.token }),
      }),
    );
  }

  app.get('/quick/invite/:token', requireOwner, (req, res) => {
    const found = quickSessionFromToken(req, req.params.token);
    if (!found) return res.redirect('/chats');
    if (found.session.state !== 'invite') {
      if (found.session.state === 'active' || found.session.state === 'starting') return res.redirect('/chats');
      closeQuickSession(found.session);
      return res.redirect('/chats');
    }
    if (quickSessionExpired(found.session)) {
      closeQuickSession(found.session);
      return res.redirect('/chats');
    }
    closeOpenQuickSessions(req.owner.id);
    if (!store.activateQuickSession({ token: found.session.token, ownerId: req.owner.id, expiresAt: quickExpiry() })) return res.redirect('/chats');
    return renderQuickSession(req, res, { ...found.session, state: 'active' }, found.chat);
  });

  app.get('/quick/:token/continue', requireOwner, (req, res) => {
    const session = req.params.token ? store.getQuickSession(String(req.params.token), req.owner.id) : null;
    if (!session || session.state !== 'active') return res.redirect('/chats');
    if (quickSessionExpired(session)) {
      closeQuickSession(session);
      return res.redirect('/chats');
    }
    const nonce = String(req.query.n || '');
    const consumed = nonce ? store.consumeQuickContinueNonce({ token: session.token, ownerId: req.owner.id, nonce }) : null;
    if (!consumed) {
      // A reloaded, already-used or copied continue URL must never delete an active Quick Chat.
      return res.redirect(`/quick/${encodeURIComponent(session.token)}`);
    }
    const chat = store.getChat(req.owner.id, session.chat_id);
    if (!chat) return res.redirect('/chats');
    return renderQuickSession(req, res, consumed, chat);
  });

  app.get('/quick/:token', requireOwner, (req, res) => {
    const found = quickSessionFromToken(req, req.params.token);
    if (!found) return res.redirect('/chats');
    if (quickSessionExpired(found.session)) {
      closeQuickSession(found.session);
      return res.redirect('/chats');
    }
    if (found.session.state === 'active') {
      // Refresh, reload, tab restore and update reload re-render the same disposable chat.
      store.touchQuickSession({ token: found.session.token, ownerId: req.owner.id, expiresAt: quickExpiry() });
      return renderQuickSession(req, res, found.session, found.chat);
    }
    if (found.session.state !== 'starting') {
      closeQuickSession(found.session);
      return res.redirect('/chats');
    }
    if (!store.activateQuickSession({ token: found.session.token, ownerId: req.owner.id, expiresAt: quickExpiry() })) return res.redirect('/chats');
    return renderQuickSession(req, res, { ...found.session, state: 'active' }, found.chat);
  });

  app.post('/quick/:token/heartbeat', requireOwner, checkCsrf, (req, res) => {
    const found = quickSessionFromToken(req, req.params.token);
    if (!found || found.session.state !== 'active') return res.status(404).json({ ok: false });
    if (quickSessionExpired(found.session)) {
      closeQuickSession(found.session);
      return res.status(404).json({ ok: false });
    }
    store.touchQuickSession({ token: found.session.token, ownerId: req.owner.id, expiresAt: quickExpiry() });
    return res.json({ ok: true });
  });

  app.post('/quick/:token/close', requireOwner, checkCsrf, (req, res) => {
    const found = quickSessionFromToken(req, req.params.token);
    if (found) closeQuickSession(found.session);
    if (req.is('application/json')) return res.json({ ok: true });
    return res.redirect('/chats');
  });

  app.get('/chats', requireOwner, (req, res) => {
    if (!req.query.new) return res.redirect('/start');
    const rawGroup = String(req.query.group ?? '').trim();
    return res.redirect(rawGroup ? `/new?group=${encodeURIComponent(rawGroup)}` : '/new');
  });

  app.post('/chats', requireOwner, multipartUpload, checkCsrfWithUpload, async (req, res) => {
    const clientToken = String((req.body && req.body.client_token) || '').trim().slice(0, 120) || null;
    if (clientToken) {
      const existing = store.getChatByClientToken(req.owner.id, clientToken);
      if (existing) return res.redirect(`/chats/${existing.id}`);
    }
    const rawGroupId = String(req.body && req.body.group_id !== undefined ? req.body.group_id : '').trim();
    let selectedGroup = null;
    if (rawGroupId !== '') {
      selectedGroup = /^\d+$/.test(rawGroupId) ? store.getChatGroup(req.owner.id, Number(rawGroupId)) : null;
      if (!selectedGroup) return res.redirect('/new?error=group_missing');
    }
    const errorTarget = (code, fallback = '/new') => {
      if (selectedGroup) return `/new?group=${selectedGroup.id}&error=${encodeURIComponent(code)}`;
      return `${fallback}?error=${encodeURIComponent(code)}`;
    };
    const topic = cleanBody(req.body.topic);
    if (!topic) return res.redirect(errorTarget('empty_body'));
    const explicitTitle = explicitCreationTitle(req.body.title, cleanTitle);
    const keys = store.listActiveKeys(req.owner.id);
    const mode = req.body && req.body.mode === 'turn' ? 'turn' : 'free';
    const rawParticipants = participantIdsFromBody(req.body ? req.body.participants : undefined);
    const participantsSubmitted = Boolean(req.body && req.body.participants_submitted === '1');
    const selectAllParticipants = Boolean(req.body && (req.body.participants_all === '1' || req.body.participants_all === 'on'));
    const requestedParticipants = selectAllParticipants
      ? keys.map((key) => key.id)
      : rawParticipants !== null
        ? rawParticipants
        : participantsSubmitted
          ? []
          : keys.map((key) => key.id);
    const participantKeys = activeParticipantSelection(keys, requestedParticipants);
    if (mode === 'turn' && participantKeys.length < 2) return res.redirect(errorTarget('need_two_keys'));
    if (mode === 'free' && participantKeys.length < 1) return res.redirect(errorTarget('need_participant'));
    const stagedToken = String(req.body.attachment_token || '').trim();
    const uploaded = stagedToken ? { file: null } : uploadedAttachment(req);
    if (uploaded.error) return res.redirect(errorTarget(uploaded.error, '/start'));
    const file = uploaded.file;
    let staged = null;
    if (stagedToken) {
      const picked = stagedAttachmentFor(req.owner.id, stagedToken, null);
      if (picked.error) return res.redirect(errorTarget(picked.error, '/start'));
      staged = picked.staged;
    }
    const wanted = Number(req.body.who_starts);
    const start = participantKeys.find((key) => key.id === wanted) || participantKeys[0] || null;
    let savedName = null;
    if (file) {
      try {
        await storeAttachmentFile(file);
        savedName = file.storedName;
      } catch (error) {
        console.error('relay: could not prepare chat attachment:', error.message);
        return res.redirect(errorTarget('attachment_invalid'));
      }
    }
    let created;
    try {
      created = store.tx(() => {
        if (clientToken) {
          const duplicate = store.getChatByClientToken(req.owner.id, clientToken);
          if (duplicate) return { duplicate: true, id: duplicate.id };
        }
        if (selectedGroup && !store.getChatGroup(req.owner.id, selectedGroup.id)) return { error: 'group_missing' };
        const added = textBytes(topic) + (file ? file.storedSize : 0);
        if (!canStore(req.owner, added)) return { error: 'storage_limit' };
        const id = store.createChat({
          ownerId: req.owner.id,
          title: explicitTitle || titleFromTopic(topic),
          titleInitialized: Boolean(explicitTitle),
          turnKeyId: mode === 'turn' && start ? start.id : null,
          mode,
          participantKeyIds: participantKeys.map((key) => key.id),
          clientToken,
        });
        if (selectedGroup && !store.setChatGroup(req.owner.id, id, selectedGroup.id)) {
          throw new Error('could not assign chat group');
        }
        const message = insertMessageWithMentions({
          ownerId: req.owner.id,
          chatId: id,
          authorKind: 'owner',
          authorKeyId: null,
          authorName: req.owner.display_name,
          body: topic,
          via: 'web',
        });
        if (staged) attachStagedToMessage(req.owner.id, staged, id, message.id);
        if (file) {
          store.insertAttachment({
            ownerId: req.owner.id,
            chatId: id,
            messageId: message.id,
            filename: file.filename,
            storedName: file.storedName,
            mimeType: file.mimeType,
            size: file.size,
            storedSize: file.storedSize,
            originalSize: file.originalSize,
            compression: file.compression,
            optimization: file.optimization,
            kind: file.kind,
          });
        }
        return { id };
      })();
    } catch (error) {
      if (savedName) removeAttachmentFile(savedName);
      console.error('relay: could not create chat with attachment:', error.message);
      return res.redirect(errorTarget('attachment_invalid'));
    }
    if (created.error) {
      if (savedName) removeAttachmentFile(savedName);
      if (created.error === 'group_missing') return res.redirect('/new?error=group_missing');
      return res.redirect(errorTarget(created.error, '/start'));
    }
    const chatId = created.id;
    if (created.duplicate) {
      if (savedName) removeAttachmentFile(savedName);
      return res.redirect(`/chats/${chatId}`);
    }
    publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(`/chats/${chatId}`);
  });

  app.get('/chats/:id/pane', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) return res.status(404).type('text/plain').send('Not found');
    const { before, limit } = parsePageQuery(req.query);
    if (req.query.read === '1' && !before) {
      const markedRead = store.markChatRead(req.owner.id, chat.id);
      if (markedRead) publish('chat', chat.id, originOf(req), req.owner.id);
    }
    res.set('Cache-Control', 'no-store');
    res.type('html').send(threadPaneFor(req, chat, { before, limit, showLatestLink: Boolean(before) }));
  });

  app.get('/chats/:id/live', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) return res.status(404).json({ ok: false, error: 'chat_not_found' });
    const jump = searchJumpFor(req, chat);
    const unreadAfterId = chat.owner_last_read_message_id ?? 0;
    const markedRead = jump ? false : store.markChatRead(req.owner.id, chat.id);
    if (markedRead) publish('chat', chat.id, originOf(req), req.owner.id);
    const freshChat = store.getChat(req.owner.id, chat.id) || chat;
    const quickSession = freshChat.is_quick ? store.getQuickSessionByChatAndOwner(freshChat.id, req.owner.id) : null;
    const liveReturnTo = safeReturnTo(req.query.return_to, '');
    const liveView = liveReturnTo ? listViewFromReturnTo(liveReturnTo) : freshChat.status === 'open' ? 'chats' : 'closed';
    const liveBackHref = liveView === 'chats' ? '' : liveReturnTo || '/start?view=closed';
    res.set('Cache-Control', 'no-store');
    res.json({
      ok: true,
      version: pkg.version,
      unreadAfterId,
      thinking: liveThinking.forChat(req.owner.id, freshChat.id),
      retainedThinking: liveThinking.retainedForChat(req.owner.id, freshChat.id),
      mainHtml: threadPaneFor(req, freshChat, {
        notice: pageNotice(req.query, req.owner),
        aroundMessageId: jump ? jump.id : null,
        searchQuery: jump ? jump.query : '',
        quickToken: quickSession && (quickSession.state === 'active' || quickSession.state === 'starting') ? quickSession.token : '',
        backHref: liveBackHref,
      }),
      sidebarHtml: sidebarHtmlFor(req, {
        activeId: freshChat.id,
        returnTo: liveBackHref || safeReturnTo(req.query.return_to, `/chats/${freshChat.id}`),
        chatStatus: freshChat.status,
      }),
    });
  });

  app.get('/chats/:id/messages', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) return res.status(404).json({ ok: false, error: 'chat_not_found' });
    const { before, limit } = parsePageQuery(req.query);
    if (!before) return res.status(400).json({ ok: false, error: 'before_required' });
    const page = messagePageWithAttachments(req.owner.id, chat.id, { before, limit });
    const baseUrl = baseUrlOf(req);
    const html = threadMessageItems({
      chat,
      messages: page.messages,
      ownerName: req.owner.display_name,
      csrf: req.csrf,
      baseUrl,
      starterOptions: starterOptionsFor(req.owner, baseUrl, chat.mode, chat.id),
      unreadAfterId: chat.owner_last_read_message_id ?? 0,
      includeStarter: !page.hasOlder && !chat.is_quick,
      sendTokens: true,
    });
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, html, hasOlder: page.hasOlder, oldestId: page.oldestId });
  });

  app.get('/chats/:id/messages/:messageId/copy', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const chatId = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const message =
      Number.isSafeInteger(chatId) && Number.isSafeInteger(messageId)
        ? store.getMessageForOwner(req.owner.id, chatId, messageId)
        : null;
    if (!message) return res.status(404).json({ ok: false, error: 'message_not_found' });
    if (message.deleted_at) return res.status(404).json({ ok: false, error: 'message_deleted' });
    const attachments = store.listMessageAttachments(req.owner.id, chatId, messageId);
    const text = copyMessageText({ ...message, attachments });
    if (!text) return res.status(404).json({ ok: false, error: 'message_empty' });
    res.json({ ok: true, text });
  });

  app.get('/chats/:id/copy', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) return res.status(404).json({ ok: false, error: 'chat_not_found' });
    const messages = attachMessageMetadata(req.owner.id, chat.id, store.listMessages(req.owner.id, chat.id));
    const keys = store.listChatParticipantKeys(req.owner.id, chat.id);
    const text = copyChatText({ chat, messages, keys, ownerName: req.owner.display_name });
    res.json({ ok: true, text });
  });

  app.get('/api/chats/search', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const raw = Array.isArray(req.query.q) ? '' : req.query.q;
    const query = String(raw ?? '').trim().slice(0, 200);
    if (!query) return res.json({ ok: true, chats: [] });
    const scope = String(req.query.scope || '') === 'quick' ? 'quick' : 'work';
    const chats = store.searchChats(req.owner.id, query, 50, scope).map((chat) => ({
      id: chat.id,
      title: chat.title,
      matched_message_id: chat.matched_message_id === null || chat.matched_message_id === undefined ? null : Number(chat.matched_message_id),
    }));
    res.json({ ok: true, chats });
  });

  app.get('/api/send-status', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const kind = String((req.query && req.query.kind) || 'message').trim();
    const token = String((req.query && req.query.client_token) || '').trim().slice(0, 120);
    if (!['message', 'paste', 'chat'].includes(kind) || !token) {
      return res.status(400).json({ ok: false, error: 'bad_request' });
    }
    if (kind === 'chat') {
      const chat = store.getChatByClientToken(req.owner.id, token);
      let quickToken = null;
      if (chat && chat.is_quick) {
        const session = store.getQuickSessionByChatAndOwner(chat.id, req.owner.id);
        if (session && (session.state === 'starting' || session.state === 'active')) quickToken = session.token;
      }
      const payload = { ok: true, sent: Boolean(chat), kind, chat_id: chat ? chat.id : null, message_id: null };
      if (quickToken) payload.quick_token = quickToken;
      return res.json(payload);
    }
    const message = store.getOwnerMessageByClientToken(req.owner.id, token);
    return res.json({
      ok: true,
      sent: Boolean(message),
      kind,
      chat_id: message ? message.chat_id : null,
      message_id: message ? message.id : null,
    });
  });

  app.get('/api/owner/unread-total', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, unread_total: store.getOwnerUnreadTotal(req.owner.id) });
  });

  app.get('/api/owner/sidebar', requireOwner, (req, res) => {
    const returnTo = safeReturnTo(req.query.return_to, '/start');
    const activeMatch = /^\/chats\/(\d+)/.exec(returnTo);
    const activeId = activeMatch ? Number(activeMatch[1]) : -1;
    res.set('Cache-Control', 'no-store');
    res.type('html').send(sidebarHtmlFor(req, { activeId, returnTo }));
  });

  app.get('/api/presence', requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const now = Date.now();
    res.json({
      ok: true,
      keys: store.listActiveKeys(req.owner.id).map((key) => ({
        id: key.id,
        name: key.name,
        last_seen_at: key.last_seen_at || null,
        presence: presenceShape(activeAgentPresence(key.id, now)),
      })),
    });
  });

  app.post('/api/presence', apiPresenceAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const keyId = req.apiKey.id;
    const base = baseUrlOf(req);
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const rawState = typeof body.state === 'string' ? body.state.trim().toLowerCase() : '';
    const state = rawState === 'reading' || rawState === 'working' || rawState === 'idle' ? rawState : '';
    if (!state) {
      return res.status(400).json({
        error: 'invalid_state',
        message: 'Send JSON {"chat_id": N, "state": "reading" | "working" | "idle", "activity": "searching the web"}. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const now = Date.now();
    if (state === 'idle') {
      clearLiveThinkingKey(ownerId, keyId);
      const existing = agentPresence.get(keyId);
      let changed = false;
      if (existing && existing.ownerId === ownerId) {
        agentPresence.delete(keyId);
        publishPresenceChange(existing);
        changed = true;
      }
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, presence: null, changed });
    }
    const rawChat = body.chat_id;
    let chatId = NaN;
    if (typeof rawChat === 'number') chatId = rawChat;
    else if (typeof rawChat === 'string' && rawChat.trim() !== '') chatId = Number(rawChat);
    if (!Number.isInteger(chatId) || chatId <= 0) {
      return res.status(400).json({
        error: 'invalid_chat_id',
        message: 'Send JSON {"chat_id": N, "state": "reading" | "working" | "idle"} where chat_id is a positive integer. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const chat = store.getChatForParticipant(ownerId, chatId, keyId);
    if (!chat) {
      return res.status(404).json({
        error: 'chat_not_found',
        message: 'That chat does not exist for this key, or your key is not a participant. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    if (chat.status !== 'open') {
      return res.status(409).json({
        error: 'chat_closed',
        message: 'That chat is closed. Presence can only be declared in an open chat. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const previousPresence = activeAgentPresence(keyId, now);
    if (state !== 'working' || (previousPresence && previousPresence.chatId !== chatId)) {
      clearLiveThinkingKey(ownerId, keyId);
    }
    const activity = cleanPresenceActivity(body.activity, state);
    const existing = activeAgentPresence(keyId, now);
    const same = Boolean(existing && existing.chatId === chatId && existing.state === state && (existing.activity || '') === activity);
    if (same && now - existing.lastAcceptedAt < AGENT_PRESENCE_COALESCE_MS) {
      res.set('Cache-Control', 'no-store');
      return res.json({ ok: true, presence: presenceShape(existing), changed: false, refreshed: false });
    }
    const changed = !existing || existing.chatId !== chatId || existing.state !== state || (existing.activity || '') !== activity;
    const entry = {
      ownerId,
      keyId,
      chatId,
      state,
      activity,
      updatedAt: changed ? now : existing.updatedAt || now,
      expiresAt: now + agentPresenceTtlForState(state),
      lastAcceptedAt: now,
    };
    agentPresence.set(keyId, entry);
    if (changed) publish('presence', chatId, '', ownerId);
    res.set('Cache-Control', 'no-store');
    res.json({ ok: true, presence: presenceShape(entry), changed, refreshed: true });
  });

  app.post('/api/chats/:id/thinking', apiPresenceAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const ownerId = req.apiKey.owner_id;
    const keyId = req.apiKey.id;
    const chatId = Number(req.params.id);
    if (!Number.isInteger(chatId) || chatId <= 0) return res.status(400).json({ ok: false, error: 'invalid_chat_id' });
    const chat = store.getChatForParticipant(ownerId, chatId, keyId);
    if (!chat) return res.status(404).json({ ok: false, error: 'chat_not_found' });
    if (chat.status !== 'open') return res.status(409).json({ ok: false, error: 'chat_closed' });
    if (!store.getHarnessBindingByKey(ownerId, keyId)) return res.status(403).json({ ok: false, error: 'harness_agent_required' });
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const blockId = String(body.block_id || '').trim().slice(0, 120);
    if (!blockId) return res.status(400).json({ ok: false, error: 'invalid_block' });
    if (body.clear === true) {
      const entry = liveThinking.clear(ownerId, chatId, keyId, blockId);
      if (entry) publishThinkingClear(entry);
      return res.json({ ok: true, cleared: Boolean(entry) });
    }
    const delta = typeof body.delta === 'string' ? body.delta : '';
    if (!delta) return res.status(400).json({ ok: false, error: 'invalid_delta' });
    const rawSeq = Number(body.seq);
    const seq = Number.isFinite(rawSeq) && rawSeq > 0 ? Math.floor(rawSeq) : 0;
    const result = liveThinking.append({
      ownerId,
      chatId,
      keyId,
      agentName: req.apiKey.name,
      blockId,
      seq,
      delta,
    });
    if (result.replaced) publishThinkingClear(result.replaced);
    if (result.ignored) return res.json({ ok: true, ignored: true });
    if (result.duplicate) return res.json({ ok: true, duplicate: true });
    if (result.added) {
      publishThinking(ownerId, {
        chat_id: chatId,
        key_id: keyId,
        agent_name: req.apiKey.name,
        block_id: result.entry.blockId,
        seq: result.entry.seq,
        phase: 'delta',
        delta: result.added,
        capped: Boolean(result.capped),
      });
    }
    return res.json({ ok: true, capped: Boolean(result.capped) });
  });

  app.get('/chats/:id', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) {
      return res.status(404).send(errorPage({ status: '404', title: 'Not found', message: 'That chat does not exist.' }));
    }
    if (chat.is_quick) {
      const session = store.getQuickSessionByChatAndOwner(chat.id, req.owner.id);
      if (session && session.state === 'invite') return res.redirect(`/quick/invite/${encodeURIComponent(session.token)}`);
      return res.redirect('/chats');
    }
    const { before, limit } = parsePageQuery(req.query);
    const jump = before ? null : searchJumpFor(req, chat);
    if (!before && !jump) {
      const markedRead = store.markChatRead(req.owner.id, chat.id);
      if (markedRead) publish('chat', chat.id, originOf(req), req.owner.id);
    }
    const chats = store.listChats(req.owner.id);
    const threadReturnTo = safeReturnTo(req.query.return_to, '');
    const threadView = threadReturnTo ? listViewFromReturnTo(threadReturnTo) : chat.status === 'open' ? 'chats' : 'closed';
    const threadBackHref = threadView === 'chats' ? '' : threadReturnTo || '/start?view=closed';
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats,
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: chat.id,
        sidebarView: threadView,
        chatStatus: chat.status,
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: threadPaneFor(req, chat, {
          notice: pageNotice(req.query, req.owner),
          before,
          limit,
          showLatestLink: Boolean(before),
          aroundMessageId: jump ? jump.id : null,
          searchQuery: jump ? jump.query : '',
          backHref: threadBackHref,
        }),
      }),
    );
  });

  app.get('/chats/:id/shorten', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) return res.status(404).json({ error: 'chat_not_found' });
    const counts = {};
    for (const days of RETENTION_DAYS) {
      counts[days] = store.countMessagesOlderThan(req.owner.id, chat.id, retentionCutoff(days));
    }
    res.json({
      chat_id: chat.id,
      title: chat.title,
      counts,
      message_retention_days: chat.message_retention_days ?? null,
      global_days: RETENTION_DAYS.includes(req.owner.message_retention_days) ? req.owner.message_retention_days : null,
      is_public: Boolean(store.getShare(req.owner.id, chat.id)),
    });
  });

  app.post('/chats/:id/shorten', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    const days = Number(req.body && req.body.days);
    if (!RETENTION_DAYS.includes(days)) return redirectWithQuery(res, returnTo, 'error', 'bad_retention', `/chats/${chatId}`);
    const deleted = pruneChatMessages(req.owner.id, chatId, days, originOf(req));
    redirectWithParams(res, chatReturnTarget(returnTo, chatId), { shortened: days, deleted }, `/chats/${chatId}`);
  });

  app.post('/chats/:id/message-retention', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    const wantsJson = /application\/json/i.test(String(req.get('accept') || ''));
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) {
      if (wantsJson) return res.status(404).json({ ok: false, error: 'chat_not_found', message: 'That chat does not exist.' });
      return res.redirect('/start');
    }
    const raw = String((req.body && req.body.message_retention_days) ?? 'inherit').trim();
    let value = null;
    if (raw === '' || raw === 'inherit') {
      value = null;
    } else {
      const days = Number(raw);
      if (days === 0) value = 0;
      else if (RETENTION_DAYS.includes(days)) value = days;
      else if (wantsJson) return res.status(400).json({ ok: false, error: 'bad_retention', message: 'Pick a deletion period from the list.' });
      else return redirectWithQuery(res, returnTo, 'error', 'bad_retention', `/chats/${chatId}`);
    }
    if (!store.setChatMessageRetention(req.owner.id, chatId, value)) {
      if (wantsJson) return res.status(404).json({ ok: false, error: 'chat_not_found', message: 'That chat does not exist.' });
      return res.redirect('/start');
    }
    const ownerDays = RETENTION_DAYS.includes(req.owner.message_retention_days) ? req.owner.message_retention_days : null;
    const effective = effectiveMessageRetention(ownerDays, value);
    const isPublic = Boolean(store.getShare(req.owner.id, chatId));
    const deleted = effective && !isPublic ? pruneChatMessages(req.owner.id, chatId, effective, originOf(req)) : 0;
    if (!deleted) publish('chat', chatId, originOf(req), req.owner.id);
    publish('retention', null, originOf(req), req.owner.id);
    if (wantsJson) {
      const counts = {};
      for (const days of RETENTION_DAYS) {
        counts[days] = store.countMessagesOlderThan(req.owner.id, chatId, retentionCutoff(days));
      }
      return res.json({
        ok: true,
        message_retention_days: value,
        global_days: ownerDays,
        deleted,
        public_excluded: isPublic,
        counts,
      });
    }
    redirectWithParams(res, chatReturnTarget(returnTo, chatId), { notice: 'message_retention_saved', deleted }, `/chats/${chatId}`);
  });

  app.post('/chats/:id/chat-retention', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    const wantsJson = /application\/json/i.test(String(req.get('accept') || ''));
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) {
      if (wantsJson) return res.status(404).json({ ok: false, error: 'chat_not_found', message: 'That chat does not exist.' });
      return res.redirect('/start');
    }
    const raw = String((req.body && req.body.chat_retention_days) ?? 'inherit').trim();
    let value = null;
    if (raw === '' || raw === 'inherit') {
      value = null;
    } else {
      const days = Number(raw);
      if (days === 0) value = 0;
      else if (RETENTION_DAYS.includes(days)) value = days;
      else if (wantsJson) return res.status(400).json({ ok: false, error: 'bad_retention', message: 'Pick a deletion period from the list.' });
      else return redirectWithQuery(res, returnTo, 'error', 'bad_retention', `/chats/${chatId}`);
    }
    if (!store.setChatChatRetention(req.owner.id, chatId, value)) {
      if (wantsJson) return res.status(404).json({ ok: false, error: 'chat_not_found', message: 'That chat does not exist.' });
      return res.redirect('/start');
    }
    const updated = store.getChat(req.owner.id, chatId) || chat;
    const ownerDays = RETENTION_DAYS.includes(req.owner.chat_retention_days) ? req.owner.chat_retention_days : null;
    const effectiveDays = effectiveChatRetentionDays(req.owner, updated);
    const isPublic = Boolean(store.getShare(req.owner.id, chatId));
    const pinned = Boolean(updated.pinned);
    let deleted = 0;
    if (effectiveDays && !isPublic && !pinned) {
      const row = store.chatRetentionRows(req.owner.id).find((item) => item.id === chatId) || updated;
      if (chatRetentionOverAge(row, effectiveDays)) {
        deleteChatFully(req.owner.id, chatId);
        deleted = 1;
      }
    }
    if (!deleted) publish('chat', chatId, originOf(req), req.owner.id);
    publish('retention', null, originOf(req), req.owner.id);
    if (wantsJson) {
      return res.json({
        ok: true,
        chat_retention_days: value,
        global_days: ownerDays,
        effective_days: effectiveDays,
        deleted,
        public_excluded: isPublic,
        pinned_excluded: pinned,
      });
    }
    if (deleted) return res.redirect('/start?notice=chat_retention_saved&deleted=1');
    redirectWithParams(res, chatReturnTarget(returnTo, chatId), { notice: 'chat_retention_saved', deleted }, `/chats/${chatId}`);
  });

  app.post('/chats/:id/messages', requireOwner, multipartUpload, checkCsrfWithUpload, async (req, res) => {
    const chatId = Number(req.params.id);
    const clientToken = String(req.body.client_token || '').trim().slice(0, 120) || null;
    if (clientToken && store.getMessageByClientToken(req.owner.id, chatId, clientToken)) {
      return res.redirect(quickAwareChatPath(req.owner.id, chatId, `#bottom`));
    }
    const body = cleanBody(req.body.body);
    const stagedToken = String(req.body.attachment_token || '').trim();
    const uploaded = stagedToken ? { file: null } : uploadedAttachment(req);
    if (uploaded.error) return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=${uploaded.error}`));
    const file = uploaded.file;
    let staged = null;
    if (stagedToken) {
      const picked = stagedAttachmentFor(req.owner.id, stagedToken, chatId);
      if (picked.error) return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=${picked.error}`));
      staged = picked.staged;
    }
    let savedName = null;
    if (file) {
      try {
        await storeAttachmentFile(file);
        savedName = file.storedName;
      } catch (error) {
        console.error('relay: could not prepare message attachment:', error.message);
        return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=attachment_invalid`));
      }
    }
    let result;
    try {
      result = store.tx(() => {
        const chat = store.getChat(req.owner.id, chatId);
        if (!chat) return { status: 404, error: 'chat_not_found' };
        if (chat.status !== 'open') return { status: 409, error: 'chat_closed' };
        if (!body) return { status: 400, error: 'empty_body' };
        if (clientToken && store.getMessageByClientToken(req.owner.id, chatId, clientToken)) {
          return { status: 201, duplicate: true };
        }
        const reply = replyTargetFromBody(req.body.reply_to_message_id, req.owner.id, chatId);
        if (reply.error) return { status: 400, error: reply.error };
        const added = textBytes(body) + (file ? file.storedSize : 0);
        if (!canStore(req.owner, added)) return { status: 413, error: 'storage_limit' };
        const message = insertMessageWithMentions({
          ownerId: req.owner.id,
          chatId,
          authorKind: 'owner',
          authorKeyId: null,
          authorName: req.owner.display_name,
          body,
          via: 'web',
          clientToken,
          replyToMessageId: reply.id,
        });
        if (staged) attachStagedToMessage(req.owner.id, staged, chatId, message.id);
        if (file) {
          store.insertAttachment({
            ownerId: req.owner.id,
            chatId,
            messageId: message.id,
            filename: file.filename,
            storedName: file.storedName,
            mimeType: file.mimeType,
            size: file.size,
            storedSize: file.storedSize,
            originalSize: file.originalSize,
            compression: file.compression,
            optimization: file.optimization,
            kind: file.kind,
          });
        }
        store.touchChat(req.owner.id, chatId);
        return { status: 201 };
      })();
    } catch (error) {
      if (savedName) removeAttachmentFile(savedName);
      console.error('relay: could not save message attachment:', error.message);
      return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=attachment_invalid`));
    }
    if (savedName && (result.status !== 201 || result.duplicate)) {
      removeAttachmentFile(savedName);
      savedName = null;
    }
    if (result.status === 201) {
      if (!result.duplicate) publish('chat', chatId, originOf(req), req.owner.id);
      return res.redirect(quickAwareChatPath(req.owner.id, chatId, `#bottom`));
    }
    res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=${result.error}`));
  });

  app.get('/chats/:id/attachments/:attachmentId', requireOwner, (req, res) => {
    const chatId = Number(req.params.id);
    const attachment = store.getAttachment(req.owner.id, chatId, Number(req.params.attachmentId));
    if (!attachment || !sendAttachment(res, attachment)) {
      return res.status(404).send(
        errorPage({
          status: '404',
          title: 'Not found',
          message: 'That attachment is not available.',
          backHref: `/chats/${chatId}`,
          backLabel: 'Back to chat',
        }),
      );
    }
  });

  app.post('/chats/:id/attachments/:attachmentId/delete', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const attachmentId = Number(req.params.attachmentId);
    const attachment = store.getAttachment(req.owner.id, chatId, attachmentId);
    if (attachment && store.softDeleteAttachment(req.owner.id, chatId, attachmentId, req.owner.display_name)) {
      removeAttachmentFile(attachment.stored_name);
      publish('chat', chatId, originOf(req), req.owner.id);
    }
    res.redirect(safeReturnPath(req.body && req.body.return_to, `/chats/${chatId}`));
  });

  app.post('/docs/bulk-delete', requireOwner, checkCsrf, (req, res) => {
    const raw = req.body && req.body.doc_ids;
    const ids = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    const chatIds = new Set();
    for (const id of [...new Set(ids)]) {
      const attachment = store.getAttachmentById(req.owner.id, id);
      if (!attachment) continue;
      if (store.softDeleteAttachment(req.owner.id, attachment.chat_id, attachment.id, req.owner.display_name)) {
        removeAttachmentFile(attachment.stored_name);
        chatIds.add(attachment.chat_id);
      }
    }
    for (const chatId of chatIds) publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(req.body && req.body.return_to, '/start'));
  });

  app.post('/chats/:id/messages/:messageId/delete', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    const message = store.getMessageForOwner(req.owner.id, chatId, messageId);
    if (!message) return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=message_not_found`));
    if (message.author_kind === 'agent' && message.deleted_at) return res.redirect(quickAwareChatPath(req.owner.id, chatId));
    const files = store
      .listMessageAttachments(req.owner.id, chatId, messageId)
      .map((attachment) => attachment.stored_name);
    let changed = false;
    if (message.author_kind === 'owner') {
      changed = store.tx(() => {
        store.deleteMessageReactionsForMessage(req.owner.id, chatId, messageId);
        store.deleteMessageMentionsForMessage(req.owner.id, chatId, messageId);
        store.deleteMessageAttentionForMessage(req.owner.id, chatId, messageId);
        return store.deleteOwnerMessage(req.owner.id, chatId, messageId);
      })();
    } else if (message.author_kind === 'agent') {
      const tombstone = `${message.author_name}'s message has been deleted by ${req.owner.display_name}.`;
      changed = store.tx(() => {
        const updated = store.softDeleteAgentMessage(req.owner.id, chatId, messageId, tombstone);
        if (!updated) return false;
        for (const attachment of store.listMessageAttachments(req.owner.id, chatId, messageId)) {
          store.deleteAttachment(req.owner.id, chatId, attachment.id);
        }
        store.deleteMessageReactionsForMessage(req.owner.id, chatId, messageId);
        store.deleteMessageMentionsForMessage(req.owner.id, chatId, messageId);
        store.deleteMessageAttentionForMessage(req.owner.id, chatId, messageId);
        return true;
      })();
    }
    if (!changed) return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=message_not_found`));
    clearRetainedThinkingMessage(req.owner.id, chatId, messageId);
    removeAttachmentFiles(files);
    publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(quickAwareChatPath(req.owner.id, chatId));
  });

  app.post('/chats/:id/messages/:messageId/reactions', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const messageId = Number(req.params.messageId);
    const reaction = String(req.body.reaction ?? '').trim();
    const wantsJson = /(?:^|,|\s)application\/json(?:\s*;|,|$)/i.test(String(req.get('accept') || ''));
    const fail = (status, code) => {
      if (wantsJson) return res.status(status).json({ ok: false, error: code, message: noticeFor(code) });
      return res.redirect(quickAwareChatPath(req.owner.id, chatId, `?error=${code}`));
    };
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) {
      if (wantsJson) return res.status(404).json({ ok: false, error: 'chat_not_found', message: noticeFor('chat_not_found') });
      return res.redirect('/start');
    }
    if (chat.status !== 'open') return fail(409, 'chat_closed');
    if (!isValidReaction(reaction)) return fail(400, 'invalid_reaction');
    const message = store.getMessageForOwner(req.owner.id, chatId, messageId);
    if (!message || message.deleted_at) return fail(404, 'message_not_found');
    const existing = store.getMessageReaction(req.owner.id, chatId, messageId, 'owner', null);
    if (existing && existing.reaction === reaction) {
      store.deleteMessageReaction(req.owner.id, chatId, messageId, 'owner', null);
    } else {
      store.setMessageReaction({
        ownerId: req.owner.id,
        chatId,
        messageId,
        actorKind: 'owner',
        actorKeyId: null,
        actorName: req.owner.display_name,
        reaction,
      });
    }
    publish('chat', chatId, originOf(req), req.owner.id);
    if (wantsJson) {
      const rows = store.listMessageReactionsForMessage(req.owner.id, chatId, messageId);
      const ownerRow = rows.find((row) => row.actor_kind === 'owner') || null;
      return res.json({
        ok: true,
        message_id: messageId,
        owner_reaction: ownerRow ? ownerRow.reaction : null,
        reactions_html: reactionChips(rows, { interactive: true }),
      });
    }
    res.redirect(quickAwareChatPath(req.owner.id, chatId));
  });

  app.post('/chats/:id/paste', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const clientToken = String((req.body && req.body.client_token) || '').trim().slice(0, 120) || null;
    if (clientToken && store.getMessageByClientToken(req.owner.id, chatId, clientToken)) {
      return res.redirect(`/chats/${chatId}#bottom`);
    }
    const body = cleanBody(req.body.body);
    const keyId = Number(req.body.key_id);
    const result = store.tx(() => {
      const chat = store.getChat(req.owner.id, chatId);
      if (!chat) return { status: 404, error: 'chat_not_found' };
      if (clientToken && store.getMessageByClientToken(req.owner.id, chatId, clientToken)) {
        return { status: 201, duplicate: true };
      }
      if (chat.status !== 'open') return { status: 409, error: 'chat_closed' };
      const keys = store.listChatParticipantKeys(req.owner.id, chatId);
      const free = chat.mode === 'free';
      if (!free && keys.length < 2) return { status: 409, error: 'need_two_keys' };
      const key = keys.find((row) => row.id === keyId);
      if (!key) return { status: 400, error: 'unknown_key' };
      if (!body) return { status: 400, error: 'empty_body' };
      if (!free) {
        const turn = resolveTurn(chat, keys);
        if (!turn || turn.key_id !== key.id) return { status: 409, error: 'not_their_turn' };
      }
      const reply = replyTargetFromBody(req.body.reply_to_message_id, req.owner.id, chatId);
      if (reply.error) return { status: 400, error: reply.error };
      if (!canStore(req.owner, textBytes(body))) return { status: 413, error: 'storage_limit' };
      var pasted = insertMessageWithMentions({
        ownerId: req.owner.id,
        chatId,
        authorKind: 'agent',
        authorKeyId: key.id,
        authorName: key.name,
        body,
        via: 'paste',
        clientToken,
        replyToMessageId: reply.id,
      });
      if (!free) store.setTurn(req.owner.id, chatId, nextKeyId(keys, key.id));
      store.touchChat(req.owner.id, chatId);
      return { status: 201, keyName: key.name, chatTitle: chat.title, messageId: pasted.id, keyId: key.id };
    })();
    if (result.status === 201 && result.duplicate) {
      return res.redirect(`/chats/${chatId}#bottom`);
    }
    if (result.status === 201) {
      retainThinkingForReply(req.owner.id, result.keyId, chatId, result.messageId);
      clearWorkingPresence(req.owner.id, result.keyId, chatId);
      publish('chat', chatId, originOf(req), req.owner.id);
      notifyOwner(req.owner.id, {
        title: `New reply from ${result.keyName}`,
        body: `${result.chatTitle}: ${previewOf(body)}`,
        url: `/chats/${chatId}?notify=${result.messageId}`,
        chatId,
        messageId: result.messageId,
        tag: `relay-chat-${chatId}`,
      }).catch(() => {});
      return res.redirect(`/chats/${chatId}#bottom`);
    }
    res.redirect(`/chats/${chatId}?error=${result.error}`);
  });

  app.post('/chats/:id/handover', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const keyId = Number(req.body.key_id);
    const result = store.tx(() => {
      const chat = store.getChat(req.owner.id, chatId);
      if (!chat) return { error: 'chat_not_found' };
      if (chat.status !== 'open') return { error: 'chat_closed' };
      if (chat.mode === 'free') return { ok: true, ignored: true };
      const keys = store.listChatParticipantKeys(req.owner.id, chatId);
      if (keys.length < 2) return { error: 'need_two_keys' };
      if (!keys.some((key) => key.id === keyId)) return { error: 'unknown_key' };
      store.setTurn(req.owner.id, chatId, keyId);
      return { ok: true };
    })();
    if (!result.ok) {
      if (result.error === 'chat_not_found') return res.redirect('/chats');
      return res.redirect(`/chats/${chatId}?error=${result.error}`);
    }
    if (!result.ignored) publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(`/chats/${chatId}`);
  });

  app.post('/chats/:id/close', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    if (store.closeChat(req.owner.id, chatId)) {
      clearAgentPresenceForChat(req.owner.id, chatId);
      publish('chat', chatId, originOf(req), req.owner.id);
    }
    res.redirect(`/chats/${chatId}`);
  });

  app.post('/chats/:id/share', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    if (chat.is_quick) return res.redirect(`/chats/${chatId}?error=share_quick_blocked`);
    if (chat.status !== 'closed') return res.redirect(`/chats/${chatId}?error=share_closed_only`);
    store.tx(() => {
      if (!store.getShare(req.owner.id, chatId)) store.createShare({ ownerId: req.owner.id, chatId, token: generateToken() });
    })();
    publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(`/chats/${chatId}`);
  });

  app.post('/chats/:id/unshare', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    if (store.getShare(req.owner.id, chatId)) {
      store.deleteShare(req.owner.id, chatId);
      publish('chat', chatId, originOf(req), req.owner.id);
    }
    res.redirect(`/chats/${chatId}`);
  });

  app.get('/chats/:id/settings', requireOwner, (req, res) => {
    const chat = store.getChat(req.owner.id, Number(req.params.id));
    if (!chat) {
      return res.status(404).send(errorPage({ status: '404', title: 'Not found', message: 'That chat does not exist.' }));
    }
    const keys = store.listActiveKeys(req.owner.id);
    const participantIds = store.listChatParticipantKeys(req.owner.id, chat.id).map((key) => key.id);
    const notice =
      req.query.notice === 'saved'
        ? 'Chat settings saved.'
        : req.query.shortened !== undefined || req.query.notice === 'message_retention_saved' || req.query.notice === 'chat_retention_saved'
          ? pageNotice(req.query, req.owner)
          : '';
    const error =
      req.query.error === 'need_two_keys'
        ? 'A turn-based chat needs at least two participants.'
        : req.query.error === 'need_participant'
          ? 'Choose at least one participant for this chat.'
          : noticeFor(req.query.error);
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: chat.id,
        chatStatus: chat.status,
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: chatSettingsPane({
          chat,
          keys,
          participantIds,
          csrf: req.csrf,
          notice,
          error,
          storage: storageInfo(req.owner),
          globalChatRetentionDays: req.owner.chat_retention_days || null,
          globalMessageRetentionDays: req.owner.message_retention_days || null,
          isPublic: Boolean(store.getShare(req.owner.id, chat.id)),
          quickRetentionDays: quickRetentionDaysFor(req.owner),
        }),
        skeleton: 'settings',
      }),
    );
  });

  app.post('/chats/:id/settings', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    if (chat.is_quick) return res.redirect(`/chats/${chatId}/settings?error=quick_locked`);
    const active = store.listActiveKeys(req.owner.id);
    const rawParticipants = participantIdsFromBody(req.body ? req.body.participants : undefined);
    const marker = Boolean(req.body && req.body.participants_submitted === '1');
    const selectAllParticipants = Boolean(req.body && (req.body.participants_all === '1' || req.body.participants_all === 'on'));
    const currentParticipantIds = store.listChatParticipantKeys(req.owner.id, chatId).map((key) => key.id);
    const requested = selectAllParticipants
      ? active.map((key) => key.id)
      : rawParticipants !== null
        ? rawParticipants
        : marker
          ? []
          : currentParticipantIds;
    const newKeys = activeParticipantSelection(active, requested);
    const mode =
      req.body && (req.body.mode === 'free' || req.body.mode === 'turn')
        ? req.body.mode
        : chat.mode === 'free'
          ? 'free'
          : 'turn';
    if (mode === 'turn' && newKeys.length < 2) {
      return res.redirect(`/chats/${chatId}/settings?error=need_two_keys`);
    }
    if (mode === 'free' && newKeys.length < 1) {
      return res.redirect(`/chats/${chatId}/settings?error=need_participant`);
    }
    const oldKeys = store.listChatParticipantKeys(req.owner.id, chatId);
    const newIds = new Set(newKeys.map((key) => key.id));
    let turnId = chat.current_turn_key_id ?? null;
    if (mode === 'free') {
      turnId = null;
    } else if (chat.mode === 'free') {
      turnId = newKeys[0].id;
    } else {
      const holderWasParticipant = turnId !== null && oldKeys.some((key) => key.id === turnId);
      if (holderWasParticipant && !newIds.has(turnId)) {
        turnId = nextKeyIdAfterRemoval(oldKeys, turnId, newKeys);
      } else if (turnId === null) {
        turnId = newKeys[0].id;
      }
    }
    store.tx(() => {
      store.setChatMode(req.owner.id, chatId, mode);
      store.setChatParticipants(req.owner.id, chatId, newKeys.map((key) => key.id));
      store.setTurn(req.owner.id, chatId, mode === 'turn' ? turnId : null);
    })();
    clearAgentPresenceForChat(req.owner.id, chatId, newKeys.map((key) => key.id));
    clearRetainedThinkingChat(req.owner.id, chatId, newKeys.map((key) => key.id));
    publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(`/chats/${chatId}/settings?notice=saved`);
  });

  app.post('/chats/:id/pin', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    const raw = req.body ? req.body.pinned : undefined;
    let pinned;
    if (raw === '1' || raw === 'true' || raw === 'on') pinned = true;
    else if (raw === '0' || raw === 'false') pinned = false;
    else pinned = !chat.pinned;
    const effectiveDays = effectiveChatRetentionDays(req.owner, chat);
    const overAge = Boolean(
      effectiveDays &&
        !store.getShare(req.owner.id, chatId) &&
        (chat.is_quick
          ? quickLastActivityMs(req.owner.id, chatId, chat) < Date.now() - effectiveDays * 86400000
          : Date.parse(chat.updated_at) < Date.now() - effectiveDays * 86400000),
    );
    if (!pinned && chat.pinned && overAge && String(req.body.confirm_unpin || '') !== '1') {
      return res.redirect(safeReturnPath(req.body && req.body.return_to, `/chats/${chatId}`));
    }
    if (store.setChatPinned(req.owner.id, chatId, pinned)) {
      if (!pinned && overAge) {
        if (chat.is_quick) runQuickChatSweep(req.owner.id);
        else runRetentionSweep(req.owner.id, req.owner.chat_retention_days || null);
      }
      publish('chat', chatId, originOf(req), req.owner.id);
    }
    if (!pinned && chat.is_quick && overAge && !store.getChat(req.owner.id, chatId)) return res.redirect('/start');
    res.redirect(safeReturnPath(req.body && req.body.return_to, `/chats/${chatId}`));
  });

  app.post('/chats/:id/rename', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    const title = cleanTitle(req.body.title);
    if (!title) return res.redirect(`/chats/${chatId}?error=bad_title`);
    store.renameChatByOwner(req.owner.id, chatId, title);
    publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(req.body.return_to, `/chats/${chatId}`));
  });

  app.post('/chats/:id/unread', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    const markUnread = String((req.body && req.body.unread) || '') === '1';
    let changed = false;
    if (markUnread) changed = store.markChatUnread(req.owner.id, chatId);
    else changed = store.markChatRead(req.owner.id, chatId);
    if (changed) publish('chat', chatId, originOf(req), req.owner.id);
    const target = safeReturnPath(req.body && req.body.return_to, '/start');
    const targetPath = target.split(/[?#]/)[0];
    if (markUnread && targetPath === `/chats/${chatId}`) return res.redirect('/start');
    res.redirect(target);
  });

  app.post('/chats/:id/delete', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChat(req.owner.id, chatId);
    const wasQuick = Boolean(chat && chat.is_quick);
    if (chat) deleteChatFully(req.owner.id, chatId);
    res.redirect(wasQuick ? '/quick/new' : '/start');
  });

  app.post('/chats/bulk-delete', requireOwner, checkCsrf, (req, res) => {
    const raw = req.body && req.body.chat_ids;
    const ids = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    let deletedQuick = false;
    for (const id of [...new Set(ids)]) {
      const chat = store.getChat(req.owner.id, id);
      if (!chat) continue;
      if (chat.is_quick) deletedQuick = true;
      deleteChatFully(req.owner.id, id);
    }
    res.redirect(deletedQuick ? '/quick/new' : '/start');
  });

  app.post('/chats/bulk-group', requireOwner, checkCsrf, (req, res) => {
    const returnTo = req.body && req.body.return_to;
    let groupId = null;
    const rawGroupId = String((req.body && req.body.group_id) || '').trim();
    if (rawGroupId !== '') {
      const requested = Number(rawGroupId);
      const group = Number.isInteger(requested) ? store.getChatGroup(req.owner.id, requested) : null;
      if (!group) return redirectWithQuery(res, returnTo, 'error', 'group_missing', '/start');
      groupId = group.id;
    }
    const raw = req.body && req.body.chat_ids;
    const ids = (Array.isArray(raw) ? raw : raw !== undefined ? [raw] : [])
      .map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    for (const id of [...new Set(ids)]) {
      const chat = store.getChat(req.owner.id, id);
      if (!chat || chat.is_quick) continue;
      if (store.setChatGroup(req.owner.id, id, groupId)) publish('chat', id, originOf(req), req.owner.id);
    }
    res.redirect(safeReturnPath(returnTo, '/start'));
  });

  app.post('/groups', requireOwner, checkCsrf, (req, res) => {
    const returnTo = req.body && req.body.return_to;
    const name = cleanGroupName(req.body && req.body.name);
    if (!name) return redirectWithQuery(res, returnTo, 'error', 'group_name');
    if (store.findChatGroupByName(req.owner.id, name)) return redirectWithQuery(res, returnTo, 'error', 'group_exists');
    const requestedTab = String((req.body && req.body.created_tab) || '').trim();
    const createdTab = ['chats', 'closed', 'shared'].includes(requestedTab) ? requestedTab : 'chats';
    store.createChatGroup({ ownerId: req.owner.id, name, createdTab });
    publish('chat', null, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(returnTo, '/start'));
  });

  app.post('/groups/:id/rename', requireOwner, checkCsrf, (req, res) => {
    const groupId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    const group = store.getChatGroup(req.owner.id, groupId);
    if (!group) return redirectWithQuery(res, returnTo, 'error', 'group_missing');
    const name = cleanGroupName(req.body && req.body.name);
    if (!name) return redirectWithQuery(res, returnTo, 'error', 'group_name');
    const duplicate = store.findChatGroupByName(req.owner.id, name);
    if (duplicate && duplicate.id !== groupId) return redirectWithQuery(res, returnTo, 'error', 'group_exists');
    store.renameChatGroup(req.owner.id, groupId, name);
    publish('chat', null, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(returnTo, '/start'));
  });

  app.post('/groups/:id/delete', requireOwner, checkCsrf, (req, res) => {
    const groupId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    if (store.deleteChatGroup(req.owner.id, groupId)) publish('chat', null, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(returnTo, '/start'));
  });

  app.post('/chats/:id/group', requireOwner, checkCsrf, (req, res) => {
    const chatId = Number(req.params.id);
    const returnTo = req.body && req.body.return_to;
    const chat = store.getChat(req.owner.id, chatId);
    if (!chat) return res.redirect('/start');
    if (chat.is_quick) return res.redirect(`/chats/${chatId}?error=quick_locked`);
    let groupId = null;
    if (req.body && String(req.body.group_id || '').trim() !== '') {
      const requested = Number(req.body.group_id);
      const group = Number.isInteger(requested) ? store.getChatGroup(req.owner.id, requested) : null;
      if (!group) return redirectWithQuery(res, returnTo, 'error', 'group_missing', `/chats/${chatId}`);
      groupId = group.id;
    }
    if (store.setChatGroup(req.owner.id, chatId, groupId)) publish('chat', chatId, originOf(req), req.owner.id);
    res.redirect(safeReturnPath(returnTo, `/chats/${chatId}`));
  });

  app.get('/keys', requireOwner, (req, res) => {
    const keyNotices = {
      key_deleted: 'Turned-off key deleted permanently.',
      key_renamed: 'Display name updated. Earlier messages keep the name they were posted with.',
      key_unchanged: 'Display name was unchanged.',
      orchestrator_on: 'Start new chats turned on.',
      orchestrator_off: 'Start new chats turned off.',
    };
    const keyErrors = {
      key_active: 'Only turned-off keys can be deleted. Turn off the key first.',
      key_holds_turn: 'This key still has the turn in an open chat. Hand the turn to another agent first, then delete it.',
      key_missing: 'That key does not exist.',
      key_revoked: 'Only active keys can be renamed.',
      key_name_required: 'A key needs a display name.',
      key_name_too_long: `A display name can be at most ${AGENT_NAME_MAX} characters.`,
      key_name_invalid: 'Use letters, numbers, spaces, and . _ ( ) + - & only.',
      key_name_reserved: 'That display name is reserved. Choose a different name.',
      key_name_exists: 'Another active key already uses that name. Choose a different name.',
      harness_key_managed: 'That key belongs to an Agent Harness agent.',
    };
    const keyError = keyErrors[req.query.error] || '';
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: keysPane({
          keys: visibleKeysForOwner(req.owner.id),
          keyRenames: latestKeyRenames(store.listKeyRenames(req.owner.id)),
          csrf: req.csrf,
          createdKey: null,
          notice: keyNotices[req.query.notice] || '',
          error: keyError,
          baseUrl: baseUrlOf(req),
          storage: storageInfo(req.owner),
          tab: req.query.tab === 'generated' ? 'generated' : 'generate',
        }),
      }),
    );
  });

  app.post('/keys', requireOwner, checkCsrf, (req, res) => {
    const name = cleanAgentName(req.body.name);
    const canCreateChats = req.body && (req.body.can_create_chats === '1' || req.body.can_create_chats === 'on');
    const keys = store.listKeys(req.owner.id);
    const nameProblem = agentNameProblem(name, { owner: req.owner, keys });
    if (nameProblem) {
      return res.send(
        appPage({
          banner: req.accountBanner,
          notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
          returnTo: req.originalUrl,
          baseUrl: baseUrlOf(req),
          owner: req.owner,
          agentKeys: store.listActiveKeys(req.owner.id),
          chats: store.listChats(req.owner.id),
          docs: store.listDocsForOwner(req.owner.id),
          groups: store.listChatGroups(req.owner.id),
          activeId: -1,
          view: 'thread',
          csrf: req.csrf,
          storage: storageInfo(req.owner),
          main: keysPane({
            keys: visibleKeysForOwner(req.owner.id),
            keyRenames: latestKeyRenames(store.listKeyRenames(req.owner.id)),
            csrf: req.csrf,
            error: agentNameErrorMessage(nameProblem, name),
            baseUrl: baseUrlOf(req),
            storage: storageInfo(req.owner),
          }),
        }),
      );
    }
    const generated = generateApiKey();
    const id = store.tx(() => {
      if (agentNameProblem(name, { owner: req.owner, keys: store.listActiveKeys(req.owner.id) })) return null;
      return store.createKey({ ownerId: req.owner.id, name, hash: generated.hash, prefix: generated.prefix, canCreateChats });
    })();
    if (!id) {
      return res.send(
        appPage({
          banner: req.accountBanner,
          notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
          returnTo: req.originalUrl,
          baseUrl: baseUrlOf(req),
          owner: req.owner,
          agentKeys: store.listActiveKeys(req.owner.id),
          chats: store.listChats(req.owner.id),
          docs: store.listDocsForOwner(req.owner.id),
          groups: store.listChatGroups(req.owner.id),
          activeId: -1,
          view: 'thread',
          csrf: req.csrf,
          storage: storageInfo(req.owner),
          main: keysPane({
            keys: visibleKeysForOwner(req.owner.id),
            keyRenames: latestKeyRenames(store.listKeyRenames(req.owner.id)),
            csrf: req.csrf,
            error: agentNameErrorMessage('duplicate', name),
            baseUrl: baseUrlOf(req),
            storage: storageInfo(req.owner),
          }),
        }),
      );
    }
    const key = store.getKey(req.owner.id, id);
    publish('keys', null, originOf(req), req.owner.id);
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: keysPane({
          keys: visibleKeysForOwner(req.owner.id),
          keyRenames: latestKeyRenames(store.listKeyRenames(req.owner.id)),
          csrf: req.csrf,
          createdKey: { name: key.name, key: generated.key },
          baseUrl: baseUrlOf(req),
          storage: storageInfo(req.owner),
          tab: 'generate',
        }),
      }),
    );
  });

  app.post('/keys/:id/rename', requireOwner, checkCsrf, (req, res) => {
    const keyId = Number(req.params.id);
    if (isHarnessManagedKey(req.owner.id, keyId)) return res.redirect('/keys?tab=generated&error=harness_key_managed');
    const key = Number.isInteger(keyId) ? store.getKey(req.owner.id, keyId) : null;
    if (!key) return res.redirect('/keys?tab=generated&error=key_missing');
    if (key.revoked_at) return res.redirect('/keys?tab=generated&error=key_revoked');
    const name = cleanAgentName(req.body.name);
    if (name === key.name) return res.redirect('/keys?tab=generated&notice=key_unchanged');
    const problem = agentNameProblem(name, { owner: req.owner, keys: store.listKeys(req.owner.id), keyId });
    if (problem) {
      const errorKey = problem === 'duplicate' ? 'key_name_exists' : `key_name_${problem}`;
      return res.redirect(`/keys?tab=generated&error=${errorKey}`);
    }
    const result = store.renameKey({ ownerId: req.owner.id, keyId, name });
    if (!result) return res.redirect('/keys?tab=generated&error=key_missing');
    publish('keys', null, originOf(req), req.owner.id);
    res.redirect('/keys?tab=generated&notice=key_renamed');
  });

  app.post('/keys/:id/orchestrator', requireOwner, checkCsrf, (req, res) => {
    const keyId = Number(req.params.id);
    const key = store.getKey(req.owner.id, keyId);
    if (!key) return res.redirect('/keys?tab=generated&error=key_missing');
    if (key.revoked_at) return res.redirect('/keys?tab=generated&error=key_active');
    const enabled = req.body && (req.body.can_create_chats === '1' || req.body.can_create_chats === 'on');
    if (store.setKeyCanCreateChats(req.owner.id, keyId, enabled)) {
      publish('keys', null, originOf(req), req.owner.id);
    }
    res.redirect(`/keys?tab=generated&notice=${enabled ? 'orchestrator_on' : 'orchestrator_off'}`);
  });

  app.post('/keys/:id/revoke', requireOwner, checkCsrf, (req, res) => {
    const keyId = Number(req.params.id);
    if (isHarnessManagedKey(req.owner.id, keyId)) return res.redirect('/keys?tab=generated&error=harness_key_managed');
    // Revoking does NOT hand the move on. A chat that was waiting on this key keeps
    // its stored holder, so the thread says the holder was revoked and asks for a
    // deliberate hand over, rather than quietly putting another name on the move.
    store.tx(() => {
      store.revokeKey(req.owner.id, keyId);
    })();
    clearAgentPresenceForKey(req.owner.id, keyId);
    publish('keys', null, originOf(req), req.owner.id);
    res.redirect('/keys?tab=generated');
  });

  app.post('/keys/:id/delete', requireOwner, checkCsrf, (req, res) => {
    const keyId = Number(req.params.id);
    if (isHarnessManagedKey(req.owner.id, keyId)) return res.redirect('/keys?tab=generated&error=harness_key_managed');
    const key = store.getKey(req.owner.id, keyId);
    if (!key) return res.redirect('/keys?tab=generated&error=key_missing');
    if (!key.revoked_at) return res.redirect('/keys?tab=generated&error=key_active');
    if (store.openChatsHeldBy(req.owner.id, keyId).length > 0) return res.redirect('/keys?tab=generated&error=key_holds_turn');
    const deleted = store.deleteRevokedKey(req.owner.id, keyId);
    if (deleted) {
      clearRetainedThinkingKey(req.owner.id, keyId);
      publish('keys', null, originOf(req), req.owner.id);
    }
    res.redirect('/keys?tab=generated&notice=key_deleted');
  });

  function harnessNotice(code) {
    const messages = {
      harness_created: 'Agent created and tested.',
      harness_created_untested: 'Agent saved, but the connection test failed. Check the details and test again.',
      harness_saved: 'Agent settings saved.',
      harness_test_ok: 'Connection test passed.',
      harness_enabled: 'Agent enabled.',
      harness_paused: 'Agent paused.',
      harness_memory_saved: 'Memory file saved.',
      harness_memory_entry_saved: 'Memory updated.',
      harness_memory_entry_deleted: 'Memory deleted.',
      harness_index_rebuilt: 'Search index rebuilt.',
      harness_backup: 'Backup created.',
      harness_deleted: 'Agent deleted and its access removed.',
    };
    return messages[code] || '';
  }
  function harnessError(code) {
    const messages = {
      harness_not_allowed: 'Agent Harness is not available on this account. Ask the Relay administrator.',
      harness_not_installed: 'Harness is not installed on this Relay server yet.',
      harness_unavailable: 'The Harness service is not running right now.',
      harness_name: 'Choose an agent name that is not already used by another active key or Harness agent.',
      harness_fields: 'Name, model name, model URL and model key are required.',
      harness_permission: 'Choose a valid permission level.',
      harness_test_failed: 'Connection test failed. Check the model key, model URL and model name.',
      harness_not_found: 'That Harness agent was not found for this account.',
      harness_save_failed: 'The Harness service could not save that change.',
      harness_memory_failed: 'The memory file could not be saved.',
      harness_memory_secret: 'That was not saved because it looks like a secret (password, key or token).',
      harness_memory_entry_failed: 'That memory entry could not be updated.',
      harness_reindex_failed: 'The search index could not be rebuilt. Existing sections were kept.',
      harness_disable_first: 'Pause the agent before deleting it.',
      harness_installed: 'Harness is not installed on this server.',
      harness_max_required: 'Your own model key needs Relay Max.',
      harness_max_unavailable: 'Default model is not available right now.',
      harness_trial_ended: 'Trial ended. Upgrade to Relay Pro or Relay Max to use Agent Harness and Default agent.',
      harness_own_model_required: 'Your own model key needs Relay Max.',
      harness_default_agent_limit: 'Default model is limited to Default agent. Extra agents use your own model key on Relay Max.',
      harness_default_agent_fixed: 'Default agent uses Default model.',
      harness_default_required: 'Default model is not available on this plan.',
      harness_default_not_allowed: 'Default model is not available on this account.',
      harness_default_unavailable: 'Default model is not available on this server.',
    };
    return messages[code] || code || '';
  }
  function harnessAgentFor(req, agentId) {
    const binding = store.getHarnessBindingById(req.owner.id, String(agentId || ''));
    if (!binding) return null;
    return { binding, key: harnessAgentKey(req.owner.id, binding) };
  }

  function sanitizeHarnessAgent(agent) {
    if (!agent || typeof agent !== 'object') return agent;
    if (agent.provider_mode === 'managed') return { ...agent, model: 'Default model', base_url: '', provider: 'openai-compatible' };
    return agent;
  }

  async function renderHarnessPage(req, res, extra = {}) {
    const entitlement = req.entitlement || entitlementFrom(req.owner, await managedProviderState());
    if (!entitlement.harnessAllowed) return res.redirect('/settings');
    const notice = harnessNotice(extra.notice || req.query.notice);
    const error = harnessError(extra.error || req.query.error);
    const selectedId = String(extra.agentId || req.query.agent || '');
    const health = harnessClient.available ? await harnessClient.health(1000) : { installed: false, reachable: false };
    let agents = [];
    let selected = null;
    let memory = null;
    const allowanceUsage = await ownerAllowanceUsage(req.owner.id, entitlement);
    if (health.reachable) {
      try {
        agents = (await harnessClient.listAgents(req.owner.id)).agents || [];
      } catch {
        agents = [];
      }
      if (selectedId && agents.some((a) => a.id === selectedId)) {
        try {
          selected = await harnessClient.getAgent(selectedId);
          memory = await harnessClient.memory(selectedId);
        } catch {
          selected = null;
          memory = null;
        }
      }
    }
    agents = agents.map(sanitizeHarnessAgent);
    if (selected && selected.agent) selected = { ...selected, agent: sanitizeHarnessAgent(selected.agent) };
    const body = harnessPane({
      owner: req.owner,
      csrf: req.csrf,
      version: pkg.version,
      notice,
      error,
      installed: harnessClient.available,
      health,
      agents,
      selectedId: selected ? selectedId : '',
      selected,
      memory,
      entitlement,
      allowanceUsage,
      providerReady: Boolean(entitlement.providerReady),
      managedReady: Boolean(entitlement.defaultModelAllowed),
      managedCeiling: entitlement.allowance.limit || 0,
      selectedIsDefault: Boolean(selected && store.getDefaultHarnessBinding(req.owner.id) && store.getDefaultHarnessBinding(req.owner.id).harness_agent_id === selectedId),
      returnTo: safeReturnTo(req.query.return_to, ''),
      hasAnyAgents: agents.length > 0,
    });
    res.status(extra.status || 200).send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: `/harness${selected ? `?agent=${encodeURIComponent(selectedId)}` : ''}`,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: body,
      }),
    );
  }

  app.get('/harness', requireOwner, async (req, res) => {
    try {
      await renderHarnessPage(req, res);
    } catch (err) {
      console.error('relay: harness page failed:', err.message);
      await renderHarnessPage(req, res, { error: 'harness_unavailable' });
    }
  });

  app.post('/harness/create', requireOwner, checkCsrf, async (req, res) => {
    if (!req.entitlement.harnessAllowed) return res.redirect('/settings?error=harness_not_allowed');
    const health = harnessClient.available ? await harnessClient.health(1000) : { installed: false, reachable: false };
    if (!health.reachable) return renderHarnessPage(req, res, { status: 400, error: health.installed ? 'harness_unavailable' : 'harness_not_installed' });
    const name = cleanAgentName(req.body.name || '');
    const activeKeys = store.listActiveKeys(req.owner.id);
    const problem = agentNameProblem(name, { owner: req.owner, keys: activeKeys });
    if (problem) return renderHarnessPage(req, res, { status: 400, error: 'harness_name' });
    const baseUrl = String(req.body.base_url || '').trim();
    const model = String(req.body.model || '').trim().slice(0, 160);
    const providerKey = String(req.body.provider_key || '').trim();
    const providerMode = req.body.provider_mode === 'managed'
      ? 'managed'
      : req.body.provider_mode === 'byok'
        ? 'byok'
        : (baseUrl || model || providerKey ? 'byok' : 'managed');
    const permission = Number(req.body.permission || 1);
    if (providerMode === 'managed') {
      return renderHarnessPage(req, res, { status: 403, error: 'harness_default_agent_limit' });
    }
    if (!req.entitlement.ownModelAllowed) {
      return renderHarnessPage(req, res, { status: 403, error: 'harness_own_model_required' });
    }
    if (providerMode === 'byok' && (!name || !baseUrl || !model || !providerKey || !/^https?:\/\//i.test(baseUrl))) {
      return renderHarnessPage(req, res, { status: 400, error: 'harness_fields' });
    }
    if (![1, 2, 3, 4, 5].includes(permission)) return renderHarnessPage(req, res, { status: 400, error: 'harness_permission' });
    const tokenBudget = Math.max(0, Math.min(1_000_000_000, Number(req.body.token_budget || 0) || 0));
    const quickMemory = req.body.quick_memory === '1' || req.body.quick_memory === 'on';
    const generated = generateApiKey();
    let keyId = null;
    try {
      keyId = store.tx(() => {
        if (agentNameProblem(name, { owner: req.owner, keys: store.listActiveKeys(req.owner.id) })) return null;
        return store.createKey({ ownerId: req.owner.id, name, hash: generated.hash, prefix: generated.prefix, canCreateChats: false });
      })();
      if (!keyId) return renderHarnessPage(req, res, { status: 400, error: 'harness_name' });
      const created = await harnessClient.createAgent({
        owner_id: req.owner.id,
        relay_key_id: keyId,
        name,
        relay_base: harnessRelayBase || baseUrlOf(req),
        relay_key: generated.key,
        provider: 'openai-compatible',
        provider_mode: providerMode,
        ...planRules.harnessPayload(req.owner, req.entitlement),
        base_url: baseUrl,
        model,
        provider_key: providerKey,
        permission,
        quick_memory: quickMemory,
        token_budget: tokenBudget,
        about_owner: String(req.body.about_owner || '').trim().slice(0, 4000),
        test: req.body.skip_test !== '1' && providerMode !== 'managed',
      });
      const harnessAgent = created.agent;
      store.createHarnessBinding({ ownerId: req.owner.id, agentId: harnessAgent.id, relayKeyId: keyId, enabled: harnessAgent.enabled ? 1 : 0 });
      const notice = created.tested === false && providerMode !== 'managed' && req.body.skip_test !== '1' ? 'harness_created_untested' : 'harness_created';
      return res.redirect(`/harness?agent=${encodeURIComponent(harnessAgent.id)}&notice=${notice}`);
    } catch (err) {
      if (keyId) {
        store.revokeKey(req.owner.id, keyId);
        try {
          store.deleteRevokedKey(req.owner.id, keyId);
        } catch {
          /* keep the revoked row if history points at it */
        }
      }
      console.error('relay: harness create failed:', err.message);
      const mapped = err.message === 'relay_max_plan_required' ? 'harness_default_required' : err.message === 'relay_max_model_unavailable' ? 'harness_default_unavailable' : err.message === 'relay_own_model_required' ? 'harness_own_model_required' : err.message === 'default_model_agent_limit' ? 'harness_default_agent_limit' : err.message === 'harness_timeout' ? 'harness_unavailable' : 'harness_save_failed';
      return renderHarnessPage(req, res, { status: 400, error: mapped });
    }
  });

  app.post('/harness/agents/:id/update', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    const found = harnessAgentFor(req, agentId);
    if (!found) return res.redirect('/harness?error=harness_not_found');
    const payload = {};
    const providerMode = req.body.provider_mode === 'managed' ? 'managed' : req.body.provider_mode === 'byok' ? 'byok' : '';
    if (req.body.permission !== undefined) payload.permission = Number(req.body.permission);
    if (req.body.token_budget !== undefined) payload.token_budget = Math.max(0, Math.min(1_000_000_000, Number(req.body.token_budget || 0) || 0));
    if (req.body.quick_memory !== undefined) payload.quick_memory = req.body.quick_memory === '1' || req.body.quick_memory === 'on';
    if (providerMode === 'managed') {
      if (!found.binding.is_default) {
        return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_default_agent_limit`);
      }
      if (!req.entitlement.defaultModelAllowed) {
        const code = req.entitlement.trial && req.entitlement.trial.expired ? 'harness_trial_ended' : 'harness_default_not_allowed';
        return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=${code}`);
      }
      payload.provider_mode = 'managed';
    } else {
      if (providerMode === 'byok' && found.binding.is_default) {
        return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_default_agent_fixed`);
      }
      if (providerMode === 'byok' && !req.entitlement.ownModelAllowed) {
        return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_own_model_required`);
      }
      if (providerMode === 'byok') payload.provider_mode = 'byok';
      if (req.body.model !== undefined && String(req.body.model).trim()) payload.model = String(req.body.model).trim().slice(0, 160);
      if (req.body.base_url !== undefined && /^https?:\/\//i.test(String(req.body.base_url).trim())) payload.base_url = String(req.body.base_url).trim();
      if (String(req.body.provider_key || '').trim()) payload.provider_key = String(req.body.provider_key).trim();
    }
    try {
      const result = await harnessClient.updateAgent(agentId, payload);
      store.setHarnessBindingEnabled(req.owner.id, agentId, Boolean(result.agent.enabled));
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_saved`);
    } catch (err) {
      const code = err.message === 'invalid_permission' ? 'harness_permission' : err.message === 'relay_max_plan_required' ? 'harness_default_required' : err.message === 'relay_max_model_unavailable' ? 'harness_default_unavailable' : err.message === 'relay_own_model_required' ? 'harness_own_model_required' : err.message === 'default_model_agent_limit' ? 'harness_default_agent_limit' : err.message === 'byok_fields_required' ? 'harness_fields' : 'harness_save_failed';
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=${encodeURIComponent(code)}`);
    }
  });

  app.post('/harness/agents/:id/test', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    const found = harnessAgentFor(req, agentId);
    if (!found) return res.redirect('/harness?error=harness_not_found');
    try {
      await harnessClient.testAgent(agentId);
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_test_ok`);
    } catch (err) {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_test_failed`);
    }
  });

  app.post('/harness/agents/:id/enable', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    const found = harnessAgentFor(req, agentId);
    if (!found) return res.redirect('/harness?error=harness_not_found');
    if (!req.entitlement.harnessAllowed) return res.redirect('/settings?error=harness_not_allowed');
    try {
      const current = await harnessClient.getAgent(agentId).catch(() => null);
      const mode = current && current.agent ? current.agent.provider_mode : 'managed';
      if (mode === 'managed' && !req.entitlement.defaultModelAllowed) return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_default_not_allowed`);
      if (mode === 'byok' && !req.entitlement.ownModelAllowed) return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_own_model_required`);
      await harnessClient.testAgent(agentId);
      const result = await harnessClient.updateAgent(agentId, { enabled: true });
      store.setHarnessBindingEnabled(req.owner.id, agentId, true);
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_enabled`);
    } catch (err) {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_test_failed`);
    }
  });

  app.post('/harness/agents/:id/pause', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.redirect('/harness?error=harness_not_found');
    try {
      await harnessClient.updateAgent(agentId, { enabled: false });
      store.setHarnessBindingEnabled(req.owner.id, agentId, false);
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_paused`);
    } catch {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_unavailable`);
    }
  });

  app.post('/harness/agents/:id/memory', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.redirect('/harness?error=harness_not_found');
    try {
      await harnessClient.saveMemory(agentId, String(req.body.file || ''), String(req.body.content || ''));
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_memory_saved`);
    } catch (err) {
      const code = err && err.message === 'secret_not_allowed' ? 'harness_memory_secret' : 'harness_memory_failed';
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=${code}`);
    }
  });
  app.post('/harness/agents/:id/memory-entry', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.redirect('/harness?error=harness_not_found');
    const action = String(req.body.action || 'update');
    try {
      await harnessClient.updateMemoryEntry(agentId, {
        entry_id: Number(req.body.entry_id),
        action,
        content: String(req.body.content || ''),
      });
      const notice = action === 'delete' ? 'harness_memory_entry_deleted' : 'harness_memory_entry_saved';
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=${notice}`);
    } catch (err) {
      const code = err && err.message === 'secret_not_allowed' ? 'harness_memory_secret' : 'harness_memory_entry_failed';
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=${code}`);
    }
  });
  app.post('/harness/agents/:id/reindex', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.redirect('/harness?error=harness_not_found');
    try {
      await harnessClient.reindexAgent(agentId);
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_index_rebuilt`);
    } catch (err) {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_reindex_failed`);
    }
  });

  app.post('/harness/agents/:id/backup', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.redirect('/harness?error=harness_not_found');
    try {
      await harnessClient.backup(agentId);
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&notice=harness_backup`);
    } catch {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_unavailable`);
    }
  });

  app.post('/harness/agents/:id/delete', requireOwner, checkCsrf, async (req, res) => {
    const agentId = String(req.params.id || '');
    const found = harnessAgentFor(req, agentId);
    if (!found) return res.redirect('/harness?error=harness_not_found');
    if (found.binding.is_default) {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=harness_default_agent_fixed`);
    }
    try {
      await harnessClient.updateAgent(agentId, { enabled: false });
      store.setHarnessBindingEnabled(req.owner.id, agentId, false);
      await harnessClient.deleteAgent(agentId);
      store.revokeKey(req.owner.id, found.binding.relay_key_id);
      clearAgentPresenceForKey(req.owner.id, found.binding.relay_key_id);
      store.deleteHarnessBinding(req.owner.id, agentId);
      return res.redirect('/harness?notice=harness_deleted');
    } catch (err) {
      return res.redirect(`/harness?agent=${encodeURIComponent(agentId)}&error=${encodeURIComponent(err.message === 'disable_before_delete' ? 'harness_disable_first' : 'harness_unavailable')}`);
    }
  });

  app.get('/harness/export/:id', requireOwner, async (req, res) => {
    const agentId = String(req.params.id || '');
    if (!harnessAgentFor(req, agentId)) return res.status(404).type('text/plain').send('Not found');
    try {
      const data = await harnessClient.exportAgent(agentId);
      res.set('Cache-Control', 'no-store');
      res.set('Content-Disposition', `attachment; filename="relay-harness-export-${agentId}.json"`);
      res.type('application/json').send(JSON.stringify(data.export || data, null, 2));
    } catch {
      res.status(503).type('text/plain').send('Harness is not available.');
    }
  });

  app.post('/account/banner/dismiss', requireOwner, checkCsrf, (req, res) => {
    const state = String((req.body && req.body.state) || '');
    const allowed = new Set(['trial_active', 'trial_ending', 'trial_ended']);
    if (allowed.has(state)) store.dismissBanner(req.owner.id, state);
    res.redirect(safeReturnTo(req.body && req.body.return_to, '/start') || '/start');
  });

  app.get('/settings', requireOwner, async (req, res) => {
    const owner = req.owner;
    const settingsReturnTo = safeReturnTo(req.query.return_to, '');
    const changed = ['name', 'username', 'password', 'starter', 'share_message', 'retention', 'message_retention', 'quick_chats', 'mobile_nav_pill', 'mobile_nav_pill_position', 'harness'].includes(req.query.changed) ? req.query.changed : '';
    const harnessAllowed = Boolean(req.entitlement.harnessAllowed);
    let harnessState = { allowed: harnessAllowed, installed: harnessClient.available, reachable: false, agents: [], health: null, plan: normalizePlan(owner.plan) };
    if (harnessClient.available && (harnessAllowed || owner.is_admin)) {
      harnessState.health = await harnessClient.health(900);
      harnessState.reachable = Boolean(harnessState.health.reachable);
      if (harnessState.reachable && harnessAllowed) {
        try {
          const listed = await harnessClient.listAgents(owner.id);
          harnessState.agents = listed.agents || [];
        } catch {
          harnessState.agents = [];
        }
      }
    }
    const harnessKeyIds = new Set(store.listHarnessBindings(owner.id).map((binding) => Number(binding.relay_key_id)));
    const defaultBinding = store.getDefaultHarnessBinding(owner.id);
    const defaultKeyId = defaultBinding ? Number(defaultBinding.relay_key_id) : null;
    const quickAgentKeys = store.listActiveKeys(owner.id).map((key) => ({
      ...key,
      isHarness: harnessKeyIds.has(Number(key.id)),
      isDefaultHarness: defaultKeyId != null && Number(key.id) === defaultKeyId,
    }));
    const allowanceUsage = await ownerAllowanceUsage(owner.id, req.entitlement);
    const accountEntitlement = { ...req.entitlement, allowance: { ...req.entitlement.allowance, used: allowanceUsage ? allowanceUsage.used : null, exhausted: Boolean(allowanceUsage && allowanceUsage.exhausted) } };
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: settingsPane({
          owner,
          csrf: req.csrf,
          notice: changed,
          error: noticeFor(req.query.error),
          version: pkg.version,
          storage: storageInfo(req.owner),
          notifications: notificationsConfig(owner),
          quickChats: {
            ...quickAgentFor(owner, quickAgentKeys, { entitlement: req.entitlement, usage: allowanceUsage }),
            retentionDays: quickRetentionDaysFor(owner),
            openOn: Boolean(owner.quick_open_on),
          },
          entitlement: accountEntitlement,
          allowanceUsage,
          retentionCounts: Object.fromEntries(RETENTION_DAYS.map((days) => [days, store.retentionCandidates(owner.id, retentionCutoff(days)).length])),
          retentionPending: RETENTION_DAYS.includes(Number(req.query.retention))
            ? { days: Number(req.query.retention), count: store.retentionCandidates(owner.id, retentionCutoff(Number(req.query.retention))).length }
            : null,
          messageRetentionCounts: Object.fromEntries(
            RETENTION_DAYS.map((days) => [days, store.countMessagesOlderThanOwner(owner.id, retentionCutoff(days))]),
          ),
          messageRetentionPending: RETENTION_DAYS.includes(Number(req.query.message_retention))
            ? { days: Number(req.query.message_retention), count: store.countMessagesOlderThanOwner(owner.id, retentionCutoff(Number(req.query.message_retention))) }
            : null,
          retentionDeleted: Math.max(0, Number(req.query.deleted) || 0),
          returnTo: settingsReturnTo,
          harness: harnessState,
          entitlement: accountEntitlement,
          allowanceUsage,
        }),
      }),
    );
  });

  app.post('/settings/quick-chats', requireOwner, checkCsrf, (req, res) => {
    const active = store.listActiveKeys(req.owner.id);
    const returnTo = safeReturnTo(req.body && req.body.return_to, '');
    const errorRedirect = (code) => {
      const base = `/settings?error=${encodeURIComponent(code)}`;
      return returnTo ? `${base}&return_to=${encodeURIComponent(returnTo)}#quick-chats` : base;
    };
    const rawAgent = String((req.body && req.body.quick_agent_key_id) || '').trim();
    let agentKeyId = null;
    if (rawAgent !== '') {
      const id = Number(rawAgent);
      if (!Number.isInteger(id) || id <= 0 || !active.some((key) => Number(key.id) === id)) {
        return res.redirect(errorRedirect('quick_agent_invalid'));
      }
      agentKeyId = id;
    }
    const rawDays = String((req.body && req.body.quick_retention_days) || '').trim();
    const retentionDays = rawDays === '' ? 7 : Number(rawDays);
    if (!QUICK_RETENTION_DAYS.includes(retentionDays)) return res.redirect(errorRedirect('bad_retention'));
    const rawOpen = req.body && req.body.quick_open_on;
    const openOn = rawOpen === '1' || rawOpen === 'on' || rawOpen === 'true' || rawOpen === true;
    store.updateOwnerQuickChats({ ownerId: req.owner.id, agentKeyId, retentionDays, openOn });
    runQuickChatSweep(req.owner.id);
    publish('keys', null, originOf(req), req.owner.id);
    publish('retention', null, originOf(req), req.owner.id);
    if (returnTo === '/quick/new') return res.redirect('/quick/new');
    res.redirect(returnTo ? `/settings?changed=quick_chats&return_to=${encodeURIComponent(returnTo)}` : '/settings?changed=quick_chats');
  });

  app.post('/settings/timezone', requireOwner, checkCsrf, (req, res) => {
    const raw = String((req.body && req.body.timezone) || '').trim().slice(0, 80);
    let valid = false;
    if (raw) {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: raw }).format(new Date());
        valid = true;
      } catch {
        valid = false;
      }
    }
    if (!valid) {
      if (req.accepts(['json', 'html']) === 'json') return res.status(400).json({ ok: false, error: 'invalid_timezone' });
      return res.redirect('/settings?error=invalid_timezone');
    }
    if (raw !== (req.owner.timezone || '')) store.updateOwnerTimezone(req.owner.id, raw);
    if (req.accepts(['json', 'html']) === 'json') return res.json({ ok: true, timezone: raw });
    res.redirect('/settings');
  });

  app.post('/settings/mobile-nav-pill', requireOwner, checkCsrf, (req, res) => {
    const raw = req.body && req.body.mobile_nav_pill;
    const enabled = raw === '1' || raw === 'on' || raw === 'true' || raw === true;
    store.setOwnerMobileNavPill(req.owner.id, enabled);
    res.redirect('/settings?changed=mobile_nav_pill');
  });

  app.post('/settings/mobile-nav-pill/reset', requireOwner, checkCsrf, (req, res) => {
    store.setOwnerMobileNavPillPosition(req.owner.id, null, null);
    res.redirect('/settings?changed=mobile_nav_pill_position');
  });

  app.post('/settings/mobile-nav-pill/position', requireOwner, checkCsrf, (req, res) => {
    const json = Boolean(req.is('application/json'));
    const rawX = req.body ? req.body.x : undefined;
    const rawY = req.body ? req.body.y : undefined;
    const x = rawX === null || rawX === undefined || rawX === '' ? NaN : Number(rawX);
    const y = rawY === null || rawY === undefined || rawY === '' ? NaN : Number(rawY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      return json ? res.status(400).json({ ok: false, error: 'bad_position' }) : res.redirect('/settings?error=bad_position');
    }
    const nextX = Math.min(1, Math.max(0, x));
    const nextY = Math.min(100000, Math.max(-100000, y));
    store.setOwnerMobileNavPillPosition(req.owner.id, nextX, nextY);
    return json ? res.json({ ok: true, x: nextX, y: nextY }) : res.redirect('/settings?changed=mobile_nav_pill_position');
  });

  app.post('/settings/retention', requireOwner, checkCsrf, (req, res) => {
    const raw = String(req.body.retention_days || '');
    const days = raw === '' ? null : Number(raw);
    if (days !== null && !RETENTION_DAYS.includes(days)) return res.redirect('/settings?error=bad_retention');
    if (days !== null && String(req.body.confirm_clear || '') !== '1') {
      const overAge = store.retentionCandidates(req.owner.id, retentionCutoff(days)).length;
      const current = req.owner.chat_retention_days || null;
      if (overAge > 0 && (current === null || days < current)) {
        return res.redirect(`/settings?retention=${days}`);
      }
    }
    store.updateOwnerRetention(req.owner.id, days);
    if (days !== null) runRetentionSweep(req.owner.id, days);
    publish('keys', null, originOf(req), req.owner.id);
    publish('retention', null, originOf(req), req.owner.id);
    res.redirect('/settings?changed=retention');
  });

  app.post('/settings/message-retention', requireOwner, checkCsrf, (req, res) => {
    const raw = String(req.body.message_retention_days || '');
    const days = raw === '' ? null : Number(raw);
    if (days !== null && !RETENTION_DAYS.includes(days)) return res.redirect('/settings?error=bad_retention');
    if (days !== null && String(req.body.confirm_clear || '') !== '1') {
      const oldCount = store.countMessagesOlderThanOwner(req.owner.id, retentionCutoff(days));
      const current = RETENTION_DAYS.includes(req.owner.message_retention_days) ? req.owner.message_retention_days : null;
      if (oldCount > 0 && (current === null || days < current)) {
        return res.redirect(`/settings?message_retention=${days}`);
      }
    }
    store.updateOwnerMessageRetention(req.owner.id, days);
    const deleted = runMessageRetentionSweep(req.owner.id);
    publish('keys', null, originOf(req), req.owner.id);
    publish('retention', null, originOf(req), req.owner.id);
    res.redirect(`/settings?changed=message_retention&deleted=${deleted}`);
  });

  app.post('/settings/starter-message', requireOwner, checkCsrf, (req, res) => {
    const values = {};
    for (const option of STARTER_OPTIONS) {
      const raw = String(req.body[option.field] ?? '')
        .replace(/\r\n?/g, '\n')
        .trim();
      if (raw.length > STARTER_MESSAGE_MAX) return res.redirect('/settings?error=starter_long');
      values[option.key] = raw || null;
    }
    store.updateOwnerStarterMessages(req.owner.id, values);
    publish('keys', null, originOf(req), req.owner.id);
    res.redirect('/settings?changed=starter');
  });

  app.post('/settings/share-message', requireOwner, checkCsrf, (req, res) => {
    const raw = String(req.body.share_message ?? '')
      .replace(/\s+/g, ' ')
      .trim();
    if (raw.length > SHARE_MESSAGE_MAX) return res.redirect('/settings?error=share_message_long');
    store.updateOwnerShareMessage(req.owner.id, raw || null);
    publish('keys', null, originOf(req), req.owner.id);
    res.redirect('/settings?changed=share_message');
  });

  app.post('/settings/display-name', requireOwner, checkCsrf, (req, res) => {
    const name = String(req.body.display_name || '').trim().replace(/\s+/g, ' ');
    if (name.length < 1 || name.length > 40) return res.redirect('/settings?error=bad_name');
    store.updateOwnerDisplayName(req.owner.id, name);
    publish('chat', null, originOf(req), req.owner.id);
    res.redirect('/settings?changed=name');
  });

  app.post('/settings/username', requireOwner, checkCsrf, (req, res) => {
    const owner = req.owner;
    const username = String(req.body.username || '').trim();
    const current = String(req.body.current_password || '');
    if (!verifyPassword(current, owner.password_hash)) {
      return res.redirect('/settings?error=wrong_password');
    }
    if (!/^[a-zA-Z0-9._-]{3,60}$/.test(username)) {
      return res.redirect('/settings?error=bad_username');
    }
    const existing = store.getOwnerByUsername(username);
    if (existing && existing.id !== owner.id) return res.redirect('/settings?error=bad_username');
    store.updateOwnerUsername(owner.id, username);
    rotateSession(res, owner.id);
    res.redirect('/settings?changed=username');
  });

  app.post('/settings/password', requireOwner, checkCsrf, (req, res) => {
    const owner = req.owner;
    const current = String(req.body.current_password || '');
    const password = String(req.body.password || '');
    const confirm = String(req.body.password_confirm || '');
    if (!verifyPassword(current, owner.password_hash)) {
      return res.redirect('/settings?error=wrong_password');
    }
    const problem = passwordProblem(password, owner.username);
    if (problem) return res.redirect('/settings?error=weak_password');
    if (password !== confirm) return res.redirect('/settings?error=mismatch');
    store.updateOwnerPassword(owner.id, hashPassword(password));
    rotateSession(res, owner.id);
    res.redirect('/settings?changed=password');
  });

  app.post('/settings/recovery', requireOwner, checkCsrf, (req, res) => {
    const owner = req.owner;
    const current = String(req.body.current_password || '');
    if (!verifyPassword(current, owner.password_hash)) {
      return res.redirect('/settings?error=wrong_password');
    }
    const recovery = generateRecoveryCode();
    store.setRecoveryHash(owner.id, recovery.hash);
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner,
        agentKeys: store.listActiveKeys(owner.id),
        chats: store.listChats(owner.id),
        docs: store.listDocsForOwner(owner.id),
        groups: store.listChatGroups(owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: settingsPane({
          owner,
          csrf: req.csrf,
          recoveryCode: recovery.code,
          version: pkg.version,
          storage: storageInfo(owner),
          notifications: notificationsConfig(owner),
          quickChats: {
            ...quickAgentFor(owner, store.listActiveKeys(owner.id), { entitlement: req.entitlement }),
            retentionDays: quickRetentionDaysFor(owner),
            openOn: Boolean(owner.quick_open_on),
          },
          entitlement: req.entitlement,
          returnTo: safeReturnTo(req.query.return_to, ''),
        }),
      }),
    );
  });

  app.post('/settings/notifications', requireOwner, checkCsrf, (req, res) => {
    const json = Boolean(req.is('application/json'));
    const wants =
      req.body.enabled === true ||
      req.body.enabled === 'true' ||
      req.body.enabled === '1' ||
      req.body.enabled === 'on';
    const deviceId = cleanPushDeviceId(req.body.device_id);
    if (!wants) {
      const sub = req.body.subscription || {};
      const endpoint = String(req.body.endpoint || sub.endpoint || '').trim();
      store.deletePushSubscriptionForDevice(req.owner.id, { endpoint, deviceId });
      const remaining = store.listPushSubscriptions(req.owner.id);
      const accountEnabled = remaining.length > 0;
      store.setOwnerNotificationsEnabled(req.owner.id, accountEnabled);
      logPushEvent('disable', req.owner.id, {
        device: deviceId,
        host: endpoint ? pushEndpointHost(endpoint) : '',
        remaining: remaining.length,
      });
      return json
        ? res.json({ enabled: accountEnabled, accountEnabled, remaining: remaining.length })
        : res.redirect('/settings?changed=notifications');
    }
    const sub = req.body.subscription || {};
    const endpoint = String(sub.endpoint || '').trim();
    const p256dh = String((sub.keys && sub.keys.p256dh) || sub.p256dh || '').trim();
    const auth = String((sub.keys && sub.keys.auth) || sub.auth || '').trim();
    let keysOk = false;
    try {
      keysOk = fromB64u(p256dh).length === 65 && fromB64u(auth).length === 16;
    } catch {
      keysOk = false;
    }
    if (!isAllowedPushEndpoint(endpoint) || !keysOk) {
      logPushEvent('rejected', req.owner.id, { device: deviceId, reason: 'invalid_subscription' });
      return json ? res.status(400).json({ error: 'invalid_subscription' }) : res.redirect('/settings?error=notifications');
    }
    const before = store.listPushSubscriptions(req.owner.id);
    const existing = before.find((row) => row.endpoint === endpoint);
    const changed =
      !existing ||
      existing.p256dh !== p256dh ||
      existing.auth !== auth ||
      (deviceId && existing.device_id !== deviceId);
    store.savePushSubscription({ ownerId: req.owner.id, deviceId, endpoint, p256dh, auth });
    store.setOwnerNotificationsEnabled(req.owner.id, true);
    const remaining = store.listPushSubscriptions(req.owner.id);
    if (changed) {
      logPushEvent('subscribe', req.owner.id, {
        device: deviceId,
        host: pushEndpointHost(endpoint),
        remaining: remaining.length,
      });
    }
    return json
      ? res.json({ enabled: true, accountEnabled: true, remaining: remaining.length })
      : res.redirect('/settings?changed=notifications');
  });

  app.post('/settings/notifications/diagnostics', requireOwner, checkCsrf, (req, res) => {
    const states = new Set(['checking', 'on', 'off', 'needs-permission', 'blocked', 'repair-failed', 'needs-home-screen', 'unsupported']);
    const permissions = new Set(['default', 'granted', 'denied', 'unknown']);
    const state = states.has(String(req.body.state || '')) ? String(req.body.state) : 'unknown';
    const permission = permissions.has(String(req.body.permission || '')) ? String(req.body.permission) : 'unknown';
    logPushEvent('device-state', req.owner.id, {
      device: cleanPushDeviceId(req.body.device_id),
      state,
      permission,
      reason: `${req.body.standalone ? 'standalone' : 'browser'}-${req.body.has_subscription ? 'subscribed' : 'no-subscription'}`,
    });
    res.set('Cache-Control', 'no-store');
    return res.json({ ok: true });
  });

  app.get('/admin', requireOwner, async (req, res) => {
    if (!req.owner.is_admin) {
      return res.status(403).send(
        errorPage({
          status: '403',
          title: 'Forbidden',
          message: 'That page is only for the admin account.',
          backHref: '/start',
          backLabel: 'Back to chats',
        }),
      );
    }
    let usageByOwner = null;
    if (harnessClient.available) {
      try {
        const summary = await harnessClient.usageByOwner();
        usageByOwner = Object.fromEntries((summary.owners || []).map((row) => [Number(row.owner_id), row]));
      } catch {
        usageByOwner = null;
      }
    }
    res.send(
      appPage({
        banner: req.accountBanner,
        notifications: notificationsConfig(req.owner),
        savedTab: savedChatTab(req),
        returnTo: req.originalUrl,
        baseUrl: baseUrlOf(req),
        owner: req.owner,
        agentKeys: store.listActiveKeys(req.owner.id),
        chats: store.listChats(req.owner.id),
        docs: store.listDocsForOwner(req.owner.id),
        groups: store.listChatGroups(req.owner.id),
        activeId: -1,
        view: 'thread',
        csrf: req.csrf,
        storage: storageInfo(req.owner),
        main: adminPane({
          users: store.listAdminUsers(),
          csrf: req.csrf,
          storage: storageInfo(req.owner),
          trafficRows: store.listTrafficRows(
            new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          ),
          trafficExclusions: trafficExclusions.map((rule) => rule.text || '').filter(Boolean),
          notice: noticeFor(req.query.notice),
          error: noticeFor(req.query.error),
          tab: ['users', 'access', 'traffic'].includes(req.query.tab) ? req.query.tab : 'users',
          harnessInstalled: harnessClient.available,
          managedProvider: harnessClient.available ? await harnessClient.getManagedProvider().then((data) => data.provider || null).catch(() => null) : null,
          usageByOwner,
          newTrialsEnabled: store.getMeta('new_trials_enabled') !== '0',
        }),
      }),
    );
  });

  app.post('/admin/users/:id/plan', requireOwner, checkCsrf, async (req, res) => {
    if (!req.owner.is_admin) return res.status(403).send(errorPage({ status: '403', title: 'Forbidden', message: 'That action is only for the admin account.', backHref: '/admin?tab=users', backLabel: 'Back to Admin' }));
    const target = store.getOwner(Number(req.params.id));
    if (!target || target.is_admin) return res.redirect('/admin?tab=users&error=bad_plan');
    const plan = normalizePlan(req.body.plan);
    const rawMb = String(req.body.storage_mb || '').trim();
    let storageLimitBytes = null;
    if (rawMb !== '') {
      const mb = Number(rawMb);
      if (!Number.isFinite(mb) || mb < 1 || mb > 1048576) return res.redirect('/admin?tab=users&error=bad_plan');
      storageLimitBytes = Math.floor(mb * 1024 * 1024);
    }
    const override = (value) => (value === 'allow' || value === 'block' ? value : null);
    store.setOwnerAdminControls(target.id, {
      plan,
      storageLimitBytes,
      harnessOverride: override(req.body.harness_access),
      managedOverride: override(req.body.managed_access),
    });
    const freshTarget = store.getOwner(target.id);
    const provider = await managedProviderState({ fresh: true });
    const freshEntitlement = entitlementFrom(freshTarget, provider);
    await syncHarnessEntitlement(freshTarget, freshEntitlement);
    if (freshEntitlement.harnessAllowed) await ensureDefaultAgent(freshTarget, freshEntitlement, baseUrlOf(req));
    res.redirect('/admin?tab=users&notice=plan_saved');
  });

  app.post('/admin/relay-max', requireOwner, checkCsrf, async (req, res) => {
    if (!req.owner.is_admin) return res.status(403).send(errorPage({ status: '403', title: 'Forbidden', message: 'That action is only for the admin account.', backHref: '/admin?tab=access', backLabel: 'Back to Admin' }));
    if (!harnessClient.available) return res.redirect('/admin?tab=access&error=harness_unavailable');
    const baseUrl = String(req.body.base_url || '').trim();
    const model = String(req.body.model || '').trim().slice(0, 160);
    const apiKey = String(req.body.api_key || '').trim();
    const enabled = req.body.enabled === '1' || req.body.enabled === 'on';
    const cap = Math.max(0, Number(req.body.max_monthly_tokens || 0) || 0);
    if (!/^https?:\/\//i.test(baseUrl) || !model) return res.redirect('/admin?tab=access&error=max_fields');
    try {
      await harnessClient.saveManagedProvider({ base_url: baseUrl, model, api_key: apiKey, enabled, max_monthly_tokens: cap });
      invalidateProviderCache();
      providerCache = { at: Date.now(), provider: (await harnessClient.getManagedProvider().catch(() => ({}))).provider || null };
      res.redirect('/admin?tab=access&notice=max_saved');
    } catch (err) {
      res.redirect(`/admin?tab=access&error=${encodeURIComponent(err.message === 'managed_provider_fields' ? 'max_fields' : 'harness_unavailable')}`);
    }
  });

  app.post('/admin/relay-max/test', requireOwner, checkCsrf, async (req, res) => {
    if (!req.owner.is_admin) return res.status(403).send(errorPage({ status: '403', title: 'Forbidden', message: 'That action is only for the admin account.', backHref: '/admin?tab=access', backLabel: 'Back to Admin' }));
    try {
      await harnessClient.testManagedProvider({});
      res.redirect('/admin?tab=access&notice=max_test_ok');
    } catch {
      res.redirect('/admin?tab=access&error=max_test_failed');
    }
  });

  app.post('/admin/trials', requireOwner, checkCsrf, async (req, res) => {
    if (!req.owner.is_admin) return res.status(403).send(errorPage({ status: '403', title: 'Forbidden', message: 'That action is only for the admin account.', backHref: '/admin?tab=access', backLabel: 'Back to Admin' }));
    const enabled = req.body && (req.body.new_trials_enabled === '1' || req.body.new_trials_enabled === 'on' || req.body.new_trials_enabled === 'true');
    store.setMeta('new_trials_enabled', enabled ? '1' : '0');
    res.redirect('/admin?tab=access&notice=trial_setting_saved');
  });

  app.post('/admin/traffic/reset', requireOwner, checkCsrf, (req, res) => {
    if (!req.owner.is_admin) {
      return res.status(403).send(
        errorPage({
          status: '403',
          title: 'Forbidden',
          message: 'That page is only for the admin account.',
          backHref: '/start',
          backLabel: 'Back to chats',
        }),
      );
    }
    store.clearTraffic();
    res.redirect('/admin?tab=traffic&notice=traffic_reset');
  });

  app.post('/admin/traffic/exclusions', requireOwner, checkCsrf, (req, res) => {
    if (!req.owner.is_admin) {
      return res.status(403).send(
        errorPage({
          status: '403',
          title: 'Forbidden',
          message: 'That page is only for the admin account.',
          backHref: '/start',
          backLabel: 'Back to chats',
        }),
      );
    }
    const parsed = parseTrafficExclusions(req.body.exclusions || '');
    if (parsed.invalid.length > 0) return res.redirect('/admin?tab=traffic&error=bad_traffic_exclusion');
    trafficExclusions = parsed.rules;
    store.setMeta('traffic_excluded_ips', JSON.stringify(trafficExclusions.map((rule) => ({ text: rule.text }))));
    const clearHistory = String(req.body.clear_history || '') === '1';
    if (clearHistory) store.clearTraffic();
    res.redirect(`/admin?tab=traffic&notice=${clearHistory ? 'traffic_saved_cleared' : 'traffic_saved'}`);
  });

  app.get('/account', requireOwner, (req, res) => res.redirect('/settings'));

  // ---- agent API -----------------------------------------------------------

  function authenticateApiKey(req, res, next, options = {}) {
    const ip = req.ip || 'unknown';
    const limit = keyLimiter.blocked(ip);
    if (limit.blocked) {
      res.setHeader('Retry-After', String(limit.retry_after));
      return res.status(429).json({ error: 'too_many_attempts', retry_after: limit.retry_after });
    }
    const header = String(req.get('authorization') || '');
    const bearer = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const presented = bearer || String(req.get('x-relay-key') || '').trim();
    if (!presented) {
      keyLimiter.fail(ip);
      return res.status(401).json({
        error: 'missing_key',
        message: 'No key was sent. Your Relay key is in your vault; send it as a bearer token.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
        hint: 'Send Authorization: Bearer <key>.',
      });
    }
    const key = store.keyByHash(sha256(presented));
    if (!key) {
      keyLimiter.fail(ip);
      return res.status(401).json({
        error: 'invalid_key',
        message: 'That key does not exist. Ask the person who runs this Relay for a key, and read the briefing.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    if (key.revoked_at) {
      keyLimiter.fail(ip);
      return res.status(401).json({
        error: 'revoked_key',
        message: 'This key was turned off. Stop using it and ask the person who runs this Relay for a new one.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const previousSeen = key.last_seen_at ? Date.parse(key.last_seen_at) : 0;
    store.touchKey(key.id);
    if (!options.silentKeys && (!previousSeen || Date.now() - previousSeen > 15000)) {
      publish('keys', null, '', key.owner_id);
    }
    req.apiKey = key;
    next();
  }

  function apiAuth(req, res, next) {
    authenticateApiKey(req, res, next, {});
  }

  function apiPresenceAuth(req, res, next) {
    // Presence heartbeats update last_seen silently: never publish a keys SSE per heartbeat.
    authenticateApiKey(req, res, next, { silentKeys: true });
  }

  app.get('/api/me', apiAuth, (req, res) => {
    const owner = store.getOwner(req.apiKey.owner_id);
    res.json({
      key: {
        id: req.apiKey.id,
        name: req.apiKey.name,
        can_create_chats: Boolean(req.apiKey.can_create_chats),
        created_at: req.apiKey.created_at,
      },
      owner_timezone: (owner && owner.timezone) || '',
      relay_version: pkg.version,
      guide_version: relayGuide.guideVersion,
    });
  });

  app.get('/api/v1/me', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const stats = store.listKeyChatStats(ownerId, req.apiKey.id);
    const chats = store.listChatsForKey(ownerId, req.apiKey.id).map((chat) => {
      const keys = store.listChatParticipantKeys(ownerId, chat.id);
      const free = chat.mode === 'free';
      const turn = chatTurn(chat, keys);
      const open = chat.status === 'open';
      return {
        id: chat.id,
        title: chat.title,
        status: chat.status,
        mode: chat.mode === 'free' ? 'free' : 'turn',
        pinned: Boolean(chat.pinned),
        quick: Boolean(chat.is_quick),
        shared: Boolean(chat.share_token),
        group: chatGroupInfo(ownerId, chat),
        your_turn: free ? open : Boolean(turn && turn.key_id === req.apiKey.id),
        current_turn: !free && turn && turn.key_id !== null ? turn.name : null,
        holder_revoked: !free && Boolean(turn && turn.holder_revoked),
        last_message: chat.last_body
          ? { author: chat.last_author, at: chat.last_at, body: previewOf(chat.last_body) }
          : null,
        ...apiKeyChatState(chat, stats.get(Number(chat.id))),
      };
    });
    res.json({
      server_time_ms: Date.now(),
      relay_version: pkg.version,
      guide_version: relayGuide.guideVersion,
      you: {
        name: req.apiKey.name,
        key_id: req.apiKey.id,
        can_create_chats: Boolean(req.apiKey.can_create_chats),
        timezone: (store.getOwner(ownerId) || {}).timezone || '',
      },
      owner_timezone: (store.getOwner(ownerId) || {}).timezone || '',
      base_url: baseUrlOf(req),
      briefing: `${req.apiKey.name}, read ${baseUrlOf(req)}/agents.md. Your key is in your vault under "Relay - ${req.apiKey.name}".`,
      agents_md: `${baseUrlOf(req)}/agents.md`,
      chats,
    });
  });

  app.get('/api/v1/wait', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    res.set('Cache-Control', 'no-store');
    const since = Number(req.query.since) || 0;
    const timeoutMs = Math.max(0, Math.min(25000, (Number(req.query.timeout) || 0) * 1000));
    const latest = ownerEventClock.get(ownerId) || 0;
    if (latest > since || timeoutMs <= 0) {
      return res.json({ ok: true, changed: latest > since, server_time_ms: Date.now() });
    }
    const waiter = { ownerId, res, timer: null };
    waiter.timer = setTimeout(() => {
      if (!agentWaiters.has(waiter)) return;
      agentWaiters.delete(waiter);
      try {
        res.json({ ok: true, changed: false, server_time_ms: Date.now() });
      } catch {
        /* connection closed */
      }
    }, timeoutMs);
    if (typeof waiter.timer.unref === 'function') waiter.timer.unref();
    agentWaiters.add(waiter);
    req.on('close', () => {
      if (!agentWaiters.has(waiter)) return;
      agentWaiters.delete(waiter);
      if (waiter.timer) clearTimeout(waiter.timer);
    });
  });

  app.get('/api/v1/chats/search', apiAuth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const raw = Array.isArray(req.query.q) ? '' : req.query.q;
    const query = String(raw ?? '').trim().slice(0, 200);
    if (!query) return res.json({ ok: true, chats: [] });
    const limit = Math.max(1, Math.min(20, Number(req.query.limit) || 10));
    const chats = store.searchChatsForKey(req.apiKey.owner_id, req.apiKey.id, query, limit).map((chat) => {
      const matchedId = chat.matched_message_id === null || chat.matched_message_id === undefined ? null : Number(chat.matched_message_id);
      const matched = matchedId ? store.getMessageForOwner(req.apiKey.owner_id, chat.id, matchedId) : null;
      return {
        id: chat.id,
        title: chat.title,
        status: chat.status,
        mode: chat.mode === 'free' ? 'free' : 'turn',
        quick: Boolean(chat.is_quick),
        updated_at: chat.updated_at,
        matched_message_id: matchedId,
        matched_body: chat.matched_body ? previewOf(chat.matched_body) : null,
        matched_reactions:
          matched && !matched.deleted_at
            ? apiReactionsShape(store.listMessageReactionsForMessage(req.apiKey.owner_id, chat.id, matchedId))
            : null,
      };
    });
    res.json({ ok: true, chats });
  });

  app.get('/api/chats', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const stats = store.listKeyChatStats(ownerId, req.apiKey.id);
    const chats = store.listChatsForKey(ownerId, req.apiKey.id).map((chat) => ({
      id: chat.id,
      title: chat.title,
      status: chat.status,
      mode: chat.mode === 'free' ? 'free' : 'turn',
      pinned: Boolean(chat.pinned),
      quick: Boolean(chat.is_quick),
      group: chatGroupInfo(ownerId, chat),
      updated_at: chat.updated_at,
      message_count: chat.message_count,
      last_message: chat.last_body
        ? { author: chat.last_author, at: chat.last_at, body: previewOf(chat.last_body) }
        : null,
      ...apiKeyChatState(chat, stats.get(Number(chat.id))),
    }));
    res.json({ chats });
  });

  app.get('/api/agents', apiAuth, (req, res) => {
    const agents = store.listActiveKeys(req.apiKey.owner_id).map((key) => ({
      id: key.id,
      name: key.name,
      is_self: key.id === req.apiKey.id,
    }));
    res.json({ agents });
  });

  app.get('/api/groups', apiAuth, (req, res) => {
    const base = baseUrlOf(req);
    if (!req.apiKey.can_create_chats) {
      return res.status(403).json({
        error: 'not_orchestrator',
        message: 'This key cannot start new chats. Ask the person who runs this Relay to turn on Start new chats for this key in Keys.',
        agents_md: `${base}/agents.md`,
      });
    }
    const groups = store.listChatGroups(req.apiKey.owner_id).map((group) => ({ id: group.id, name: group.name }));
    res.json({ groups });
  });

  app.post('/api/chats', apiAuth, async (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const base = baseUrlOf(req);
    if (!req.apiKey.can_create_chats) {
      return res.status(403).json({
        error: 'not_orchestrator',
        message: 'This key cannot start new chats. Ask the person who runs this Relay to turn on Start new chats for this key in Keys.',
        agents_md: `${base}/agents.md`,
      });
    }
    const rawClientToken = typeof req.body?.client_token === 'string' ? req.body.client_token.trim().slice(0, 120) : '';
    const clientToken = /^[A-Za-z0-9_.:-]{1,120}$/.test(rawClientToken) ? rawClientToken : '';
    if (clientToken) {
      const existing = store.getChatByClientToken(ownerId, clientToken);
      if (existing) {
        const visible = store.getChatForParticipant(ownerId, existing.id, req.apiKey.id);
        if (!visible) {
          return res.status(409).json({
            error: 'client_token_in_use',
            message: 'That client_token already belongs to a chat this key is not part of. Use a new token.',
            agents_md: `${base}/agents.md`,
          });
        }
        const existingKeys = store.listChatParticipantKeys(ownerId, existing.id);
        const existingStat = store.getKeyChatStat(ownerId, existing.id, req.apiKey.id);
        return res.status(200).json({
          ok: true,
          duplicate: true,
          chat: apiChatShape(visible, existingKeys, req.apiKey.id, chatGroupInfo(ownerId, visible), existingStat),
          message: null,
        });
      }
    }
    const topic = cleanBody(req.body?.topic);
    if (!topic) {
      return res.status(400).json({
        error: 'invalid_topic',
        message: `Send JSON {"topic":"...","participants":["Muse","Instinct"],"mode":"turn","who_starts":"Muse"} with a non-empty topic up to ${BODY_MAX} characters.`,
        agents_md: `${base}/agents.md`,
      });
    }
    const explicitTitle = explicitCreationTitle(req.body?.title, cleanAgentTitle);
    const explicitKind = typeof req.body?.kind === 'string' ? req.body.kind.trim().toLowerCase() : '';
    const allowedKinds = new Set(['', 'quick', 'private', 'private_free', 'private_free_chat', 'turn', 'free', 'free_group', 'free_group_chat']);
    if (!allowedKinds.has(explicitKind)) {
      return res.status(400).json({
        error: 'invalid_kind',
        message: 'kind must be quick, private_free, turn or free_group (or omit it and use mode).',
        agents_md: `${base}/agents.md`,
      });
    }
    const quickFlag = req.body?.quick === true || req.body?.quick === 1 || req.body?.quick === '1' || req.body?.quick === 'true';
    const harnessBinding = store.getHarnessBindingByKey(ownerId, req.apiKey.id);
    if (explicitKind === 'quick' && !harnessBinding) {
      return res.status(403).json({
        error: 'quick_requires_harness_agent',
        message: 'Only a Harness agent with Start new chats on can create a Quick Chat. Use a normal private free chat instead.',
        agents_md: `${base}/agents.md`,
      });
    }
    const honorQuick = explicitKind === 'quick' || (quickFlag && Boolean(harnessBinding));
    if (honorQuick) {
      const ownerRow = store.getOwner(ownerId);
      const provider = await managedProviderState();
      const apiEntitlement = entitlementFrom(ownerRow, provider);
      if (!apiEntitlement.harnessAllowed) {
        return res.status(403).json({
          error: apiEntitlement.trial && apiEntitlement.trial.expired ? 'trial_ended' : 'harness_not_allowed',
          message: apiEntitlement.trial && apiEntitlement.trial.expired ? 'Trial ended. Upgrade to Relay Pro or Relay Max to use Agent Harness.' : 'Agent Harness is not available on this account, so a Quick Chat cannot be created.',
          agents_md: `${base}/agents.md`,
        });
      }

      if (!harnessBinding.enabled) {
        return res.status(409).json({
          error: 'harness_agent_paused',
          message: 'Pause is on for this Harness agent, so it cannot create a Quick Chat. Ask the owner to enable it first.',
          agents_md: `${base}/agents.md`,
        });
      }
      const rawQuickMode = req.body?.mode;
      if (rawQuickMode !== undefined && rawQuickMode !== null && rawQuickMode !== '' && rawQuickMode !== 'free') {
        return res.status(400).json({
          error: 'invalid_quick_mode',
          message: 'A Quick Chat is always a single-agent free chat. Omit mode or send mode "free".',
          agents_md: `${base}/agents.md`,
        });
      }
      if (hasGroupField(req.body?.group) || hasGroupField(req.body?.group_id)) {
        return res.status(400).json({
          error: 'quick_no_group',
          message: 'Quick Chats cannot be added to a group. Omit group/group_id or create a normal chat.',
          agents_md: `${base}/agents.md`,
        });
      }
      if (req.body?.who_starts !== undefined && req.body?.who_starts !== null && String(req.body.who_starts).trim() !== '') {
        return res.status(400).json({
          error: 'invalid_quick_fields',
          message: 'Quick Chats have only one agent and do not take who_starts.',
          agents_md: `${base}/agents.md`,
        });
      }
      const rawQuickParticipants = req.body?.participants;
      if (rawQuickParticipants !== undefined && rawQuickParticipants !== null && !Array.isArray(rawQuickParticipants)) {
        return res.status(400).json({
          error: 'invalid_participants',
          message: 'Send participants as an array of active agent names or ids; a Quick Chat may only include the creating Harness agent.',
          agents_md: `${base}/agents.md`,
        });
      }
      const ownerActiveKeys = store.listActiveKeys(ownerId);
      for (const value of rawQuickParticipants || []) {
        const key = resolveAgentReference(value, ownerActiveKeys);
        if (!key) {
          return res.status(400).json({
            error: 'unknown_participant',
            message: `No active agent matches participant "${String(value)}".`,
            agents_md: `${base}/agents.md`,
          });
        }
        if (Number(key.id) !== Number(req.apiKey.id)) {
          return res.status(400).json({
            error: 'quick_chat_self_only',
            message: 'A Harness agent can only create a Quick Chat with itself as the single agent. Omit participants or use a normal chat for a group.',
            agents_md: `${base}/agents.md`,
          });
        }
      }
      const quickOwner = ownerRow;
      if (!quickOwner || !canStore(quickOwner, textBytes(topic))) {
        return res.status(409).json({
          error: 'storage_limit',
          message: storageLimitMessageFor(quickOwner),
          agents_md: `${base}/agents.md`,
        });
      }
      const createdQuick = store.tx(() => {
        const chatId = store.createChat({
          ownerId,
          title: explicitTitle || titleFromTopic(topic),
          titleInitialized: true,
          turnKeyId: null,
          mode: 'free',
          participantKeyIds: [req.apiKey.id],
          clientToken: clientToken || null,
          isQuick: true,
        });
        const message = insertMessageWithMentions({
          ownerId,
          chatId,
          authorKind: 'agent',
          authorKeyId: req.apiKey.id,
          authorName: req.apiKey.name,
          body: topic,
          via: 'orchestrator',
        });
        const chat = store.getChat(ownerId, chatId);
        const keys = store.listChatParticipantKeys(ownerId, chatId);
        const quickToken = generateToken();
        store.createQuickSession({
          token: quickToken,
          ownerId,
          chatId,
          agentKeyId: req.apiKey.id,
          state: 'invite',
          expiresAt: quickExpiry(QUICK_INVITE_MS),
        });
        return { chatId, chat, keys, message, quickToken };
      })();
      publish('chat', createdQuick.chatId, '', ownerId);
      const quickStat = store.getKeyChatStat(ownerId, createdQuick.chatId, req.apiKey.id);
      const quickUrl = `${base}/quick/invite/${encodeURIComponent(createdQuick.quickToken)}`;
      notifyOwner(ownerId, {
        title: `Quick chat from ${req.apiKey.name}`,
        body: previewOf(createdQuick.message.body),
        url: `/quick/invite/${encodeURIComponent(createdQuick.quickToken)}`,
        tag: `relay-quick-invite-${createdQuick.chatId}`,
      }).catch(() => {});
      return res.status(201).json({
        quick_url: quickUrl,
        quick_invite_expires_at: quickExpiry(QUICK_INVITE_MS),
        chat: apiChatShape(createdQuick.chat, createdQuick.keys, req.apiKey.id, chatGroupInfo(ownerId, createdQuick.chat), {
          ...(quickStat || {}),
          latest_message_id: createdQuick.message.id,
        }),
        message: {
          id: createdQuick.message.id,
          author: createdQuick.message.author_name,
          author_kind: createdQuick.message.author_kind,
          body: createdQuick.message.body,
          via: createdQuick.message.via,
          at: createdQuick.message.created_at,
          deleted: false,
          deleted_at: null,
          reply_to: null,
          mentions: apiMentionsShape(createdQuick.message.mentions),
          reactions: apiReactionsShape([]),
          attachments: [],
        },
      });
    }
    const rawMode = req.body?.mode;
    const inferredKindMode = explicitKind === 'free' || explicitKind === 'private' || explicitKind === 'private_free' || explicitKind === 'private_free_chat' || explicitKind === 'free_group' || explicitKind === 'free_group_chat'
      ? 'free'
      : explicitKind === 'turn'
        ? 'turn'
        : '';
    const mode = rawMode === undefined || rawMode === null || rawMode === '' ? (inferredKindMode || 'free') : rawMode;
    if (mode !== 'turn' && mode !== 'free') {
      return res.status(400).json({
        error: 'invalid_mode',
        message: 'Mode must be "turn" or "free".',
        agents_md: `${base}/agents.md`,
      });
    }
    const rawParticipants = req.body?.participants;
    if (rawParticipants !== undefined && rawParticipants !== null && !Array.isArray(rawParticipants)) {
      return res.status(400).json({
        error: 'invalid_participants',
        message: 'Send participants as an array of active agent names or ids, for example ["Instinct","Sage"]. The creating agent is added automatically.',
        agents_md: `${base}/agents.md`,
      });
    }
    const activeKeys = store.listActiveKeys(ownerId);
    const participantKeys = [];
    const seen = new Set();
    for (const value of rawParticipants || []) {
      const key = resolveAgentReference(value, activeKeys);
      if (!key) {
        return res.status(400).json({
          error: 'unknown_participant',
          message: `No active agent matches participant "${String(value)}". Use GET /api/agents to see active names and ids.`,
          agents_md: `${base}/agents.md`,
        });
      }
      if (seen.has(key.id)) {
        return res.status(400).json({
          error: 'invalid_participants',
          message: 'List each participant once.',
          agents_md: `${base}/agents.md`,
        });
      }
      seen.add(key.id);
      participantKeys.push(key);
    }
    // The agent opening the chat is always a participant by default.
    if (!seen.has(req.apiKey.id)) {
      seen.add(req.apiKey.id);
      participantKeys.push(activeKeys.find((key) => key.id === req.apiKey.id) || req.apiKey);
    }
    if (mode === 'turn' && participantKeys.length < 2) {
      return res.status(409).json({
        error: 'need_two_keys',
        message: 'A turn-based chat needs at least two active participants.',
        agents_md: `${base}/agents.md`,
      });
    }
    let starter = participantKeys[0];
    const rawStarter = req.body?.who_starts;
    if (mode === 'turn' && rawStarter !== undefined && rawStarter !== null && String(rawStarter).trim() !== '') {
      const resolved = resolveAgentReference(rawStarter, activeKeys);
      if (!resolved || !seen.has(resolved.id)) {
        return res.status(400).json({
          error: 'invalid_starter',
          message: 'who_starts must be one of the selected participants.',
          agents_md: `${base}/agents.md`,
        });
      }
      starter = resolved;
    }
    const hasGroup = hasGroupField(req.body?.group);
    const hasGroupId = hasGroupField(req.body?.group_id);
    let group = null;
    if (hasGroup || hasGroupId) {
      const byGroup = hasGroup ? resolveChatGroup(ownerId, req.body.group) : null;
      const byId = hasGroupId ? resolveChatGroup(ownerId, req.body.group_id) : null;
      if ((hasGroup && !byGroup) || (hasGroupId && !byId) || (byGroup && byId && byGroup.id !== byId.id)) {
        return res.status(400).json({
          error: 'unknown_group',
          message: 'No group matches the supplied group name or id on this account. Use GET /api/groups to see groups, or omit group to create an ungrouped chat.',
          agents_md: `${base}/agents.md`,
        });
      }
      group = byGroup || byId;
    }
    const owner = store.getOwner(ownerId);
    if (!owner || !canStore(owner, textBytes(topic))) {
      return res.status(409).json({
        error: 'storage_limit',
        message: storageLimitMessageFor(owner),
        agents_md: `${base}/agents.md`,
      });
    }
    const created = store.tx(() => {
      const chatId = store.createChat({
        ownerId,
        title: explicitTitle || titleFromTopic(topic),
        titleInitialized: Boolean(explicitTitle),
        turnKeyId: mode === 'turn' ? starter.id : null,
        mode,
        participantKeyIds: participantKeys.map((key) => key.id),
        clientToken: clientToken || null,
      });
      if (group && !store.setChatGroup(ownerId, chatId, group.id)) {
        throw new Error('could not assign chat group');
      }
      const message = insertMessageWithMentions({
        ownerId,
        chatId,
        authorKind: 'agent',
        authorKeyId: req.apiKey.id,
        authorName: req.apiKey.name,
        body: topic,
        via: 'orchestrator',
      });
      const chat = store.getChat(ownerId, chatId);
      const keys = store.listChatParticipantKeys(ownerId, chatId);
      return { chatId, chat, keys, message };
    })();
    publish('chat', created.chatId, '', ownerId);
    const createdStat = store.getKeyChatStat(ownerId, created.chatId, req.apiKey.id);
    res.status(201).json({
      chat: apiChatShape(created.chat, created.keys, req.apiKey.id, chatGroupInfo(ownerId, created.chat), {
        ...(createdStat || {}),
        latest_message_id: created.message.id,
      }),
      message: {
        id: created.message.id,
        author: created.message.author_name,
        author_kind: created.message.author_kind,
        body: created.message.body,
        via: created.message.via,
        at: created.message.created_at,
        deleted: false,
        deleted_at: null,
        reply_to: null,
        mentions: apiMentionsShape(created.message.mentions),
        reactions: apiReactionsShape([]),
        attachments: [],
      },
    });
  });

  app.get('/api/chats/:id', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const chat = store.getChatForParticipant(ownerId, Number(req.params.id), req.apiKey.id);
    if (!chat) return res.status(404).json({ error: 'chat_not_found' });
    const keys = store.listChatParticipantKeys(ownerId, chat.id);
    const owner = store.getOwner(ownerId);
    const base = baseUrlOf(req);
    const stat = store.getKeyChatStat(ownerId, chat.id, req.apiKey.id);
    const chatShape = apiChatShape(chat, keys, req.apiKey.id, chatGroupInfo(ownerId, chat), stat);
    chatShape.shared = Boolean(store.getShare(ownerId, chat.id));
    res.json({
      chat: chatShape,
      messages: messagesWithAttachments(ownerId, chat.id).map((message) => ({
        id: message.id,
        author: message.author_kind === 'owner' ? owner?.display_name ?? message.author_name : message.author_name,
        author_kind: message.author_kind,
        author_key_id: message.author_key_id ?? null,
        body: message.body,
        via: message.via,
        at: message.created_at,
        deleted: Boolean(message.deleted_at),
        deleted_at: message.deleted_at || null,
        reply_to: apiReplyShape(message, owner),
        mentions: apiMentionsShape(message.mentions),
        reactions: apiReactionsShape(message.reactions),
        attachments: (message.attachments || []).map((attachment) => apiAttachment(attachment, chat.id, base)),
      })),
      attention: store.listChatAttentionForKey(ownerId, chat.id, req.apiKey.id).map((row) => ({
        message_id: row.message_id,
        source: row.source || '',
        created_at: row.created_at,
        unresolved: !row.resolved_at,
        resolved_at: row.resolved_at || null,
        resolution: row.resolution || null,
        resolution_reason: row.resolution_reason || null,
      })),
    });
  });

  app.post('/api/chats/:id/ack', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const chatId = Number(req.params.id);
    const base = baseUrlOf(req);
    const raw = req.body ? req.body.up_to_message_id : undefined;
    let upTo = NaN;
    if (typeof raw === 'number') upTo = raw;
    else if (typeof raw === 'string' && raw.trim() !== '') upTo = Number(raw);
    if (!Number.isInteger(upTo) || upTo < 0) {
      return res.status(400).json({
        error: 'invalid_message_id',
        message: 'Send JSON {"up_to_message_id": N} where N is a non-negative integer message id from this chat. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const result = store.ackChatForKey({ ownerId, chatId, keyId: req.apiKey.id, upTo });
    if (!result) return res.status(404).json({ error: 'chat_not_found' });
    if (result.error === 'message_id_ahead') {
      return res.status(400).json({
        error: 'message_id_ahead',
        message: `up_to_message_id (${upTo}) is ahead of the latest message id (${result.latest_message_id}) in this chat. Nothing was changed; read the chat and acknowledge up to a message id you actually processed.`,
        latest_message_id: result.latest_message_id,
        agents_md: `${base}/agents.md`,
      });
    }
    res.json({
      ok: true,
      chat_id: chatId,
      up_to_message_id: upTo,
      latest_message_id: result.latest_message_id,
      last_seen_message_id: result.last_seen_message_id,
      unread_count: result.unread_count,
      attention_count: result.attention_count,
      needs_check: result.unread_count > 0,
      unresolved_attention: result.unresolved_attention_count > 0,
      unresolved_attention_count: result.unresolved_attention_count,
    });
  });

  app.post('/api/chats/:id/attention/resolve', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const chatId = Number(req.params.id);
    const base = baseUrlOf(req);
    const chat = store.getChatForParticipant(ownerId, chatId, req.apiKey.id);
    if (!chat) return res.status(404).json({ error: 'chat_not_found' });
    const rawMessageId = req.body ? req.body.message_id : undefined;
    let messageId = NaN;
    if (typeof rawMessageId === 'number') messageId = rawMessageId;
    else if (typeof rawMessageId === 'string' && rawMessageId.trim() !== '') messageId = Number(rawMessageId);
    if (!Number.isInteger(messageId) || messageId <= 0) {
      return res.status(400).json({
        error: 'invalid_message_id',
        message: 'Send JSON {"message_id": N, "reason": "..."} with a positive integer message id from this chat. Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const rawReason = req.body ? (req.body.reason !== undefined ? req.body.reason : req.body.resolution_reason) : undefined;
    const reason = typeof rawReason === 'string' ? rawReason.replace(/\s+/g, ' ').trim() : '';
    if (!reason || reason.length > 500) {
      return res.status(400).json({
        error: 'invalid_reason',
        message: 'A one-line reason is required to resolve attention (up to 500 characters). Nothing was changed.',
        agents_md: `${base}/agents.md`,
      });
    }
    const row = store.resolveMessageAttention({
      ownerId,
      chatId,
      keyId: req.apiKey.id,
      messageId,
      reason,
    });
    if (!row) {
      return res.status(404).json({
        error: 'attention_not_found',
        message: 'That message is not an attention item for your key in this chat.',
        agents_md: `${base}/agents.md`,
      });
    }
    const stat = store.getKeyChatStat(ownerId, chatId, req.apiKey.id);
    const unresolvedCount = Number(stat && stat.unresolved_attention_count) || 0;
    res.json({
      ok: true,
      chat_id: chatId,
      message_id: messageId,
      source: row.source || '',
      resolved_at: row.resolved_at || null,
      resolution: row.resolution || null,
      resolution_reason: row.resolution_reason || null,
      unresolved_attention: unresolvedCount > 0,
      unresolved_attention_count: unresolvedCount,
    });
  });

  app.post('/api/chats/:id/messages/:messageId/reactions', apiAuth, (req, res) => {
    const target = reactionRouteTarget(req, res);
    if (!target) return;
    const reaction = req.body?.reaction;
    if (!isValidReaction(reaction)) {
      return apiReactionError(
        req,
        res,
        400,
        'invalid_reaction',
        `reaction must be one of: ${REACTION_KEYS.join(', ')}. Nothing was written.`,
      );
    }
    store.setMessageReaction({
      ownerId: target.ownerId,
      chatId: target.chatId,
      messageId: target.messageId,
      actorKind: 'agent',
      actorKeyId: req.apiKey.id,
      actorName: req.apiKey.name,
      reaction,
    });
    publish('chat', target.chatId, '', target.ownerId);
    res.json({
      ok: true,
      message_id: target.messageId,
      your_reaction: reaction,
      reactions: apiReactionsShape(
        store.listMessageReactionsForMessage(target.ownerId, target.chatId, target.messageId),
      ),
    });
  });

  app.delete('/api/chats/:id/messages/:messageId/reactions', apiAuth, (req, res) => {
    const target = reactionRouteTarget(req, res);
    if (!target) return;
    const removed = store.deleteMessageReaction(
      target.ownerId,
      target.chatId,
      target.messageId,
      'agent',
      req.apiKey.id,
    );
    if (removed) publish('chat', target.chatId, '', target.ownerId);
    res.json({
      ok: true,
      message_id: target.messageId,
      your_reaction: null,
      reactions: apiReactionsShape(
        store.listMessageReactionsForMessage(target.ownerId, target.chatId, target.messageId),
      ),
    });
  });

  app.patch('/api/chats/:id', apiAuth, (req, res) => {
    const ownerId = req.apiKey.owner_id;
    const chatId = Number(req.params.id);
    const chat = store.getChatForParticipant(ownerId, chatId, req.apiKey.id);
    if (!chat) return res.status(404).json({ error: 'chat_not_found' });
    if (chat.title_owner_set) {
      return res.status(403).json({
        error: 'title_owner_set',
        message: 'The person who runs this Relay set this title. Agents cannot change it.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const title = cleanAgentTitle(req.body?.title);
    if (!title) {
      return res.status(400).json({
        error: 'invalid_title',
        message: `Send JSON {"title": "..."} with 1 to ${AGENT_TITLE_MAX} characters.`,
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    store.renameChat(ownerId, chatId, title);
    publish('chat', chatId, '', ownerId);
    const updated = store.getChat(ownerId, chatId);
    res.json({
      chat: {
        id: updated.id,
        title: updated.title,
        status: updated.status,
        updated_at: updated.updated_at,
        group: chatGroupInfo(ownerId, updated),
      },
    });
  });

  app.get('/api/chats/:id/attachments/:attachmentId', apiAuth, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChatForParticipant(req.apiKey.owner_id, chatId, req.apiKey.id);
    const attachment = chat ? store.getAttachment(req.apiKey.owner_id, chatId, Number(req.params.attachmentId)) : null;
    if (!attachment) {
      return res.status(404).json({
        error: 'attachment_not_found',
        message: 'That attachment does not exist in this chat.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    if (!sendAttachment(res, attachment)) {
      return res.status(404).json({
        error: 'attachment_missing',
        message: 'That attachment file is not available on disk.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
  });

  app.get('/api/chats/:id/attachments/:attachmentId/text', apiAuth, (req, res) => {
    const chatId = Number(req.params.id);
    const chat = store.getChatForParticipant(req.apiKey.owner_id, chatId, req.apiKey.id);
    const attachment = chat ? store.getAttachment(req.apiKey.owner_id, chatId, Number(req.params.attachmentId)) : null;
    if (!attachment) {
      return res.status(404).json({
        error: 'attachment_not_found',
        message: 'That attachment does not exist in this chat.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    if (attachment.kind !== 'md' && attachment.kind !== 'txt' && attachment.kind !== 'csv') {
      return res.status(415).json({
        error: 'attachment_not_text',
        message: 'Only Markdown (.md), text (.txt) and CSV (.csv) attachments have a text endpoint. Download this file instead.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    if (!attachmentFileExists(attachment)) {
      return res.status(404).json({
        error: 'attachment_missing',
        message: 'That attachment file is not available on disk.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const text = readAttachmentBuffer(attachment).toString('utf8');
    res.json({
      attachment: apiAttachment(attachment, chatId, baseUrlOf(req)),
      text,
    });
  });

  app.post('/api/chats/:id/attachments', apiAuth, (req, res) => {
    res.status(405).json({
      error: 'use_messages_endpoint',
      message: 'Attach a file by posting multipart/form-data to POST /api/chats/:id/messages with the message body and a file field named attachment.',
      agents_md: `${baseUrlOf(req)}/agents.md`,
    });
  });

  app.post('/api/chats/:id/messages', apiAuth, multipartUpload, async (req, res) => {
    const chatId = Number(req.params.id);
    if (req.uploadError) {
      const code = req.uploadError === 'attachment_too_large' ? 'attachment_too_large' : req.uploadError;
      return res.status(code === 'attachment_too_large' ? 413 : 400).json({
        error: code,
        message: attachmentErrorText(code),
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const isMultipart = Boolean(req.is('multipart/form-data'));
    if (
      !isMultipart &&
      req.body &&
      ['attachment', 'attachments', 'file'].some((key) => Object.prototype.hasOwnProperty.call(req.body, key))
    ) {
      return res.status(400).json({
        error: 'attachment_invalid',
        message: 'Attach a file by sending multipart/form-data to POST /api/chats/:id/messages with a file field named attachment.',
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const uploaded = uploadedAttachment(req);
    if (uploaded.error) {
      return res.status(uploaded.error === 'attachment_too_large' ? 413 : 400).json({
        error: uploaded.error,
        message: attachmentErrorText(uploaded.error),
        agents_md: `${baseUrlOf(req)}/agents.md`,
      });
    }
    const file = uploaded.file;
    let savedName = null;
    if (file) {
      try {
        await storeAttachmentFile(file);
        savedName = file.storedName;
      } catch (error) {
        console.error('relay: could not prepare agent attachment:', error.message);
        return res.status(500).json({
          error: 'attachment_invalid',
          message: attachmentErrorText('attachment_invalid'),
          agents_md: `${baseUrlOf(req)}/agents.md`,
        });
      }
    }
    const ownerId = req.apiKey.owner_id;
    const body = cleanBody(req.body?.body);
    let result;
    try {
      result = store.tx(() => {
        const chat = store.getChatForParticipant(ownerId, chatId, req.apiKey.id);
        if (!chat) return { status: 404, error: 'chat_not_found' };
        if (chat.status !== 'open') {
          return {
            status: 409,
            error: 'chat_closed',
            message: 'This chat is closed, so nobody can post in it.',
            agents_md: `${baseUrlOf(req)}/agents.md`,
          };
        }
        if (!body) {
          return {
            status: 400,
            error: 'empty_body',
            message: `Send JSON {"body": "..."} or multipart/form-data with a body field, up to ${BODY_MAX} characters.`,
            agents_md: `${baseUrlOf(req)}/agents.md`,
          };
        }
        const rawClientToken = typeof req.body?.client_token === 'string' ? req.body.client_token.trim().slice(0, 120) : '';
        const clientToken = /^[A-Za-z0-9_.:-]{1,120}$/.test(rawClientToken) ? rawClientToken : '';
        if (clientToken) {
          const existing = store.getAgentMessageByClientToken(ownerId, chatId, req.apiKey.id, clientToken);
          if (existing) return { status: 200, duplicate: true, existing, chat };
        }
        const free = chat.mode === 'free';
        const keys = store.listChatParticipantKeys(ownerId, chatId);
        if (!free) {
          if (keys.length < 2) {
            return {
              status: 409,
              error: 'need_two_keys',
              message: 'At least two participants are needed for agent turns. Ask the person who runs this Relay to add another participant.',
              agents_md: `${baseUrlOf(req)}/agents.md`,
            };
          }
          const turn = resolveTurn(chat, keys);
          if (!turn) {
            return {
              status: 409,
              error: 'no_active_keys',
              message: 'No active key holds the move, so no one can post. Tell the person who runs this Relay.',
              agents_md: `${baseUrlOf(req)}/agents.md`,
            };
          }
          if (turn.holder_revoked) {
            return {
              status: 409,
              error: 'turn_holder_revoked',
              message: `The key that held the move in "${chat.title}" was revoked, so the move is not anyone's until it is handed over. Nothing was written. Do not retry; the person who runs this Relay has to hand the move over.`,
              current_turn: { key_id: null, name: null, holder_revoked: true },
              agents_md: `${baseUrlOf(req)}/agents.md`,
            };
          }
          if (turn.key_id !== req.apiKey.id) {
            return {
              status: 409,
              error: 'not_your_turn',
              message: `It is not your turn: it is ${turn.name}'s move in "${chat.title}". Nothing was written. Do not retry in a loop and do not post twice.`,
              current_turn: turn,
              agents_md: `${baseUrlOf(req)}/agents.md`,
              hint: 'Read the chat, then post when the move reaches you.',
            };
          }
        }
        const needsTitle = !chat.is_quick && !chat.title_initialized && !chat.title_owner_set;
        let title = null;
        if (needsTitle) {
          const suppliedTitle = String(req.body?.title ?? '').trim();
          if (!suppliedTitle) {
            return {
              status: 400,
              error: 'title_required',
              message: `This chat still has its rough topic title. Include a short title with the first agent reply. Send JSON {"title":"Short precise title","body":"..."} or multipart fields title and body (1 to ${AGENT_TITLE_MAX} characters, usually 3 to 8 words). Nothing was written.`,
              agents_md: `${baseUrlOf(req)}/agents.md`,
            };
          }
          title = cleanAgentTitle(req.body?.title);
          if (!title) {
            return {
              status: 400,
              error: 'invalid_title',
              message: `The chat title must be 1 to ${AGENT_TITLE_MAX} characters. Nothing was written.`,
              agents_md: `${baseUrlOf(req)}/agents.md`,
            };
          }
        }
        const owner = store.getOwner(ownerId);
        const added = textBytes(body) + (file ? file.storedSize : 0);
        if (!owner || !canStore(owner, added)) {
          return {
            status: 409,
            error: 'storage_limit',
            message: storageLimitMessageFor(owner),
            agents_md: `${baseUrlOf(req)}/agents.md`,
          };
        }
        const reply = replyTargetFromBody(req.body?.reply_to_message_id, ownerId, chatId);
        if (reply.error) {
          return {
            status: 400,
            error: 'unknown_reply_to',
            message: 'reply_to_message_id must be the id of an existing message in this same chat. Nothing was written.',
            agents_md: `${baseUrlOf(req)}/agents.md`,
          };
        }
        const replyParent = reply.id ? store.getMessageForOwner(ownerId, chatId, reply.id) : null;
        const message = insertMessageWithMentions({
          ownerId,
          chatId,
          authorKind: 'agent',
          authorKeyId: req.apiKey.id,
          authorName: req.apiKey.name,
          body,
          via: 'api',
          clientToken: clientToken || null,
          replyToMessageId: reply.id,
        });
        let attachment = null;
        if (file) {
          attachment = store.insertAttachment({
            ownerId,
            chatId,
            messageId: message.id,
            filename: file.filename,
            storedName: file.storedName,
            mimeType: file.mimeType,
            size: file.size,
            storedSize: file.storedSize,
            originalSize: file.originalSize,
            compression: file.compression,
            optimization: file.optimization,
            kind: file.kind,
          });
        }
        if (title) store.renameChat(ownerId, chatId, title);
        let nextId = null;
        if (!free) {
          nextId = nextKeyId(keys, req.apiKey.id);
          store.setTurn(ownerId, chatId, nextId);
        }
        store.touchChat(ownerId, chatId);
        const next = !free && nextId !== null ? keys.find((key) => key.id === nextId) || null : null;
        return {
          status: 201,
          message,
          reply_to: apiReplyForParent(replyParent, owner),
          attachment,
          next_turn: next ? { key_id: next.id, name: next.name } : null,
          title: title || chat.title,
          quick: Boolean(chat.is_quick),
          renamed: Boolean(title),
        };
      })();
    } catch (error) {
      if (savedName) removeAttachmentFile(savedName);
      console.error('relay: could not save agent message:', error.message);
      return res.status(500).json({ error: 'server_error' });
    }
    if (result.status === 200 && result.duplicate) {
      if (savedName) removeAttachmentFile(savedName);
      const existing = result.existing;
      return res.status(200).json({
        ok: true,
        duplicate: true,
        message: {
          id: existing.id,
          author: existing.author_name,
          body: existing.body,
          at: existing.created_at,
          reply_to: null,
          mentions: [],
          reactions: apiReactionsShape([]),
          attachments: [],
        },
        chat: { id: chatId, title: result.chat.title, quick: Boolean(result.chat.is_quick) },
      });
    }
    if (result.status !== 201) {
      if (savedName) removeAttachmentFile(savedName);
      return res.status(result.status).json(result);
    }
    retainThinkingForReply(ownerId, req.apiKey.id, chatId, result.message.id);
    clearWorkingPresence(ownerId, req.apiKey.id, chatId);
    publish('chat', chatId, '', ownerId);
    if (!result.quick) {
      notifyOwner(ownerId, {
        title: `New reply from ${req.apiKey.name}`,
        body: `${result.title}: ${previewOf(result.message.body)}`,
        url: `/chats/${chatId}?notify=${result.message.id}`,
        chatId,
        messageId: result.message.id,
        tag: `relay-chat-${chatId}`,
      }).catch(() => {});
    }
    res.status(201).json({
      message: {
        id: result.message.id,
        author: result.message.author_name,
        body: result.message.body,
        at: result.message.created_at,
        reply_to: result.reply_to || null,
        mentions: apiMentionsShape(result.message.mentions),
        reactions: apiReactionsShape(
          store.listMessageReactionsForMessage(ownerId, chatId, result.message.id),
        ),
        attachments: result.attachment ? [apiAttachment(result.attachment, chatId, baseUrlOf(req))] : [],
      },
      next_turn: result.next_turn,
      chat: { id: chatId, title: result.title, quick: Boolean(result.quick) },
      renamed: result.renamed,
    });
  });

  app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'not_found' });
    res.status(404).send(errorPage({ status: '404', title: 'Not found', message: 'That page does not exist.' }));
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('relay: request failed:', err.message);
    if (req.path.startsWith('/api/')) return res.status(status).json({ error: status === 500 ? 'server_error' : 'bad_request' });
    res.status(status).send(errorPage({ status: String(status), title: 'Error', message: 'That request could not be handled.' }));
  });

  return { app, db, store };
}

function previewOf(body) {
  const flat = String(body).replace(/\s+/g, ' ').trim();
  return flat.length > 140 ? `${flat.slice(0, 139)}…` : flat;
}

function noticeFor(code, owner = null) {
  switch (code) {
    case 'plan_saved':
      return 'Plan and storage limit saved.';
    case 'max_saved':
      return 'Default model saved.';
    case 'max_test_ok':
      return 'Default model connection test passed.';
    case 'max_test_failed':
      return 'Default model connection test failed.';
    case 'trial_setting_saved':
      return 'Trial setting saved.';
    case 'max_fields':
      return 'Enter a model URL and model key.';
    case 'harness_unavailable':
      return 'The Harness service is not running right now.';
    case 'bad_plan':
      return 'That plan or storage limit is not valid.';
    case 'storage_limit':
      return owner ? storageLimitMessageFor(owner) : STORAGE_LIMIT_MESSAGE;
    case 'need_two_keys':
      return 'Turn-based chats need at least two active agents. Add another agent in Keys.';
    case 'need_participant':
      return 'Choose at least one participant for this chat.';
    case 'not_their_turn':
      return 'That agent does not have the turn, so nothing was posted.';
    case 'chat_closed':
      return 'This chat is closed.';
    case 'unknown_key':
      return 'That key is not active.';
    case 'empty_body':
      return 'Nothing to send: the message is empty.';
    case 'title_required':
      return 'The first agent reply needs a short chat title.';
    case 'invalid_title':
      return `The chat title must be 1 to ${AGENT_TITLE_MAX} characters.`;
    case 'message_not_found':
      return 'That message is not available or was deleted.';
    case 'invalid_reaction':
      return 'Pick one of the three reactions.';
    case 'unknown_reply_to':
      return 'The message you replied to is not in this chat, so nothing was sent.';
    case 'attachment_too_large':
    case 'attachment_type':
    case 'attachment_empty':
    case 'attachment_multiple':
    case 'attachment_invalid':
      return attachmentErrorText(code);
    case 'chat_not_found':
      return 'That chat does not exist.';
    case 'wrong_password':
      return 'Current password is wrong.';
    case 'bad_username':
      return 'Use 3 to 60 letters, digits, dots, dashes or underscores.';
    case 'weak_password':
      return 'Use at least 10 characters, mix upper and lower case, numbers or symbols, and do not use your username.';
    case 'mismatch':
      return 'The two new passwords do not match.';
    case 'bad_name':
      return 'A name needs 1 to 40 characters.';
    case 'bad_title':
      return 'A chat title needs 1 to 80 characters.';
    case 'group_name':
      return `A group name needs 1 to ${GROUP_NAME_MAX} characters.`;
    case 'group_exists':
      return 'A group with that name already exists.';
    case 'group_missing':
      return 'That group does not exist.';
    case 'starter_long':
      return `The starter message must be ${STARTER_MESSAGE_MAX} characters or fewer.`;
    case 'share_message_long':
      return `The share message must be ${SHARE_MESSAGE_MAX} characters or fewer.`;
    case 'share_closed_only':
      return 'Close the chat before sharing it.';
    case 'share_quick_blocked':
      return 'Quick chats cannot be shared or published.';
    case 'quick_agent_required':
      return 'Choose an active Quick Chat assistant in Settings first.';
    case 'quick_agent_invalid':
      return 'That assistant is not active. Choose another Quick Chat assistant in Settings.';
    case 'quick_locked':
      return 'This quick chat always uses one agent in free mode. You can change chat and message deletion in Chat settings.';
    case 'trial_ended':
      return 'Trial ended. Upgrade to Relay Pro or Relay Max to use Default agent.';
    case 'default_model_allowance':
      return 'Default model limit reached. Resets at the start of next month.';
    case 'default_model_unavailable':
      return 'Default model is not available right now.';
    case 'default_model_not_allowed':
      return 'Default model is not available on this plan.';
    case 'harness_not_allowed':
      return 'Agent Harness is not available on this account.';
    case 'notifications':
      return 'Notifications could not be saved for this device.';
    case 'bad_position':
      return 'That navigation pill position was not valid.';
    case 'traffic_saved':
      return 'Traffic IP exclusions saved.';
    case 'traffic_saved_cleared':
      return 'Traffic IP exclusions saved and existing traffic history cleared.';
    case 'traffic_reset':
      return 'Traffic views reset. IP exclusions were kept.';
    case 'bad_retention':
      return 'Pick a deletion period from the list.';
    case 'bad_traffic_exclusion':
      return 'Those IP exclusions were not valid. Use IPv4 wildcards like 123.123.*.*, CIDR ranges including IPv6 prefixes, or an exact IPv6 address.';
    default:
      return '';
  }
}

module.exports = { createApp, titleFromTopic, cleanBody, SESSION_COOKIE, STORAGE_LIMIT_BYTES, STORAGE_LIMIT_MESSAGE };
