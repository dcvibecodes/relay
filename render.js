'use strict';

const { version: ASSET_VERSION } = require('./package.json');
const { THEME_COLORS, THEME_COOKIE } = require('./theme-colors');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ESCAPES[char]);
}

// Server-side fallback is always UTC; public/time.js rewrites these to the
// viewer's device time zone in the browser.
const clockFormat = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: 'UTC' });
const weekdayFormat = new Intl.DateTimeFormat('en-US', { weekday: 'short', timeZone: 'UTC' });
const dayMonthFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const dayMonthYearFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function asDate(iso) {
  const date = iso instanceof Date ? iso : new Date(iso);
  return Number.isNaN(date.getTime()) ? new Date() : date;
}

/** "1:42 pm" — used in chat lists and full moments. */
function formatClock(iso) {
  return clockFormat.format(asDate(iso)).toLowerCase();
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

/** "3:16 pm · 12/23/26 · Wed" — message header fallback, always UTC until time.js localizes it. */
function formatMessageTime(iso) {
  const date = asDate(iso);
  const numericDate = `${pad2(date.getUTCMonth() + 1)}/${pad2(date.getUTCDate())}/${String(date.getUTCFullYear()).slice(-2)}`;
  return `${formatClock(date)} · ${numericDate} · ${weekdayFormat.format(date)}`;
}

function startOfDay(date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

/** The time column of a chat row: clock today, "yesterday", a weekday, or a date. */
function formatListTime(iso, now = new Date()) {
  const date = asDate(iso);
  const days = Math.round((startOfDay(now) - startOfDay(date)) / 86400000);
  if (days <= 0) return formatClock(date);
  if (days === 1) return 'yesterday';
  if (days < 7) return weekdayFormat.format(date);
  if (date.getUTCFullYear() === now.getUTCFullYear()) return dayMonthFormat.format(date);
  return dayMonthYearFormat.format(date);
}

/** "12 Dec 2026, 1:42 pm" — used where the full moment matters (key list). */
function formatMoment(iso) {
  return `${dayMonthYearFormat.format(asDate(iso))}, ${formatClock(iso)}`;
}

function renderEmphasis(text) {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^\s*](?:[^*\n]*[^\s*])?)\*/g, '<em>$1</em>')
    .replace(/(^|[^A-Za-z0-9_])_([^\s_](?:[^_\n]*[^\s_])?)_(?![A-Za-z0-9_])/g, '$1<em>$2</em>');
}

function mentionNames(mentions) {
  const seen = new Set();
  const names = [];
  for (const mention of Array.isArray(mentions) ? mentions : []) {
    const raw = typeof mention === 'string' ? mention : mention && mention.name;
    const name = String(raw || '').trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names.sort((a, b) => b.length - a.length || a.localeCompare(b));
}

function isWordChar(ch) {
  return Boolean(ch) && /[\p{L}\p{N}_]/u.test(ch);
}

/**
 * Highlight stored @mentions in an already-escaped inline chunk. Only names
 * resolved by the server count, so ordinary @text never becomes a mention.
 * Code, links, raw tags and bare URLs were stashed earlier and are untouched.
 */
function stashMentions(text, names, stash) {
  if (!names.length || !text.includes('@')) return text;
  const prepared = names.map((name) => {
    const escaped = esc(name);
    return { text: escaped, lower: escaped.toLowerCase() };
  });
  let out = '';
  let index = 0;
  while (index < text.length) {
    if (text.charAt(index) !== '@' || isWordChar(text.charAt(index - 1))) {
      out += text.charAt(index);
      index += 1;
      continue;
    }
    let match = null;
    for (const name of prepared) {
      const end = index + 1 + name.text.length;
      if (text.slice(index + 1, end).toLowerCase() !== name.lower) continue;
      if (isWordChar(text.charAt(end))) continue;
      match = { end, label: text.slice(index, end) };
      break;
    }
    if (!match) {
      out += text.charAt(index);
      index += 1;
      continue;
    }
    out += stash(`<span class="msg-mention">${match.label}</span>`);
    index = match.end;
  }
  return out;
}

function inline(text, mentionList = []) {
  const escaped = esc(text);
  const saved = [];
  const stash = (html) => {
    const token = `\u0000${saved.length}\u0000`;
    saved.push(html);
    return token;
  };
  let out = escaped.replace(/`([^`\n]+)`/g, (match, code) => stash(`<code>${code}</code>`));
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (match, label, url) => {
    if (!/^https?:\/\//i.test(url)) return match;
    return stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${renderEmphasis(label)}</a>`);
  });
  out = out.replace(/&lt;\/?[A-Za-z][^\n]*?&gt;/g, (tag) => stash(tag));
  out = out.replace(/\bhttps?:\/\/[^\s]+/gi, (match) => {
    let url = match;
    let suffix = '';
    while (url) {
      const entity = /(?:&quot;|&#39;)$/.exec(url);
      if (entity) {
        suffix = entity[0] + suffix;
        url = url.slice(0, -entity[0].length);
        continue;
      }
      if (/[.,;:!?]$/.test(url)) {
        suffix = url.slice(-1) + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (url.endsWith(')') && (url.match(/\)/g) || []).length > (url.match(/\(/g) || []).length) {
        suffix = ')' + suffix;
        url = url.slice(0, -1);
        continue;
      }
      break;
    }
    if (!/^https?:\/\//i.test(url)) return match;
    return stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`) + suffix;
  });
  out = stashMentions(out, mentionList, stash);
  out = renderEmphasis(out);
  for (let i = saved.length - 1; i >= 0; i -= 1) {
    out = out.split(`\u0000${i}\u0000`).join(saved[i]);
  }
  return out;
}

function splitTableRow(line) {
  let text = String(line ?? '').trim();
  if (!text.includes('|')) return null;
  if (text.charAt(0) === '|') text = text.slice(1);
  const cells = [];
  let cell = '';
  let endedOnPipe = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text.charAt(i);
    if (ch === '\\' && text.charAt(i + 1) === '|') {
      cell += '|';
      i += 1;
      endedOnPipe = false;
      continue;
    }
    if (ch === '|') {
      cells.push(cell.trim());
      cell = '';
      endedOnPipe = true;
      continue;
    }
    cell += ch;
    endedOnPipe = false;
  }
  if (!endedOnPipe || cell.trim() !== '') cells.push(cell.trim());
  return cells;
}

function parseTableDelimiter(line) {
  const text = String(line ?? '').trim();
  if (!text || !text.includes('|')) return null;
  const cells = splitTableRow(text);
  if (!cells || !cells.length) return null;
  const alignments = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.charAt(0) === ':';
    const right = cell.charAt(cell.length - 1) === ':';
    alignments.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
  }
  return alignments;
}

function tableStartAt(lines, index) {
  if (index + 1 >= lines.length) return null;
  const header = String(lines[index] ?? '').replace(/\s+$/, '');
  if (!header.trim() || !header.includes('|')) return null;
  if (/^\s*[-*]\s+/.test(header) || /^\s*\d+[.)]\s+/.test(header)) return null;
  const alignments = parseTableDelimiter(lines[index + 1]);
  if (!alignments) return null;
  const headerCells = splitTableRow(header);
  if (!headerCells || headerCells.length !== alignments.length) return null;
  return { headerCells, alignments };
}

function tableAlignClass(alignment) {
  return alignment ? ` class="is-align-${alignment}"` : '';
}

function plainTableLabel(text) {
  return String(text ?? '')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function renderTable(headerCells, alignments, bodyLines, mentionList) {
  const labels = headerCells.map((cell) => plainTableLabel(cell));
  const head = headerCells
    .map((cell, index) => `<th${tableAlignClass(alignments[index])}>${inline(cell, mentionList)}</th>`)
    .join('');
  const rows = bodyLines
    .map((line) => {
      const cells = splitTableRow(line) || [];
      return `<tr>${headerCells
        .map((_, index) => `<td${tableAlignClass(alignments[index])} data-label="${esc(labels[index] || '')}">${inline(cells[index] || '', mentionList)}</td>`)
        .join('')}</tr>`;
    })
    .join('');
  const stackClass = headerCells.length > 2 ? ' msg-table-stack' : '';
  return `<div class="msg-table-wrap"><table class="msg-table${stackClass}" data-columns="${headerCells.length}"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

/**
 * Message bodies support basic markdown: blank lines split paragraphs, lines
 * starting with "- ", "* " or "1. " become lists, and inline bold/italic/code
 * and http(s) links are rendered. Everything is escaped before any tag is
 * added, so a body can never inject markup; unsupported markdown stays text.
 */
function renderBody(text, mentions = []) {
  const mentionList = mentionNames(mentions);
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let list = null;
  let inCodeFence = false;

  const flushPara = () => {
    if (para.length === 0) return;
    out.push(`<p>${para.map((line) => inline(line, mentionList)).join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (!list) return;
    out.push(`<${list.tag}>${list.items.map((item) => `<li>${inline(item, mentionList)}</li>`).join('')}</${list.tag}>`);
    list = null;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    const line = raw.replace(/\s+$/, '');
    if (/^\s*(?:```|~~~)/.test(line)) inCodeFence = !inCodeFence;
    if (line.trim() === '') {
      flushPara();
      flushList();
      continue;
    }
    const bullet = /^\s*[-*]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (!list || list.tag !== tag) {
        flushList();
        list = { tag, items: [] };
      }
      list.items.push(bullet ? bullet[1] : numbered[1]);
      continue;
    }
    if (!inCodeFence) {
      const table = tableStartAt(lines, index);
      if (table) {
        flushPara();
        flushList();
        const bodyLines = [];
        let cursor = index + 2;
        while (cursor < lines.length) {
          const row = lines[cursor].replace(/\s+$/, '');
          if (!row.trim() || !row.includes('|')) break;
          if (/^\s*(?:```|~~~)/.test(row)) break;
          bodyLines.push(row);
          cursor += 1;
        }
        out.push(renderTable(table.headerCells, table.alignments, bodyLines, mentionList));
        index = cursor - 1;
        continue;
      }
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return out.join('');
}

const ICONS = {
  back: '<path d="M15 5 8 12l7 7"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
  bolt: '<path d="M13 3 5.5 13H11l-1 8 8.5-11H13l0-7Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  chat: '<path d="M12 3.5c4.7 0 8.5 3.4 8.5 7.6s-3.8 7.6-8.5 7.6c-.9 0-1.8-.1-2.6-.4L5 20.5l1-3.6c-1.6-1.4-2.5-3.4-2.5-5.8C3.5 6.9 7.3 3.5 12 3.5Z"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  paste: '<rect x="6" y="4.5" width="12" height="16" rx="2.2"/><path d="M9 4.5V3.5A1.5 1.5 0 0 1 10.5 2h3A1.5 1.5 0 0 1 15 3.5v1"/><path d="M9.5 11h5M9.5 14.8h3.4"/>',
  share: '<circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="m8.2 10.8 7.6-4.4M8.2 13.2l7.6 4.4"/>',
  copy: '<rect x="8" y="8" width="11" height="12" rx="2"/><path d="M16 8V5.5A1.5 1.5 0 0 0 14.5 4h-9A1.5 1.5 0 0 0 4 5.5v9A1.5 1.5 0 0 0 5.5 16H8"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  collapse_all: '<path d="m7 6 5 3.5 5-3.5"/><path d="m7 18 5-3.5 5 3.5"/>',
  expand_all: '<path d="m7 9.5 5-3.5 5 3.5"/><path d="m7 14.5 5 3.5 5-3.5"/>',
  down: '<path d="M12 5v14M6 13l6 6 6-6"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8m-3 0h3v3"/>',
  settings: '<path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  logout: '<path d="M10 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20H10"/><path d="M15 8l4 4-4 4M19 12H9"/>',
  more: '<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>',
  trash: '<path d="M4 7h16"/><path d="M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7"/><path d="M6.5 7l.8 11.5A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.5L17.5 7"/><path d="M10 11v5M14 11v5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16v4ZM14 6l4 4"/>',
  book: '<path d="M5 4.5h8.5a3.5 3.5 0 0 1 3.5 3.5V20H8a3 3 0 0 1-3-3V4.5Z"/><path d="M5 17a3 3 0 0 1 3-3h9"/>',
  tag: '<path d="M20 13.2 13.2 20a2 2 0 0 1-2.8 0L4 13.6V4h9.6l6.4 6.4a2 2 0 0 1 0 2.8Z"/><circle cx="8.5" cy="8.5" r="1.2" fill="currentColor" stroke="none"/>',
  paperclip: '<path d="M20 11.5 12 19.5a4.5 4.5 0 0 1-6.4-6.4l8.6-8.6a3 3 0 0 1 4.2 4.2l-8.3 8.3a1.5 1.5 0 0 1-2.1-2.1l7.6-7.6"/>',
  download: '<path d="M12 4v11M7.5 11.5 12 16l4.5-4.5M5 20h14"/>',
  eye: '<path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z"/><circle cx="12" cy="12" r="2.7"/>',
  folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  folder_plus: '<g stroke-width="1.45"><mask id="folder-plus-badge-mask" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24"><rect x="0" y="0" width="24" height="24" fill="white" stroke="none"/><path d="M18.2 6.17V10.67M15.95 8.42H20.45" fill="none" stroke="black" stroke-width="1.15" stroke-linecap="round"/></mask><path d="M12.72 6.99H9.14L5.8 5.55H2.28Q1.98 5.55 1.98 5.85V17.69Q1.98 18.44 2.73 18.44H17.45Q18.2 18.44 18.2 17.69V14.38"/><path d="M4.36 9.37H12.48"/><circle cx="18.2" cy="8.42" r="4.06" fill="currentColor" stroke="none" mask="url(#folder-plus-badge-mask)"/></g>',
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.12 8.12 12 12M20 4 8.12 15.88M14.8 14.8 20 20"/>',
  send: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  up: '<path d="M12 19V5M6 11l6-6 6 6"/>',
  sidebar: '<rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M9 5v14"/>',
  users: '<circle cx="9" cy="8" r="3"/><path d="M3.5 19c.6-3 2.8-4.5 5.5-4.5s4.9 1.5 5.5 4.5"/><path d="M16 5.5a3 3 0 0 1 0 5.8"/><path d="M17.5 14.8c1.8.5 3 1.9 3.4 4.2"/>',
  reply: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v3"/>',
  smile: '<circle cx="12" cy="12" r="8.5"/><path d="M8.4 14a4.1 4.1 0 0 0 7.2 0"/><circle cx="9.2" cy="9.8" r=".9" fill="currentColor" stroke="none"/><circle cx="14.8" cy="9.8" r=".9" fill="currentColor" stroke="none"/>',
  pin: '<g transform="rotate(38 12 12)"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></g>',
  lock: '<rect x="5" y="10.5" width="14" height="10" rx="2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/>',
};

function icon(name, className = '') {
  const body = ICONS[name] || '';
  const cls = className ? ` class="${className}"` : '';
  return `<svg${cls} viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

// Flat filled reaction icons (3.2.4). Thumbs are golden yellow, the heart red;
// colours come from --reaction-icon-thumb / --reaction-icon-heart in styles.css.
const REACTION_ICON_PATHS = {
  thumbs_up:
    '<g transform="translate(0 1.2)"><rect x="2" y="10" width="3.6" height="9.6" rx="1.1"/><path d="M7.4 19.4V10.6L11 3.1c.4-.95 1.4-1.4 2.35-1.05.95.4 1.45 1.45 1.05 2.4l-1.3 3.95h5.15c1.35 0 2.35 1.25 2.05 2.55l-1.35 6.25c-.28 1.3-1.43 2.2-2.77 2.2H7.4z"/></g>',
  thumbs_down:
    '<g transform="translate(0 22.8) scale(1 -1)"><rect x="2" y="10" width="3.6" height="9.6" rx="1.1"/><path d="M7.4 19.4V10.6L11 3.1c.4-.95 1.4-1.4 2.35-1.05.95.4 1.45 1.45 1.05 2.4l-1.3 3.95h5.15c1.35 0 2.35 1.25 2.05 2.55l-1.35 6.25c-.28 1.3-1.43 2.2-2.77 2.2H7.4z"/></g>',
  heart:
    '<path d="M12 21.1c-.35 0-.7-.13-.97-.38C7.6 17.5 3 13.6 3 8.9 3 5.98 5.3 3.7 8.15 3.7c1.5 0 2.93.68 3.85 1.78.92-1.1 2.35-1.78 3.85-1.78C18.7 3.7 21 5.98 21 8.9c0 4.7-4.6 8.6-8.03 11.82-.27.25-.62.38-.97.38Z"/>',
};

function reactionIcon(key, className = '') {
  const body = REACTION_ICON_PATHS[key];
  if (!body) return '';
  const cls = `reaction-icon reaction-icon-${key}${className ? ` ${className}` : ''}`;
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">${body}</svg>`;
}

function layout({ title, body, bodyClass = '', appScript = true, authScript = false, toTopScript = false, feedbackScript = false, social = null, appSkeleton = false, safeArea = false }) {
  const v = encodeURIComponent(ASSET_VERSION);
  const socialTags = social
    ? `
<meta name="description" content="${esc(social.description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Relay">
<meta property="og:title" content="${esc(social.title)}">
<meta property="og:description" content="${esc(social.description)}">
<meta property="og:url" content="${esc(social.url)}">
<meta property="og:image" content="${esc(social.image)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="${esc(social.imageAlt)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(social.title)}">
<meta name="twitter:description" content="${esc(social.description)}">
<meta name="twitter:image" content="${esc(social.image)}">
<meta name="twitter:image:alt" content="${esc(social.imageAlt)}">`
    : '';
  return `<!doctype html>
<html lang="en" data-theme-cookie="${esc(THEME_COOKIE)}" data-theme-light-color="${esc(THEME_COLORS.light.chrome)}" data-theme-dark-color="${esc(THEME_COLORS.dark.chrome)}"${appSkeleton ? ' data-app-skeleton="1"' : ''}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}</title>${socialTags}
<meta name="theme-color" content="${esc(THEME_COLORS.light.chrome)}" media="(prefers-color-scheme: light)" data-theme-color="light">
<meta name="theme-color" content="${esc(THEME_COLORS.dark.chrome)}" media="(prefers-color-scheme: dark)" data-theme-color="dark">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Relay">
<meta name="relay-asset-version" content="${v}">
<link rel="icon" href="/relay-icon-dark.svg?v=${v}" type="image/svg+xml">
<link rel="icon" href="/icon-dark-32.png?v=${v}" sizes="32x32" type="image/png">
<link rel="icon" href="/icon-dark-16.png?v=${v}" sizes="16x16" type="image/png">
<link rel="apple-touch-icon" href="/icon-dark-180.png?v=${v}" sizes="180x180">
<link rel="manifest" href="/manifest.webmanifest?v=${v}" data-manifest-link>
<script src="/theme.js?v=${v}"></script>
<link rel="stylesheet" href="/styles.css?v=${v}">
<noscript><link rel="stylesheet" href="/starter-noscript.css?v=${v}"></noscript>
<script src="/time.js?v=${v}" defer></script>
</head>
<body class="${esc(bodyClass)}">
${body}
${appScript ? `<script src="/shortcuts.js?v=${v}" defer></script>\n<script src="/fuzzy-search.js?v=${v}" defer></script>\n<script src="/relay.js?v=${v}" defer></script>` : ''}${authScript ? `\n<script src="/auth.js?v=${v}" defer></script>` : ''}${toTopScript ? `\n<script src="/to-top.js?v=${v}" defer></script>` : ''}${feedbackScript ? `\n<script src="/feedback.js?v=${v}" defer></script>` : ''}
</body>
</html>`;
}

module.exports = {
  esc,
  formatClock,
  formatListTime,
  formatMoment,
  formatMessageTime,
  renderBody,
  icon,
  reactionIcon,
  layout,
};
