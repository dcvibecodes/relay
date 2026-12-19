'use strict';

const net = require('node:net');

/**
 * Admin traffic IP exclusions. Patterns are intentionally simple:
 *   123.123.*.*       exact or wildcard IPv4 octets
 *   123.123.0.0/16    IPv4 CIDR
 *   2030:abcd::1      exact IPv6
 *   2030:abcd::/64    IPv6 CIDR prefix
 * Whitespace/comma separated; blanks and # comments ignored.
 */

function cleanIp(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (raw.startsWith('::ffff:') && net.isIPv4(raw.slice(7))) return raw.slice(7);
  return raw;
}

function ipv4ToNumber(value) {
  const ip = cleanIp(value);
  if (!net.isIPv4(ip)) return null;
  const parts = ip.split('.').map(Number);
  return (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
}

function parseIpv4Pattern(token) {
  const slash = token.indexOf('/');
  if (slash !== -1) {
    const base = token.slice(0, slash);
    const prefixText = token.slice(slash + 1);
    const baseNumber = ipv4ToNumber(base);
    if (baseNumber === null || !/^\d{1,2}$/.test(prefixText)) return null;
    const prefix = Number(prefixText);
    if (prefix < 0 || prefix > 32) return null;
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return { type: 'ipv4-range', start: (baseNumber & mask) >>> 0, end: ((baseNumber & mask) | (~mask >>> 0)) >>> 0, text: token };
  }
  const parts = token.split('.');
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (part === '*') {
      octets.push(null);
      continue;
    }
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return { type: 'ipv4-wildcard', octets, text: token };
}

function ipv6ToBigInt(value) {
  const ip = cleanIp(value);
  if (!net.isIPv6(ip)) return null;
  const [head, tail] = ip.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = 8 - headParts.length - tailParts.length;
  const parts = ip.includes('::')
    ? [...headParts, ...Array(missing).fill('0'), ...tailParts]
    : headParts;
  if (parts.length !== 8) return null;
  let result = 0n;
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    result = (result << 16n) | BigInt(parseInt(part, 16));
  }
  return result;
}

function parseIpv6Pattern(token) {
  const slash = token.indexOf('/');
  if (slash === -1) return null;
  const base = token.slice(0, slash);
  const prefixText = token.slice(slash + 1);
  const baseNumber = ipv6ToBigInt(base);
  if (baseNumber === null || !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = Number(prefixText);
  if (prefix < 0 || prefix > 128) return null;
  const hostBits = 128n - BigInt(prefix);
  const start = hostBits === 0n ? baseNumber : (baseNumber >> hostBits) << hostBits;
  const end = start + (hostBits === 0n ? 0n : (1n << hostBits) - 1n);
  return { type: 'ipv6-range', start, end, text: token };
}

function parseTrafficExclusions(input) {
  const tokens = String(input || '')
    .split(/\r?\n/)
    .flatMap((line) => line.replace(/#.*$/, '').split(/[\s,;]+/))
    .map((part) => part.trim())
    .filter(Boolean);
  const rules = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of tokens) {
    const token = cleanIp(raw);
    if (/^[0-9.*/]+$/.test(token) && (token.includes('.') || token.includes('/'))) {
      const rule = parseIpv4Pattern(token);
      if (!rule) {
        invalid.push(raw);
        continue;
      }
      if (!seen.has(rule.text)) {
        seen.add(rule.text);
        rules.push(rule);
      }
      continue;
    }
    if (token.includes(':') && token.includes('/')) {
      const rule = parseIpv6Pattern(token);
      if (!rule) {
        invalid.push(raw);
        continue;
      }
      if (!seen.has(rule.text)) {
        seen.add(rule.text);
        rules.push(rule);
      }
      continue;
    }
    if (net.isIPv6(token)) {
      if (!seen.has(token)) {
        seen.add(token);
        rules.push({ type: 'ipv6', value: token, text: token });
      }
      continue;
    }
    invalid.push(raw);
  }
  return { rules, invalid };
}

function isExcludedIp(ip, rules) {
  const value = cleanIp(ip);
  if (!value || !Array.isArray(rules) || rules.length === 0) return false;
  if (net.isIPv4(value)) {
    const numeric = ipv4ToNumber(value);
    for (const rule of rules) {
      if (rule.type === 'ipv4-range' && numeric >= rule.start && numeric <= rule.end) return true;
      if (rule.type === 'ipv4-wildcard') {
        const octets = value.split('.').map(Number);
        if (rule.octets.every((octet, index) => octet === null || octet === octets[index])) return true;
      }
    }
    return false;
  }
  if (net.isIPv6(value)) {
    const numeric = ipv6ToBigInt(value);
    return rules.some((rule) =>
      (rule.type === 'ipv6' && rule.value === value) ||
      (rule.type === 'ipv6-range' && numeric !== null && numeric >= rule.start && numeric <= rule.end));
  }
  return false;
}

module.exports = { parseTrafficExclusions, isExcludedIp };
