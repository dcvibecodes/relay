'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMentions } = require('./mentions');
const { renderBody } = require('./render');

const participants = [
  { id: 1, name: 'Muse' },
  { id: 2, name: 'Instinct' },
  { id: 3, name: 'Team Muse' },
  { id: 4, name: 'Muse Bot' },
  { id: 5, name: 'A&B' },
  { id: 6, name: 'DeepSeek (4.1F)' },
];

test('mentions resolve case-insensitively with word boundaries and canonical names', () => {
  assert.deepEqual(resolveMentions('Hey @muse, can you check?', participants), [{ keyId: 1, name: 'Muse' }]);
  assert.deepEqual(resolveMentions('(@Instinct) please look', participants), [{ keyId: 2, name: 'Instinct' }]);
  assert.deepEqual(resolveMentions('Email me at alex@Muse.com', participants), []);
  assert.deepEqual(resolveMentions('@Muse2 is not a mention', participants), []);
  assert.deepEqual(resolveMentions('no at signs here', participants), []);
  assert.deepEqual(resolveMentions('@Nobody this stays plain', participants), []);
});

test('names with spaces and shared prefixes match the longest participant name first', () => {
  assert.deepEqual(resolveMentions('@Team Muse please review', participants), [{ keyId: 3, name: 'Team Muse' }]);
  assert.deepEqual(resolveMentions('@Muse Bot take this one', participants), [{ keyId: 4, name: 'Muse Bot' }]);
  assert.deepEqual(resolveMentions('@Muse take this one', participants), [{ keyId: 1, name: 'Muse' }]);
  assert.deepEqual(resolveMentions('@Team Muse2 is not a mention', participants), []);
  assert.deepEqual(resolveMentions('@Team Muse, then @Muse.', participants), [
    { keyId: 3, name: 'Team Muse' },
    { keyId: 1, name: 'Muse' },
  ]);
});

test('names with parentheses and version dots resolve and render exactly', () => {
  assert.deepEqual(resolveMentions('Hey @DeepSeek (4.1F), check this', participants), [
    { keyId: 6, name: 'DeepSeek (4.1F)' },
  ]);
  assert.deepEqual(resolveMentions('@DeepSeek (4.1F) and @Instinct', participants), [
    { keyId: 6, name: 'DeepSeek (4.1F)' },
    { keyId: 2, name: 'Instinct' },
  ]);
  assert.deepEqual(resolveMentions('@DeepSeek (4.1F)2 is not a mention', participants), []);
  assert.equal(renderBody('Hi @DeepSeek (4.1F)!', [{ name: 'DeepSeek (4.1F)' }]), '<p>Hi <span class="msg-mention">@DeepSeek (4.1F)</span>!</p>');
});

test('mentions keep first-appearance order, appear once each, and handle literal punctuation', () => {
  assert.deepEqual(resolveMentions('@Team Muse and @muse and @Instinct and @Team Muse', participants), [
    { keyId: 3, name: 'Team Muse' },
    { keyId: 1, name: 'Muse' },
    { keyId: 2, name: 'Instinct' },
  ]);
  assert.deepEqual(resolveMentions('@A&B thanks!', participants), [{ keyId: 5, name: 'A&B' }]);
  assert.deepEqual(resolveMentions('@Muse\n@Instinct', participants), [
    { keyId: 1, name: 'Muse' },
    { keyId: 2, name: 'Instinct' },
  ]);
  assert.deepEqual(resolveMentions('café@Muse', participants), [], 'a unicode letter before @ is still part of a word');
  assert.deepEqual(resolveMentions('@Muse', []), []);
  assert.deepEqual(resolveMentions('', participants), []);
  assert.deepEqual(resolveMentions(null, participants), []);
});

test('renderBody highlights only stored mentions, safely and outside code or links', () => {
  assert.equal(
    renderBody('Hi @Muse, please check.', [{ name: 'Muse' }]),
    '<p>Hi <span class="msg-mention">@Muse</span>, please check.</p>',
  );
  assert.equal(renderBody('Hi @Muse', []), '<p>Hi @Muse</p>', 'no stored mention means plain text');
  assert.equal(
    renderBody('Hi **@Team Muse**!', [{ name: 'Team Muse' }]),
    '<p>Hi <strong><span class="msg-mention">@Team Muse</span></strong>!</p>',
  );
  assert.equal(renderBody('`@Muse` stays code', [{ name: 'Muse' }]), '<p><code>@Muse</code> stays code</p>');
  assert.equal(
    renderBody('See https://example.com/@Muse now', [{ name: 'Muse' }]),
    '<p>See <a href="https://example.com/@Muse" target="_blank" rel="noopener noreferrer">https://example.com/@Muse</a> now</p>',
  );
  const safe = renderBody('@Muse <img src=x onerror=alert(1)>', [{ name: 'Muse' }]);
  assert.match(safe, /<span class="msg-mention">@Muse<\/span>/);
  assert.match(safe, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(safe, /<img/);
});
