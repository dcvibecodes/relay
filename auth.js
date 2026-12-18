'use strict';

const crypto = require('node:crypto');

const KEY_PREFIX = 'relay_sk_';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

function nowIso() {
  return new Date().toISOString();
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, n, r, p, saltB64, hashB64] = parts;
  const salt = Buffer.from(saltB64, 'base64url');
  const expected = Buffer.from(hashB64, 'base64url');
  let actual;
  try {
    actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function hashesMatch(aHex, bHex) {
  if (typeof aHex !== 'string' || typeof bHex !== 'string') return false;
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/** A new agent key. The plaintext is returned once and never stored. */
function generateApiKey() {
  const secret = crypto.randomBytes(24).toString('base64url');
  const key = KEY_PREFIX + secret;
  return { key, hash: sha256(key), prefix: KEY_PREFIX + secret.slice(0, 4) };
}

const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** A long, random, single-use recovery code. Shown once, stored as a hash. */
function generateRecoveryCode() {
  let raw = '';
  for (let index = 0; index < 20; index += 1) {
    raw += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
  }
  const grouped = raw.match(/.{1,5}/g).join('-');
  return { code: grouped, hash: sha256(grouped) };
}

function generateToken() {
  return crypto.randomBytes(32).toString('base64url');
}

/**
 * Fixed-window counter per identifier. Used for login attempts and for failed
 * key authentications so neither can be guessed at speed.
 */
class RateLimiter {
  constructor({ windowMs = 15 * 60 * 1000, max = 5 } = {}) {
    this.windowMs = windowMs;
    this.max = max;
    this.buckets = new Map();
    this.lastSweep = Date.now();
  }

  sweep(now) {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [id, entry] of this.buckets) {
      if (entry.reset <= now) this.buckets.delete(id);
    }
  }

  /** Is this identifier currently over its limit? Does not count as an attempt. */
  blocked(id) {
    const now = Date.now();
    this.sweep(now);
    const entry = this.buckets.get(id);
    if (!entry || entry.reset <= now || entry.count < this.max) return { blocked: false };
    return { blocked: true, retry_after: Math.max(1, Math.ceil((entry.reset - now) / 1000)) };
  }

  /** Record one failed attempt. */
  fail(id) {
    const now = Date.now();
    const entry = this.buckets.get(id);
    if (!entry || entry.reset <= now) {
      this.buckets.set(id, { count: 1, reset: now + this.windowMs });
      return;
    }
    entry.count += 1;
  }

  clear(id) {
    this.buckets.delete(id);
  }
}

module.exports = {
  KEY_PREFIX,
  nowIso,
  hashPassword,
  verifyPassword,
  sha256,
  hashesMatch,
  generateApiKey,
  generateRecoveryCode,
  generateToken,
  RateLimiter,
};
