'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fuzzy = require('./public/fuzzy-search');

test('fuzzy search matches across spaces and hyphens', () => {
  const chats = [{ id: 1, title: 'one word-second word', notes: '' }];
  assert.equal(fuzzy.rank(chats, 'one word second word').length, 1);
  assert.equal(fuzzy.rank(chats, 'one-word-second-word').length, 1);
});

test('fuzzy search tolerates a typo', () => {
  const chats = [
    { id: 1, title: 'Release checklist', notes: '' },
    { id: 2, title: 'Unrelated topic', notes: 'some other wording' },
  ];
  const ids = fuzzy.rank(chats, 'releae').map((entry) => entry.reminder.id);
  assert.deepEqual(ids, [1]);
  const typo = fuzzy.rank([{ id: 1, title: 'Meeting notes', notes: '' }], 'meetign');
  assert.equal(typo.length, 1);
});

test('fuzzy search searches the chat preview body too and ranks title hits first', () => {
  const chats = [
    { id: 1, title: 'Unrelated', notes: 'Please review the release checklist' },
    { id: 2, title: 'Release checklist', notes: '' },
  ];
  const ranked = fuzzy.rank(chats, 'release checklist');
  assert.deepEqual(ranked.map((entry) => entry.reminder.id), [2, 1]);
});

test('compact spelling matches spaced and hyphenated chats', () => {
  const chats = [{ id: 1, title: 'Form 16 notes', notes: '' }];
  for (const query of ['Form16', 'Form-16', 'Form 16']) {
    assert.equal(fuzzy.rank(chats, query).length, 1, query);
  }
});

test('short numeric query words do not match inside preview body text', () => {
  const chats = [
    { id: 1, title: 'Movie: Sing Sing', notes: 'Release checked 16 Nov 2026. More information about the format.' },
    { id: 2, title: 'Pay property tax', notes: 'form 16 attached' },
  ];
  assert.deepEqual(fuzzy.rank(chats, 'Form 16').map((entry) => entry.reminder.id), [2]);
});

test('equal scores keep the existing order', () => {
  const chats = [
    { id: 1, title: 'Muse release', notes: '' },
    { id: 2, title: 'Muse release', notes: '' },
  ];
  const ranked = fuzzy.rank(chats, 'muse', { tieBreak: (a, b) => a.id - b.id });
  assert.deepEqual(ranked.map((entry) => entry.reminder.id), [1, 2]);
});

test('no match returns an empty list', () => {
  assert.deepEqual(fuzzy.rank([{ id: 1, title: 'Alpha', notes: '' }], 'zzzzzz'), []);
});
