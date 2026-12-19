'use strict';

// Upload compression for attachments. The optimization settings, thresholds
// and failure handling mirror the Workspace app (todo/server.js): images are
// re-encoded with ImageMagick, PDFs with Ghostscript (skipping signed and
// password-protected files), and text-like documents are stored gzip-compressed.
// A candidate replaces the original only when it is meaningfully smaller.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFile } = require('node:child_process');
const { inspectPdfProtection, protectionStatus } = require('./pdf-protection');

const COMPRESSIBLE_TEXT_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.csv', '.json', '.html', '.htm', '.xml', '.svg',
  '.js', '.css', '.log', '.rtf', '.yaml', '.yml', '.tsv', '.sql', '.ini', '.conf',
]);
const IMAGE_COMPRESSION_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
const IMAGE_SIGNATURES = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif', '.webp': 'webp' };
const IMAGE_MAX_EDGE = 2200;
const IMAGE_JPEG_QUALITY = 75;
const IMAGE_PNG_QUALITY = 80;
const IMAGE_WEBP_QUALITY = 75;
const PDF_IMAGE_DPI = 130;
const PDF_MONO_DPI = 260;
const MIN_COMPRESSION_SAVINGS = 0.08;
const MIN_COMPRESSION_BYTES = 1024;
let imageMagickMissingLogged = false;

function isCompressibleText(name, mime) {
  if (COMPRESSIBLE_TEXT_EXTENSIONS.has(path.extname(String(name || '')).toLowerCase())) return true;
  return /^text\//i.test(String(mime || ''))
    || ['application/json', 'application/xml', 'application/javascript', 'image/svg+xml'].includes(String(mime || '').toLowerCase());
}

function compressionOutcome(kind, status, originalSize, storedSize = originalSize, extra = {}) {
  return {
    size: originalSize,
    storedSize,
    originalSize,
    compression: '',
    optimization: `${kind}:${status}`,
    ...extra,
  };
}

function logCompression(name, result) {
  const line = `[compression] ${name} ${result.optimization} ${result.originalSize}->${result.storedSize}`;
  if (/(?:unavailable|error|skipped-invalid)/.test(result.optimization)) console.warn(line);
  else console.log(line);
}

async function replaceIfSmaller(original, temp, minSavings = MIN_COMPRESSION_SAVINGS) {
  try {
    const [before, after] = await Promise.all([
      fs.promises.stat(original),
      fs.promises.stat(temp),
    ]);
    if (after.size > 0 && after.size < before.size * (1 - minSavings)) {
      await fs.promises.rename(temp, original);
      return after.size;
    }
  } catch { /* fall through to cleanup */ }
  await fs.promises.unlink(temp).catch(() => {});
  return null;
}

function execFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

async function readFileHead(filePath, length = 16) {
  const handle = await fs.promises.open(filePath, 'r');
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await handle.read(buffer, 0, length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => {});
  }
}

function signatureMatches(buffer, kind) {
  if (!buffer || !buffer.length) return false;
  const ascii = buffer.toString('latin1');
  if (kind === 'pdf') return ascii.startsWith('%PDF-');
  if (kind === 'png') return buffer.length >= 8
    && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (kind === 'jpeg') return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (kind === 'gif') return ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a');
  if (kind === 'webp') return buffer.length >= 12 && ascii.startsWith('RIFF') && ascii.slice(8, 12) === 'WEBP';
  if (kind === 'bmp') return ascii.startsWith('BM');
  if (kind === 'heic') {
    if (buffer.length < 16 || ascii.slice(4, 8) !== 'ftyp') return false;
    const brands = ascii.slice(8, 32);
    return ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1']
      .some((brand) => brands.includes(brand));
  }
  if (kind === 'zip') return ascii.startsWith('PK\x03\x04') || ascii.startsWith('PK\x05\x06') || ascii.startsWith('PK\x07\x08');
  if (kind === 'ole') return buffer.length >= 8
    && buffer.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]));
  return true;
}

async function docContentMatches(filePath, format) {
  if (!format || !format.signature) return true;
  const head = await readFileHead(filePath);
  return signatureMatches(head, format.signature);
}

function imageMagickCommand() {
  return process.env.IMAGEMAGICK_BIN || (process.platform === 'win32' ? 'magick' : 'convert');
}

async function optimizeImage(filePath, name) {
  const ext = path.extname(name).toLowerCase();
  if (!IMAGE_COMPRESSION_EXTENSIONS.has(ext)) return { status: 'skipped-type' };
  let matches = true;
  try {
    matches = await docContentMatches(filePath, { signature: IMAGE_SIGNATURES[ext] });
  } catch {
    matches = false;
  }
  if (!matches) return { status: 'skipped-invalid' };
  const temp = `${filePath}.opt-${crypto.randomUUID()}${ext}`;
  const command = imageMagickCommand();
  const args = [
    '-limit', 'area', '60000000',
    '-limit', 'memory', '256MiB',
    '-limit', 'map', '512MiB',
    filePath,
  ];
  if (ext === '.gif' || ext === '.webp') args.push('-coalesce');
  args.push('-auto-orient', '-resize', `${IMAGE_MAX_EDGE}x${IMAGE_MAX_EDGE}>`, '+profile', '!icc,*');
  if (ext === '.png') {
    args.push('-colors', '256', '-dither', 'FloydSteinberg', '-quality', String(IMAGE_PNG_QUALITY), '-define', 'png:compression-level=9');
  } else if (ext === '.jpg' || ext === '.jpeg') {
    args.push('-quality', String(IMAGE_JPEG_QUALITY), '-sampling-factor', '4:2:0', '-interlace', 'Plane');
  } else if (ext === '.webp') {
    args.push('-quality', String(IMAGE_WEBP_QUALITY));
  } else if (ext === '.gif') {
    args.push('-layers', 'Optimize');
  }
  args.push(temp);
  try {
    await execFileAsync(command, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    let valid = true;
    try {
      valid = await docContentMatches(temp, { signature: IMAGE_SIGNATURES[ext] });
    } catch {
      valid = false;
    }
    if (!valid) throw new Error('ImageMagick output did not match the expected image format');
    const size = await replaceIfSmaller(filePath, temp);
    return size ? { status: 'optimized', size } : { status: 'kept' };
  } catch (err) {
    await fs.promises.unlink(temp).catch(() => {});
    if (err.code === 'ENOENT') {
      if (!imageMagickMissingLogged) {
        imageMagickMissingLogged = true;
        console.warn('Image compression unavailable: ImageMagick (convert) is not installed');
      }
      return { status: 'unavailable' };
    }
    return { status: 'error', error: err.message };
  }
}

async function optimizePdf(filePath, name) {
  const before = await fs.promises.stat(filePath).catch(() => null);
  if (!before || before.size < 50 * 1024) return { status: 'skipped-small' };
  const temp = `${filePath}.opt-${crypto.randomUUID()}`;
  const gs = process.env.GHOSTSCRIPT_BIN || 'gs';
  const args = [
    '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER',
    '-sDEVICE=pdfwrite',
    '-dCompatibilityLevel=1.5',
    '-dPDFSETTINGS=/ebook',
    '-dDetectDuplicateImages=true',
    '-dCompressFonts=true',
    '-dSubsetFonts=true',
    `-dColorImageResolution=${PDF_IMAGE_DPI}`,
    `-dGrayImageResolution=${PDF_IMAGE_DPI}`,
    `-dMonoImageResolution=${PDF_MONO_DPI}`,
    `-sOutputFile=${temp}`,
    filePath,
  ];
  try {
    await execFileAsync(gs, args, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    const head = await readFileHead(temp, 5);
    if (head.toString() !== '%PDF-') throw new Error('Ghostscript did not produce a PDF');
    const size = await replaceIfSmaller(filePath, temp, 0.03);
    return size ? { status: 'optimized', size } : { status: 'kept' };
  } catch (err) {
    await fs.promises.unlink(temp).catch(() => {});
    if (err.code === 'ENOENT') return { status: 'unavailable' };
    return { status: 'error', error: err.message };
  }
}

async function gzipTextFile(filePath) {
  const before = await fs.promises.stat(filePath).catch(() => null);
  if (!before || before.size < MIN_COMPRESSION_BYTES) return { status: 'skipped-small' };
  const temp = `${filePath}.gz-${crypto.randomUUID()}`;
  try {
    const raw = await fs.promises.readFile(filePath);
    const zipped = await new Promise((resolve, reject) => {
      zlib.gzip(raw, { level: 9 }, (err, buffer) => (err ? reject(err) : resolve(buffer)));
    });
    if (zipped.length >= before.size * (1 - MIN_COMPRESSION_SAVINGS)) return { status: 'kept' };
    await fs.promises.writeFile(temp, zipped);
    await fs.promises.rename(temp, filePath);
    return { status: 'optimized', size: zipped.length };
  } catch (err) {
    await fs.promises.unlink(temp).catch(() => {});
    return { status: 'error', error: err.message };
  }
}

async function optimizeUploadedFile(filePath, name, mimeType, optimizeLossy = true) {
  const stat = await fs.promises.stat(filePath);
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_COMPRESSION_EXTENSIONS.has(ext)) {
    if (!optimizeLossy) {
      const result = compressionOutcome('image', 'disabled', stat.size);
      logCompression(name, result);
      return result;
    }
    const outcome = await optimizeImage(filePath, name);
    if (outcome.error) console.warn(`Image compression error for ${name}: ${outcome.error}`);
    const result = compressionOutcome('image', outcome.status, stat.size, outcome.size || stat.size);
    logCompression(name, result);
    return result;
  }
  if (ext === '.pdf') {
    if (!optimizeLossy) {
      const result = compressionOutcome('pdf', 'disabled', stat.size);
      logCompression(name, result);
      return result;
    }
    // Signed and password-protected PDFs are stored exactly as uploaded: a
    // Ghostscript rewrite would drop the signature or the encryption.
    const protectedStatus = protectionStatus(await inspectPdfProtection(filePath));
    if (protectedStatus) {
      const result = compressionOutcome('pdf', protectedStatus, stat.size);
      logCompression(name, result);
      return result;
    }
    const outcome = await optimizePdf(filePath, name);
    if (outcome.error) console.warn(`PDF compression error for ${name}: ${outcome.error}`);
    const result = compressionOutcome('pdf', outcome.status, stat.size, outcome.size || stat.size);
    logCompression(name, result);
    return result;
  }
  if (isCompressibleText(name, mimeType)) {
    const outcome = await gzipTextFile(filePath);
    if (outcome.error) console.warn(`Text compression error for ${name}: ${outcome.error}`);
    const result = compressionOutcome('text', outcome.status, stat.size, outcome.size || stat.size, {
      compression: outcome.status === 'optimized' ? 'gzip' : '',
    });
    logCompression(name, result);
    return result;
  }
  const result = compressionOutcome('file', 'plain', stat.size);
  return result;
}

module.exports = {
  optimizeUploadedFile,
  isCompressibleText,
  COMPRESSIBLE_TEXT_EXTENSIONS,
  IMAGE_COMPRESSION_EXTENSIONS,
  IMAGE_MAX_EDGE,
  IMAGE_JPEG_QUALITY,
  IMAGE_PNG_QUALITY,
  IMAGE_WEBP_QUALITY,
  PDF_IMAGE_DPI,
  PDF_MONO_DPI,
  MIN_COMPRESSION_SAVINGS,
  MIN_COMPRESSION_BYTES,
};
