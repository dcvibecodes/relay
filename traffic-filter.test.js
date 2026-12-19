'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseTrafficExclusions, isExcludedIp } = require('./traffic-filter');

test('traffic exclusion patterns parse wildcards, CIDR ranges and exact IPv6', () => {
  const parsed = parseTrafficExclusions('123.123.*.*, 10.0.0.0/8\n2030:abcd::1\n123.123.*.*');
  assert.deepEqual(parsed.invalid, []);
  assert.equal(parsed.rules.length, 3);
  assert.equal(isExcludedIp('123.123.45.67', parsed.rules), true);
  assert.equal(isExcludedIp('::ffff:123.123.45.67', parsed.rules), true);
  assert.equal(isExcludedIp('123.122.45.67', parsed.rules), false);
  assert.equal(isExcludedIp('10.200.3.4', parsed.rules), true);
  assert.equal(isExcludedIp('11.0.0.1', parsed.rules), false);
  assert.equal(isExcludedIp('2030:abcd::1', parsed.rules), true);
  assert.equal(isExcludedIp('2030:abcd::2', parsed.rules), false);
});

test('traffic exclusion parsing reports bad tokens and ignores comments/blanks', () => {
  const parsed = parseTrafficExclusions('# my laptop\n\n192.168.1.5, 300.1.1.1, 123.123.*');
  assert.deepEqual(parsed.invalid, ['300.1.1.1', '123.123.*']);
  assert.equal(parsed.rules.length, 1);
  assert.equal(isExcludedIp('192.168.1.5', parsed.rules), true);
  assert.equal(isExcludedIp('192.168.1.6', parsed.rules), false);
});
