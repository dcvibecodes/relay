'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');
const zlib = require('node:zlib');
const { URL } = require('node:url');

const PREVIEW_URL_LIMIT = 3;
const POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000;
const REFRESH_RETRY_TTL_MS = 60 * 60 * 1000;
const FETCH_TOTAL_TIMEOUT_MS = 4000;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 128 * 1024;
const MAX_REDIRECTS = 3;
const MAX_CONCURRENT_FETCHES = 2;
const MAX_TITLE = 140;
const MAX_DESCRIPTION = 240;
const MAX_SITE = 60;
const MAX_IMAGE_URL = 2048;
const USER_AGENT = 'RelayLinkPreview/1.0 (+https://github.com/dcvibecodes/relay)';

function cleanText(value, max = 240) {
  return String(value == null ? '' : value)
    .replace(/<[^>]*>/g, ' ')
    .replace(/[<>\u0000-\u001f\u007f\u200b-\u200d\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
}

function decodeEntities(value) {
  return String(value == null ? '' : value).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (key === 'amp') return '&';
    if (key === 'lt') return '<';
    if (key === 'gt') return '>';
    if (key === 'quot') return '"';
    if (key === 'apos' || key === '#39') return "'";
    if (key === 'nbsp') return ' ';
    if (key === 'mdash') return '\u2014';
    if (key === 'ndash') return '\u2013';
    if (key === 'hellip') return '\u2026';
    if (key === 'lsquo') return '\u2018';
    if (key === 'rsquo') return '\u2019';
    if (key === 'ldquo') return '\u201c';
    if (key === 'rdquo') return '\u201d';
    if (key === 'copy') return '\u00a9';
    if (key === 'reg') return '\u00ae';
    if (key === 'trade') return '\u2122';
    if (key.startsWith('#x')) {
      const code = parseInt(key.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (key.startsWith('#')) {
      const code = parseInt(key.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return match;
  });
}

function normalizePreviewUrl(raw) {
  try {
    const url = new URL(String(raw || '').trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname || url.username || url.password) return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function trimUrlSuffix(match) {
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
  return { url, suffix };
}

function extractPreviewUrls(body, limit = PREVIEW_URL_LIMIT) {
  const lines = String(body == null ? '' : body).replace(/\r\n?/g, '\n').split('\n');
  const found = [];
  const seen = new Set();
  let inCodeFence = false;
  for (const line of lines) {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    let text = line.replace(/`[^`\n]+`/g, ' ');
    text = text.replace(/\[[^\]\n]+\]\([^)\n]+\)/g, ' ');
    text = text.replace(/<\/?[A-Za-z][^\n]*?>/g, ' ');
    const re = /\bhttps?:\/\/[^\s]+/gi;
    let match;
    while ((match = re.exec(text))) {
      const trimmed = trimUrlSuffix(match[0]);
      if (!/^https?:\/\//i.test(trimmed.url)) continue;
      const key = normalizePreviewUrl(trimmed.url);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      found.push({ url: trimmed.url, key });
      if (found.length >= limit) return found;
    }
  }
  return found;
}

function parseTagAttributes(tag) {
  const attrs = {};
  const source = String(tag || '')
    .replace(/^<\s*[^\s/>]+/, '')
    .replace(/\/?\s*>$/, '');
  const re = /([^\s=<>/'"]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let match;
  while ((match = re.exec(source))) {
    const key = match[1].toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (!(key in attrs)) attrs[key] = decodeEntities(value);
  }
  return attrs;
}

function resolveHttpUrl(raw, base) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value, base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return '';
    if (net.isIP(host) && !isPublicAddress(host)) return '';
    return url.href.slice(0, MAX_IMAGE_URL);
  } catch {
    return '';
  }
}

function parsePreviewMetadata(html, finalUrl) {
  const text = String(html || '');
  const meta = {};
  const metaRe = /<meta\b[^>]*>/gi;
  let match;
  while ((match = metaRe.exec(text))) {
    const attrs = parseTagAttributes(match[0]);
    const key = String(attrs.property || attrs.name || '').trim().toLowerCase();
    const content = attrs.content == null ? '' : attrs.content;
    if (key && content && !(key in meta)) meta[key] = content;
  }
  let pageTitle = '';
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(text);
  if (titleMatch) pageTitle = decodeEntities(titleMatch[1].replace(/<[^>]*>/g, ' '));
  let oembedUrl = '';
  const linkRe = /<link\b[^>]*>/gi;
  while ((match = linkRe.exec(text))) {
    const attrs = parseTagAttributes(match[0]);
    const rel = String(attrs.rel || '').toLowerCase().split(/\s+/);
    const type = String(attrs.type || '').toLowerCase().split(';')[0].trim();
    if (rel.includes('alternate') && type === 'application/json+oembed' && attrs.href) {
      oembedUrl = resolveHttpUrl(attrs.href, finalUrl);
      break;
    }
  }
  return {
    title: cleanText(meta['og:title'] || meta['twitter:title'] || pageTitle, MAX_TITLE),
    description: cleanText(meta['og:description'] || meta['twitter:description'] || meta.description || meta['description'], MAX_DESCRIPTION),
    siteName: cleanText(meta['og:site_name'] || '', MAX_SITE),
    imageUrl: resolveHttpUrl(meta['og:image'] || meta['og:image:secure_url'] || meta['twitter:image'] || meta['twitter:image:src'] || '', finalUrl),
    oembedUrl,
  };
}

function stripHtmlToText(value) {
  return decodeEntities(String(value || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseOEmbedMetadata(data, originalUrl) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const text = (value, max) => cleanText(decodeEntities(value), max);
  let title = text(data.title, MAX_TITLE);
  if (!title && typeof data.html === 'string') title = cleanText(stripHtmlToText(data.html), MAX_TITLE);
  let description = text(data.description, MAX_DESCRIPTION);
  const author = text(data.author_name, MAX_DESCRIPTION);
  if (!description && author) description = author;
  return {
    title,
    description,
    siteName: text(data.provider_name || data.site_name, MAX_SITE),
    imageUrl: resolveHttpUrl(data.thumbnail_url || data.thumbnail || '', originalUrl),
  };
}

function mergeMetadata(primary, fallback) {
  if (!fallback) return primary;
  return {
    title: primary.title || fallback.title || '',
    description: primary.description || fallback.description || '',
    siteName: primary.siteName || fallback.siteName || '',
    imageUrl: primary.imageUrl || fallback.imageUrl || '',
  };
}

function hasMeaningfulMetadata(meta) {
  return Boolean(meta && ((meta.title && meta.title.trim().length >= 2) || meta.description || meta.imageUrl));
}

function normalizeMetadata(meta) {
  if (!meta) return null;
  return {
    title: cleanText(meta.title, MAX_TITLE),
    description: cleanText(meta.description, MAX_DESCRIPTION),
    siteName: cleanText(meta.siteName, MAX_SITE),
    imageUrl: resolveHttpUrl(meta.imageUrl || '', 'https://invalid.invalid/'),
  };
}

function officialOEmbedEndpoint(url) {
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  if ((host === 'x.com' || host === 'twitter.com' || host === 'mobile.twitter.com') && /^\/[^/]+\/status\/\d+/i.test(parsed.pathname)) {
    return 'https://publish.twitter.com/oembed?format=json&omit_script=1&url=' + encodeURIComponent(parsed.href);
  }
  return null;
}

function isPublicIPv4(address) {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  if (a >= 224) return false;
  return true;
}

function expandIPv6(address) {
  const raw = address.toLowerCase().split('%')[0];
  const halves = raw.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? left.length !== 8 : missing < 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  const parsed = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    parsed.push(parseInt(group, 16));
  }
  return parsed;
}

function isPublicIPv6(address) {
  const groups = expandIPv6(address);
  if (!groups) return false;
  if (groups.every((group) => group === 0)) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;
  if (groups.slice(0, 5).every((group) => group === 0) && (groups[5] === 0 || groups[5] === 0xffff)) {
    const ipv4 = [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.');
    return isPublicIPv4(ipv4);
  }
  const first = groups[0];
  const second = groups[1];
  if ((first & 0xfe00) === 0xfc00) return false;
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return false;
  if ((first & 0xff00) === 0xff00) return false;
  if (first === 0x2001 && second === 0x0db8) return false;
  if (first === 0x0100 && second === 0 && groups[2] === 0 && groups[3] === 0) return false;
  if (first === 0x0064 && second === 0xff9b) return false;
  if (first === 0x2001 && (second === 0x0000 || second === 0x0002)) return false;
  if (first === 0x2002) return false;
  return true;
}

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return isPublicIPv4(address);
  if (family === 6) return isPublicIPv6(address);
  return false;
}

function isBlockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return !host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local');
}

async function resolvePublicTarget(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('scheme_not_allowed');
  if (url.username || url.password) throw new Error('credentials_not_allowed');
  if (isBlockedHostname(url.hostname)) throw new Error('host_not_allowed');
  const literalFamily = net.isIP(url.hostname);
  if (literalFamily) {
    if (!isPublicAddress(url.hostname)) throw new Error('private_address');
    return { address: url.hostname, family: literalFamily };
  }
  const records = await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (!records.length) throw new Error('dns_failed');
  if (records.some((record) => !isPublicAddress(record.address))) throw new Error('private_address');
  return { address: records[0].address, family: records[0].family };
}

function decodeStream(response) {
  const encoding = String(response.headers['content-encoding'] || '').trim().toLowerCase();
  if (!encoding || encoding === 'identity') return response;
  if (encoding === 'gzip' || encoding === 'x-gzip') return response.pipe(zlib.createGunzip());
  if (encoding === 'deflate') return response.pipe(zlib.createInflate());
  if (encoding === 'br') return response.pipe(zlib.createBrotliDecompress());
  throw new Error('encoding_not_allowed');
}

function requestText(urlString, { accept, allowedTypes, maxBytes, deadline, resolveTarget = resolvePublicTarget }) {
  return new Promise(async (resolve, reject) => {
    let current;
    try {
      current = new URL(urlString);
    } catch (error) {
      reject(error);
      return;
    }
    let redirects = 0;
    const finish = (err, value) => {
      if (err) reject(err);
      else resolve(value);
    };
    const attempt = async () => {
      try {
        const target = await resolveTarget(current);
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('timeout');
        const transport = current.protocol === 'https:' ? https : http;
        const request = transport.request(
          {
            protocol: current.protocol,
            hostname: current.hostname,
            port: current.port || undefined,
            path: current.pathname + current.search,
            method: 'GET',
            headers: {
              'user-agent': USER_AGENT,
              accept,
              'accept-language': 'en',
              'cache-control': 'no-cache',
            },
            lookup: (hostname, options, callback) => {
              if (options && options.all) callback(null, [{ address: target.address, family: target.family }]);
              else callback(null, target.address, target.family);
            },
            servername: current.protocol === 'https:' ? current.hostname : undefined,
            timeout: remaining,
          },
          (response) => {
            const status = Number(response.statusCode) || 0;
            if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
              response.resume();
              if (redirects >= MAX_REDIRECTS) {
                request.destroy();
                finish(new Error('too_many_redirects'));
                return;
              }
              redirects += 1;
              try {
                current = new URL(response.headers.location, current);
              } catch (error) {
                finish(error);
                return;
              }
              attempt();
              return;
            }
            const contentType = String(response.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
            if (status < 200 || status >= 300 || !allowedTypes.includes(contentType)) {
              response.resume();
              finish(new Error('unsupported_response'));
              return;
            }
            if (Number(response.headers['content-length']) > maxBytes * 4) {
              response.resume();
              finish(new Error('response_too_large'));
              return;
            }
            let stream;
            try {
              stream = decodeStream(response);
            } catch (error) {
              response.resume();
              finish(error);
              return;
            }
            const chunks = [];
            let total = 0;
            let done = false;
            const complete = (error) => {
              if (done) return;
              done = true;
              if (error) finish(error);
              else finish(null, { finalUrl: current.href, contentType, body: Buffer.concat(chunks).toString('utf8') });
            };
            stream.on('data', (chunk) => {
              if (done) return;
              const remainingBytes = maxBytes - total;
              if (remainingBytes <= 0) {
                if (typeof response.destroy === 'function') response.destroy();
                complete(null);
                return;
              }
              const piece = chunk.length > remainingBytes ? chunk.subarray(0, remainingBytes) : chunk;
              chunks.push(piece);
              total += piece.length;
              if (total >= maxBytes) {
                if (typeof response.destroy === 'function') response.destroy();
                complete(null);
              }
            });
            stream.on('end', () => complete(null));
            stream.on('error', (error) => complete(error));
          },
        );
        request.on('error', (error) => finish(error));
        request.setTimeout(Math.max(1, remaining), () => request.destroy(new Error('timeout')));
        request.end();
      } catch (error) {
        finish(error);
      }
    };
    attempt();
  });
}

async function fetchOEmbed(url, deadline) {
  const result = await requestText(url, {
    deadline,
    maxBytes: MAX_JSON_BYTES,
    accept: 'application/json',
    allowedTypes: ['application/json', 'application/json+oembed', 'text/json'],
  });
  let data;
  try {
    data = JSON.parse(result.body);
  } catch {
    throw new Error('invalid_json');
  }
  return parseOEmbedMetadata(data, url);
}

async function defaultFetchMetadata(url) {
  const key = normalizePreviewUrl(url);
  if (!key) return null;
  const deadline = Date.now() + FETCH_TOTAL_TIMEOUT_MS;
  const directOEmbed = officialOEmbedEndpoint(key);
  if (directOEmbed) {
    const oembed = await fetchOEmbed(directOEmbed, deadline);
    const normalized = normalizeMetadata(oembed);
    return hasMeaningfulMetadata(normalized) ? normalized : null;
  }
  const page = await requestText(key, {
    deadline,
    maxBytes: MAX_HTML_BYTES,
    accept: 'text/html,application/xhtml+xml',
    allowedTypes: ['text/html', 'application/xhtml+xml'],
  });
  let metadata = parsePreviewMetadata(page.body, page.finalUrl);
  const discovered = metadata.oembedUrl;
  if (discovered) {
    try {
      const remainingDeadline = deadline;
      const oembed = await fetchOEmbed(discovered, remainingDeadline);
      metadata = mergeMetadata(metadata, oembed);
    } catch {
      /* metadata from the page still stands */
    }
  }
  const normalized = normalizeMetadata(metadata);
  return hasMeaningfulMetadata(normalized) ? normalized : null;
}

function createLinkPreviewService({
  store,
  fetchMetadata = defaultFetchMetadata,
  now = () => Date.now(),
  onReady = () => {},
  maxRows = 1000,
} = {}) {
  const inFlight = new Map();
  const queue = [];
  const idleWaiters = [];
  let active = 0;

  function notifyIdle() {
    if (inFlight.size || queue.length) return;
    while (idleWaiters.length) idleWaiters.shift()();
  }

  function drain() {
    while (active < MAX_CONCURRENT_FETCHES && queue.length) {
      const key = queue.shift();
      const entry = inFlight.get(key);
      if (!entry) continue;
      active += 1;
      Promise.resolve()
        .then(() => fetchMetadata(entry.url))
        .then(
          (result) => ({ ok: true, result }),
          (error) => ({ ok: false, error }),
        )
        .then(({ ok, result }) => {
          const existing = store.getLinkPreview(key);
          let metadata = null;
          if (ok) metadata = normalizeMetadata(result);
          const fetchedAt = new Date(now()).toISOString();
          if (metadata && hasMeaningfulMetadata(metadata)) {
            store.saveLinkPreview(
              {
                url_key: key,
                url: key,
                status: 'ok',
                title: metadata.title,
                description: metadata.description,
                site_name: metadata.siteName,
                image_url: metadata.imageUrl,
                fetched_at: fetchedAt,
                expires_at: new Date(now() + POSITIVE_TTL_MS).toISOString(),
              },
              maxRows,
            );
            for (const waiter of entry.waiters.values()) onReady(waiter);
          } else if (existing && existing.status === 'ok') {
            store.saveLinkPreview(
              {
                ...existing,
                expires_at: new Date(now() + REFRESH_RETRY_TTL_MS).toISOString(),
              },
              maxRows,
            );
          } else {
            store.saveLinkPreview(
              {
                url_key: key,
                url: key,
                status: ok ? 'empty' : 'error',
                title: '',
                description: '',
                site_name: '',
                image_url: '',
                fetched_at: fetchedAt,
                expires_at: new Date(now() + NEGATIVE_TTL_MS).toISOString(),
              },
              maxRows,
            );
          }
        })
        .catch(() => {
          /* cache failures never surface */
        })
        .finally(() => {
          inFlight.delete(key);
          active -= 1;
          drain();
          notifyIdle();
        });
    }
    notifyIdle();
  }

  function schedule(url, key, context) {
    let entry = inFlight.get(key);
    if (!entry) {
      entry = { url, waiters: new Map() };
      inFlight.set(key, entry);
      queue.push(key);
    }
    if (context && context.ownerId != null && context.chatId != null) {
      entry.waiters.set(`${context.ownerId}:${context.chatId}`, { ownerId: context.ownerId, chatId: context.chatId });
    }
    drain();
  }

  function previewsForMessage(body, context = {}) {
    const urls = extractPreviewUrls(body || '');
    if (!urls.length) return [];
    const previews = [];
    const nowMs = now();
    for (const { url, key } of urls) {
      const cached = store.getLinkPreview(key);
      const expiresAt = cached ? Date.parse(cached.expires_at) : 0;
      const unexpired = Boolean(cached && Number.isFinite(expiresAt) && expiresAt > nowMs);
      if (cached && cached.status === 'ok') {
        previews.push({
          url,
          title: cached.title || '',
          description: cached.description || '',
          siteName: cached.site_name || '',
          imageUrl: cached.image_url || '',
        });
      }
      if (!unexpired) schedule(url, key, context);
    }
    return previews;
  }

  function whenIdle() {
    if (!inFlight.size && !queue.length) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return { previewsForMessage, whenIdle };
}

module.exports = {
  PREVIEW_URL_LIMIT,
  POSITIVE_TTL_MS,
  NEGATIVE_TTL_MS,
  extractPreviewUrls,
  normalizePreviewUrl,
  parsePreviewMetadata,
  parseOEmbedMetadata,
  normalizeMetadata,
  hasMeaningfulMetadata,
  isPublicAddress,
  resolvePublicTarget,
  requestText,
  officialOEmbedEndpoint,
  defaultFetchMetadata,
  createLinkPreviewService,
};
