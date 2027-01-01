'use strict';

const path = require('node:path');
const crypto = require('node:crypto');

// Orchestrator attachments: one file per message.
// Every supported attachment — documents and images — is capped at 5 MB. The
// multipart reader allows a little overhead for form fields and boundaries but
// nothing close to unbounded.
const DOC_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_MAX_BYTES = DOC_MAX_BYTES;
const MAX_UPLOAD_BYTES = DOC_MAX_BYTES + 512 * 1024;
const ATTACHMENT_ACCEPT =
  '.pdf,.md,.markdown,.doc,.docx,.txt,.csv,.xls,.xlsx,.png,.jpg,.jpeg,.webp,.gif';
const SUPPORTED_ATTACHMENT_TEXT =
  'Supported files: PDF, Markdown, Word, text, Excel, CSV and images (PNG, JPG, WEBP, GIF). Maximum 5 MB.';

const OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

const TYPES = {
  '.pdf': {
    kind: 'pdf',
    ext: '.pdf',
    mime: 'application/pdf',
    max: DOC_MAX_BYTES,
    mimes: ['application/pdf', 'application/octet-stream'],
    check: (buf) => buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-',
  },
  '.md': {
    kind: 'md',
    ext: '.md',
    mime: 'text/markdown',
    max: DOC_MAX_BYTES,
    mimes: ['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream'],
    text: true,
    check: isPlainText,
  },
  '.markdown': {
    kind: 'md',
    ext: '.md',
    mime: 'text/markdown',
    max: DOC_MAX_BYTES,
    mimes: ['text/markdown', 'text/x-markdown', 'text/plain', 'application/octet-stream'],
    text: true,
    check: isPlainText,
  },
  '.txt': {
    kind: 'txt',
    ext: '.txt',
    mime: 'text/plain',
    max: DOC_MAX_BYTES,
    mimes: ['text/plain', 'application/octet-stream'],
    text: true,
    check: isPlainText,
  },
  '.csv': {
    kind: 'csv',
    ext: '.csv',
    mime: 'text/csv',
    max: DOC_MAX_BYTES,
    mimes: ['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel', 'application/octet-stream'],
    text: true,
    check: isPlainText,
  },
  '.docx': {
    kind: 'docx',
    ext: '.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    max: DOC_MAX_BYTES,
    mimes: [
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/zip',
      'application/octet-stream',
    ],
    check: (buf) => hasMagic(buf, ZIP_MAGIC),
  },
  '.doc': {
    kind: 'doc',
    ext: '.doc',
    mime: 'application/msword',
    max: DOC_MAX_BYTES,
    mimes: ['application/msword', 'application/octet-stream'],
    check: (buf) => hasMagic(buf, OLE_MAGIC),
  },
  '.xlsx': {
    kind: 'xlsx',
    ext: '.xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    max: DOC_MAX_BYTES,
    mimes: [
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/zip',
      'application/octet-stream',
    ],
    check: (buf) => hasMagic(buf, ZIP_MAGIC),
  },
  '.xls': {
    kind: 'xls',
    ext: '.xls',
    mime: 'application/vnd.ms-excel',
    max: DOC_MAX_BYTES,
    mimes: ['application/vnd.ms-excel', 'application/octet-stream'],
    check: (buf) => hasMagic(buf, OLE_MAGIC),
  },
  '.png': {
    kind: 'image',
    ext: '.png',
    mime: 'image/png',
    max: IMAGE_MAX_BYTES,
    mimes: ['image/png', 'application/octet-stream'],
    check: (buf) => hasMagic(buf, PNG_MAGIC),
  },
  '.jpg': {
    kind: 'image',
    ext: '.jpg',
    mime: 'image/jpeg',
    max: IMAGE_MAX_BYTES,
    mimes: ['image/jpeg', 'image/jpg', 'application/octet-stream'],
    check: (buf) => hasMagic(buf, JPEG_MAGIC),
  },
  '.jpeg': {
    kind: 'image',
    ext: '.jpg',
    mime: 'image/jpeg',
    max: IMAGE_MAX_BYTES,
    mimes: ['image/jpeg', 'image/jpg', 'application/octet-stream'],
    check: (buf) => hasMagic(buf, JPEG_MAGIC),
  },
  '.gif': {
    kind: 'image',
    ext: '.gif',
    mime: 'image/gif',
    max: IMAGE_MAX_BYTES,
    mimes: ['image/gif', 'application/octet-stream'],
    check: (buf) => {
      const head = buf.subarray(0, 6).toString('ascii');
      return head === 'GIF87a' || head === 'GIF89a';
    },
  },
  '.webp': {
    kind: 'image',
    ext: '.webp',
    mime: 'image/webp',
    max: IMAGE_MAX_BYTES,
    mimes: ['image/webp', 'application/octet-stream'],
    check: (buf) =>
      buf.length >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP',
  },
};

function hasMagic(buf, magic) {
  if (buf.length < magic.length) return false;
  for (let i = 0; i < magic.length; i += 1) {
    if (buf[i] !== magic[i]) return false;
  }
  return true;
}

function isPlainText(buf) {
  return buf.length > 0 && !buf.includes(0);
}

function safeFilename(input) {
  let name = String(input ?? '').replace(/\\/g, '/');
  name = name.split('/').pop() || '';
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!name || name === '.' || name === '..') return '';
  if (name.length > 180) {
    const ext = path.extname(name).slice(0, 20);
    name = `${name.slice(0, 180 - ext.length)}${ext}`;
  }
  return name;
}

function normalizeMime(input) {
  return String(input ?? '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
}

/**
 * Validate an uploaded file server-side. Never trusts the filename for storage;
 * returns the sanitized display name, canonical MIME type and a random stored name.
 */
function validateAttachment(file) {
  if (!file || !file.buffer) throw Object.assign(new Error('upload_missing'), { code: 'attachment_type' });
  const original = safeFilename(file.filename);
  if (!original) throw Object.assign(new Error('invalid filename'), { code: 'attachment_type' });
  const ext = path.extname(original).toLowerCase();
  const spec = TYPES[ext];
  if (!spec) throw Object.assign(new Error('unsupported file type'), { code: 'attachment_type' });
  const mime = normalizeMime(file.mimeType);
  if (!spec.mimes.includes(mime)) {
    throw Object.assign(new Error('mime does not match extension'), { code: 'attachment_type' });
  }
  const buffer = file.buffer;
  if (buffer.length === 0) throw Object.assign(new Error('empty file'), { code: 'attachment_empty' });
  if (buffer.length > spec.max) {
    throw Object.assign(new Error('file too large'), { code: 'attachment_too_large' });
  }
  if (!spec.check(buffer)) {
    throw Object.assign(new Error('file content does not match its type'), { code: 'attachment_type' });
  }
  const storedName = `${crypto.randomBytes(16).toString('hex')}${spec.ext}`;
  return {
    filename: original,
    storedName,
    mimeType: spec.mime,
    kind: spec.kind,
    size: buffer.length,
    buffer,
    text: spec.text ? buffer.toString('utf8') : null,
  };
}

function kindLabel(kind) {
  switch (kind) {
    case 'pdf':
      return 'PDF';
    case 'md':
      return 'Markdown';
    case 'txt':
      return 'Text';
    case 'csv':
      return 'CSV';
    case 'doc':
    case 'docx':
      return 'Word';
    case 'xls':
    case 'xlsx':
      return 'Excel';
    case 'image':
      return 'Image';
    default:
      return 'File';
  }
}

function formatBytes(size) {
  const n = Number(size) || 0;
  if (n >= 1024 * 1024) {
    const value = n / (1024 * 1024);
    return `${Number.isInteger(value) ? value : value.toFixed(1)} MB`;
  }
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${n} B`;
}

function contentDisposition(filename) {
  const safe = safeFilename(filename) || 'attachment';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function parseContentDisposition(header) {
  const result = {};
  const star = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;]+)/i.exec(header);
  const quoted = /filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(header);
  const plain = /filename\s*=\s*([^;]+)/i.exec(header);
  if (star) {
    try {
      result.filename = decodeURIComponent(star[1].trim());
    } catch {
      result.filename = star[1].trim();
    }
  } else if (quoted) {
    result.filename = quoted[1].replace(/\\(.)/g, '$1');
  } else if (plain) {
    result.filename = plain[1].trim();
  }
  const name = /name\s*=\s*"([^"]*)"/i.exec(header) || /name\s*=\s*([^;]+)/i.exec(header);
  if (name) result.name = name[1].trim();
  return result;
}

function parseMultipartBuffer(buffer, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];
  let pos = buffer.indexOf(delimiter);
  if (pos === -1) throw Object.assign(new Error('bad multipart'), { code: 'attachment_invalid' });
  while (pos !== -1) {
    let start = pos + delimiter.length;
    if (buffer[start] === 0x2d && buffer[start + 1] === 0x2d) break;
    if (buffer[start] === 0x0d && buffer[start + 1] === 0x0a) start += 2;
    const next = buffer.indexOf(delimiter, start);
    if (next === -1) break;
    let end = next;
    if (buffer[end - 2] === 0x0d && buffer[end - 1] === 0x0a) end -= 2;
    const part = buffer.subarray(start, end);
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) throw Object.assign(new Error('bad multipart part'), { code: 'attachment_invalid' });
    const headers = {};
    const headerLines = part.subarray(0, headerEnd).toString('utf8').split('\r\n');
    for (const line of headerLines) {
      const idx = line.indexOf(':');
      if (idx > 0) headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
    const cd = parseContentDisposition(headers['content-disposition'] || '');
    const data = part.subarray(headerEnd + 4);
    if (Object.prototype.hasOwnProperty.call(cd, 'filename')) {
      files.push({
        field: cd.name || '',
        filename: cd.filename,
        mimeType: normalizeMime(headers['content-type']),
        buffer: Buffer.from(data),
      });
    } else if (cd.name) {
      const value = data.toString('utf8');
      if (!Object.prototype.hasOwnProperty.call(fields, cd.name)) {
        fields[cd.name] = value;
      } else if (Array.isArray(fields[cd.name])) {
        fields[cd.name].push(value);
      } else {
        fields[cd.name] = [fields[cd.name], value];
      }
    }
    pos = next;
  }
  return { fields, files };
}

function readMultipart(req, maxBytes = MAX_UPLOAD_BYTES) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '');
    const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!/^multipart\/form-data/i.test(contentType) || !match) {
      req.resume();
      reject(Object.assign(new Error('not multipart'), { code: 'attachment_invalid' }));
      return;
    }
    const boundary = match[1] || match[2];
    const chunks = [];
    let total = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(Object.assign(new Error('upload too large'), { code: 'attachment_too_large' }));
        return;
      }
      try {
        resolve(parseMultipartBuffer(Buffer.concat(chunks), boundary));
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', () => reject(Object.assign(new Error('upload read error'), { code: 'attachment_invalid' })));
    req.on('aborted', () => reject(Object.assign(new Error('upload aborted'), { code: 'attachment_invalid' })));
  });
}

const ATTACHMENT_EXTENSIONS = Object.keys(TYPES);

function attachmentErrorText(code) {
  const prefix =
    code === 'attachment_type'
      ? 'That file type is not supported.'
      : code === 'attachment_too_large'
        ? 'File too large.'
        : code === 'attachment_multiple'
          ? 'Only one file can be attached to a message.'
          : code === 'attachment_empty'
            ? 'That file is empty.'
            : 'That file could not be uploaded.';
  return `${prefix} ${SUPPORTED_ATTACHMENT_TEXT}`;
}

module.exports = {
  DOC_MAX_BYTES,
  IMAGE_MAX_BYTES,
  MAX_UPLOAD_BYTES,
  ATTACHMENT_ACCEPT,
  ATTACHMENT_EXTENSIONS,
  SUPPORTED_ATTACHMENT_TEXT,
  TYPES,
  validateAttachment,
  kindLabel,
  formatBytes,
  attachmentErrorText,
  contentDisposition,
  safeFilename,
  readMultipart,
  parseMultipartBuffer,
};
