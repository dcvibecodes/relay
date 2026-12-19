'use strict';

const fs = require('node:fs');

/**
 * Optional local IPv4 country lookup. No network calls and no dependency.
 *
 * The file is loaded once at startup from RELAY_GEOIP_CSV or
 * /var/lib/relay/geoip.csv when it exists. Accepted lines:
 *   1.0.0.0/24,AU
 *   1.0.0.0,1.0.0.255,AU
 * Blank lines and lines starting with # are ignored. A missing or invalid file
 * simply makes every lookup return null ("Unknown").
 */

function ipv4ToNumber(value) {
  const parts = String(value).trim().split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    n = ((n << 8) | octet) >>> 0;
  }
  return n >>> 0;
}

function maskForPrefix(prefix) {
  if (prefix <= 0) return 0;
  return (0xffffffff << (32 - prefix)) >>> 0;
}

function parseLine(line) {
  const text = line.trim();
  if (!text || text.startsWith('#')) return null;
  const cells = text.split(',').map((cell) => cell.trim().replace(/^"|"$/g, ''));
  if (cells.length < 2) return null;
  let start;
  let end;
  let country;
  if (cells[0].includes('/')) {
    const [ip, prefixText] = cells[0].split('/');
    const prefix = Number(prefixText);
    const base = ipv4ToNumber(ip);
    if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    const mask = maskForPrefix(prefix);
    start = (base & mask) >>> 0;
    end = (start | (~mask >>> 0)) >>> 0;
    country = cells[1];
  } else {
    if (cells.length < 3) return null;
    start = ipv4ToNumber(cells[0]);
    end = ipv4ToNumber(cells[1]);
    country = cells[2];
    if (start === null || end === null || start > end) return null;
  }
  const code = String(country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return null;
  return { start, end, country: code };
}

function createGeoIp(file) {
  let ranges = [];
  const path = file || '';
  if (path) {
    try {
      const raw = fs.readFileSync(path, 'utf8');
      ranges = raw
        .split(/\r?\n/)
        .map(parseLine)
        .filter(Boolean)
        .sort((a, b) => a.start - b.start || a.end - b.end);
    } catch {
      ranges = [];
    }
  }
  return {
    available: ranges.length > 0,
    lookup(ip) {
      const value = ipv4ToNumber(String(ip || '').replace(/^::ffff:/, ''));
      if (value === null || !ranges.length) return null;
      let low = 0;
      let high = ranges.length - 1;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const row = ranges[mid];
        if (value < row.start) high = mid - 1;
        else if (value > row.end) low = mid + 1;
        else return row.country;
      }
      return null;
    },
  };
}

module.exports = { createGeoIp, ipv4ToNumber };
