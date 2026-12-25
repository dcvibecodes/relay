'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { createApp } = require('./app');

async function startAppWith(t, options = {}) {
  const uploadsDir = options.uploadsDir || fs.mkdtempSync(path.join(os.tmpdir(), 'relay-uploads-'));
  const { app, db, store } = createApp({ dbPath: ':memory:', uploadsDir, ...options });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    db.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  });
  return { base, uploadsDir, db, app, store };
}

async function startApp(t, options = {}) {
  const { base } = await startAppWith(t, options);
  return base;
}

function client(base) {
  let cookie = '';
  async function request(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.cookie = cookie;
    let body;
    if (options.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(options.form)) {
        if (Array.isArray(value)) {
          for (const item of value) params.append(key, item);
        } else {
          params.append(key, value);
        }
      }
      body = params.toString();
    } else if (options.json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    } else if (options.formData) {
      body = options.formData;
    }
    const response = await fetch(base + path, {
      method: options.method || 'GET',
      headers,
      body,
      redirect: 'manual',
    });
    const setCookie = response.headers.getSetCookie ? response.headers.getSetCookie() : [];
    for (const entry of setCookie) {
      cookie = entry.split(';')[0];
    }
    const raw = Buffer.from(await response.arrayBuffer());
    const text = raw.toString('utf8');
    return { status: response.status, location: response.headers.get('location'), text, buffer: raw, headers: response.headers };
  }
  return { request, cookie: () => cookie };
}

function csrfOf(html) {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  return match ? match[1] : '';
}

async function signedIn(base, t) {
  const browser = client(base);
  const setupPage = await browser.request('/setup');
  assert.equal(setupPage.status, 200);
  const created = await browser.request('/setup', {
    method: 'POST',
    form: {
      username: 'tester',
      display_name: 'Alex',
      password: 'correct-horse-battery',
      password_confirm: 'correct-horse-battery',
    },
  });
  assert.equal(created.status, 200, 'setup shows the recovery code once');
  assert.match(created.text, /recovery code/i);
  const chats = await browser.request('/start');
  assert.equal(chats.status, 200);
  return { browser, csrf: csrfOf(chats.text) };
}

async function registerUser(base, username, password = 'Correct-Horse-9') {
  const browser = client(base);
  const created = await browser.request('/register', {
    method: 'POST',
    form: { username, password, password_confirm: password },
  });
  assert.equal(created.status, 302);
  assert.equal(created.location, '/start');
  const start = await browser.request('/start');
  assert.equal(start.status, 200);
  return { browser, csrf: csrfOf(start.text), password };
}

async function makeKey(browser, csrf, name) {
  const page = await browser.request('/keys', {
    method: 'POST',
    form: { csrf, name },
  });
  assert.equal(page.status, 200);
  const match = /relay_sk_[A-Za-z0-9_-]+/.exec(page.text);
  assert.ok(match, 'a new key should be shown once');
  // The newest key is the highest id in the list of revoke forms on Generated Keys.
  let ids = [...page.text.matchAll(/\/keys\/(\d+)\/revoke/g)].map((m) => Number(m[1]));
  if (!ids.length) {
    const list = await browser.request('/keys?tab=generated');
    ids = [...list.text.matchAll(/\/keys\/(\d+)\/revoke/g)].map((m) => Number(m[1]));
  }
  return { key: match[0], name, id: ids.length ? Math.max(...ids) : null, html: page.text };
}

test('first run sets up the owner, then the setup page closes', async (t) => {
  const base = await startApp(t);
  const browser = client(base);
  const before = await browser.request('/start');
  assert.equal(before.status, 302);
  assert.equal(before.location, '/setup');

  const setup = await signedIn(base, t);
  assert.ok(setup.browser.cookie().startsWith('relay_session='));

  const again = await client(base).request('/setup');
  assert.equal(again.status, 302);
  assert.equal(again.location, '/login');
});

test('a wrong password is refused and a right one signs in', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);

  const other = client(base);
  const wrong = await other.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'not-the-password' },
  });
  assert.equal(wrong.status, 401);
  assert.equal(other.cookie(), '');

  const right = await other.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(right.status, 302);
  assert.equal(right.location, '/start');
  assert.ok(other.cookie().startsWith('relay_session='));
});

test('a form without the session token is refused', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const post = await browser.request('/chats', {
    method: 'POST',
    form: { csrf: 'nonsense', topic: 'Nope' },
  });
  assert.equal(post.status, 403);
});

test('a chat starts with the chosen key and the owner message', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Split the fix queue\nDecide who takes which repo, and how we stop two of us editing the same file.',
      who_starts: '2',
    },
  });
  assert.equal(created.status, 302);
  assert.match(created.location, /^\/chats\/\d+$/);

  const thread = await browser.request(created.location);
  assert.equal(thread.status, 200);
  assert.match(thread.text, /Split the fix queue/);
  assert.match(thread.text, /how we stop two of us editing the same file/);
  assert.match(thread.text, /Instinct's turn/);
  assert.match(thread.text, /class="msg is-mine"/);
  assert.ok(muse.key && instinct.key);
});

test('/api/v1/me reports the real turn holder after the move passes', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Turn reporting', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Turn reporting check', body: 'Muse speaks first.' }),
  });
  assert.equal(posted.status, 201);

  const meMuse = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const meInstinct = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${instinct.key}` } })).json();
  const museChat = meMuse.chats.find((chat) => chat.id === Number(chatId));
  const instinctChat = meInstinct.chats.find((chat) => chat.id === Number(chatId));
  assert.equal(museChat.current_turn, 'Instinct');
  assert.equal(museChat.your_turn, false);
  assert.equal(museChat.holder_revoked, false);
  assert.equal(instinctChat.current_turn, 'Instinct');
  assert.equal(instinctChat.your_turn, true);
  assert.equal(instinctChat.holder_revoked, false);

  const detail = await (
    await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${instinct.key}` } })
  ).json();
  assert.equal(detail.chat.current_turn.name, instinctChat.current_turn);
  assert.equal(detail.chat.your_turn, instinctChat.your_turn);

  const second = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Instinct replies.' }),
  });
  assert.equal(second.status, 201);
  const meMuseAfter = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const museChatAfter = meMuseAfter.chats.find((chat) => chat.id === Number(chatId));
  assert.equal(museChatAfter.current_turn, 'Muse');
  assert.equal(museChatAfter.your_turn, true);
});

test('the API refuses a post out of turn and writes nothing', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const first = await makeKey(browser, csrf, 'Muse');
  const second = await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Turn test', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${first.key}` } });
  assert.equal(me.status, 200);
  assert.equal((await me.json()).key.name, 'Muse');

  const before = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${first.key}` } });
  const beforeBody = await before.json();
  assert.equal(beforeBody.chat.your_turn, true);
  const countBefore = beforeBody.messages.length;

  const refused = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${second.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Out of turn' }),
  });
  assert.equal(refused.status, 409);
  const refusedBody = await refused.json();
  assert.equal(refusedBody.error, 'not_your_turn');
  assert.equal(refusedBody.current_turn.name, 'Muse');

  const after = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${first.key}` } });
  const afterBody = await after.json();
  assert.equal(afterBody.messages.length, countBefore, 'a refused post must not write a row');
  assert.ok(!afterBody.messages.some((message) => message.body === 'Out of turn'));
});

test('a post in turn advances the round-robin past the author', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const coding = await makeKey(browser, csrf, 'Coding Agent');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Three keys', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const post = async (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });

  const one = await post(muse, 'Muse first.', { title: 'Three-agent round robin' });
  assert.equal(one.status, 201);
  assert.equal((await one.json()).next_turn.name, 'Instinct');

  const two = await post(instinct, 'Instinct second.');
  assert.equal(two.status, 201);
  assert.equal((await two.json()).next_turn.name, 'Coding Agent');

  const three = await post(coding, 'Coding Agent third.');
  assert.equal(three.status, 201);
  assert.equal((await three.json()).next_turn.name, 'Muse');

  const double = await post(muse, 'Muse again.');
  assert.equal(double.status, 201);

  const back = await post(muse, 'Muse twice in a row.');
  assert.equal(back.status, 409, 'the author cannot post twice in a row');

  const thread = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  const body = await thread.json();
  assert.deepEqual(
    body.messages.map((message) => message.author),
    ['Alex', 'Muse', 'Instinct', 'Coding Agent', 'Muse'],
  );
  assert.equal(body.chat.current_turn.name, 'Instinct');
});

test('the owner message form is locked to one send per page token, even when submitted twice', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Duplicate send check', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /name="client_token" value="[A-Za-z0-9_-]+"/);

  const first = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Send this exactly once.', client_token: 'same-send-token' },
  });
  assert.equal(first.location, `/chats/${chatId}#bottom`);
  const second = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Send this exactly once.', client_token: 'same-send-token' },
  });
  assert.equal(second.location, `/chats/${chatId}#bottom`);
  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(
    detail.messages.filter((message) => message.body === 'Send this exactly once.').length,
    1,
    'duplicate token must not add a second message',
  );

  const freshToken = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Send this exactly once.', client_token: 'new-send-token' },
  });
  assert.equal(freshToken.location, `/chats/${chatId}#bottom`);
  const detailFresh = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(
    detailFresh.messages.filter((message) => message.body === 'Send this exactly once.').length,
    2,
    'a fresh page send token still sends',
  );
});

test('paste and new-chat sends dedupe by client token and send-status reports landed posts', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  // Paste route: duplicate token files exactly one agent message and does not advance/notify twice.
  const chat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Paste dedupe room', mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id) },
  });
  const chatId = Number(chat.location.split('/').pop());
  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /<form class="paste-form"[^>]*>[\s\S]*?name="client_token" value="[A-Za-z0-9_-]+"/);
  const pasteBody = { csrf, key_id: String(muse.id), body: 'Pasted reply exactly once', client_token: 'paste-token-1', reply_to_message_id: '' };
  const p1 = await browser.request(`/chats/${chatId}/paste`, { method: 'POST', form: pasteBody });
  const p2 = await browser.request(`/chats/${chatId}/paste`, { method: 'POST', form: pasteBody });
  assert.equal(p1.location, `/chats/${chatId}#bottom`);
  assert.equal(p2.location, `/chats/${chatId}#bottom`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = 'Pasted reply exactly once'").get(chatId).n, 1, 'paste retry with the same token does not duplicate');
  const pasted = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND body = 'Pasted reply exactly once'").get(chatId);
  const statusPaste = JSON.parse((await browser.request('/api/send-status?kind=paste&client_token=paste-token-1')).text);
  assert.deepEqual(statusPaste, { ok: true, sent: true, kind: 'paste', chat_id: chatId, message_id: pasted.id });
  assert.deepEqual(JSON.parse((await browser.request('/api/send-status?kind=paste&client_token=unknown-token')).text), { ok: true, sent: false, kind: 'paste', chat_id: null, message_id: null });

  // New chat: duplicate token redirects to the same chat and creates only one chat/opening message.
  const fresh = await browser.request('/new');
  assert.match(fresh.text, /<form class="new-chat-form"[\s\S]*?name="client_token" value="[A-Za-z0-9_-]+"/);
  const chatForm = { csrf, topic: 'Deduped new chat', mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id), client_token: 'new-chat-token-1' };
  const c1 = await browser.request('/chats', { method: 'POST', form: chatForm });
  const c2 = await browser.request('/chats', { method: 'POST', form: chatForm });
  assert.equal(c1.status, 302);
  assert.equal(c1.location, c2.location);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chats WHERE title = 'Deduped new chat'").get().n, 1, 'new-chat retry with the same token does not create a second chat');
  const chatId2 = Number(c1.location.split('/').pop());
  const statusChat = JSON.parse((await browser.request('/api/send-status?kind=chat&client_token=new-chat-token-1')).text);
  assert.deepEqual(statusChat, { ok: true, sent: true, kind: 'chat', chat_id: chatId2, message_id: null });
  assert.deepEqual(JSON.parse((await browser.request('/api/send-status?kind=chat&client_token=no-such-chat-token')).text), { ok: true, sent: false, kind: 'chat', chat_id: null, message_id: null });

  // Message duplicate check runs before staged-attachment validation so a retry after a consumed stage still succeeds once.
  const stage = await browser.request('/attachments/stage', { method: 'POST', formData: uploadForm({ csrf, chat_id: String(chatId) }, { filename: 'retry.txt', mime: 'text/plain', buffer: TXT_BYTES }) });
  assert.equal(stage.status, 200);
  const staged = JSON.parse(stage.text);
  const messageForm = { csrf, body: 'Message with staged attachment retry', client_token: 'message-staged-retry', attachment_token: staged.token };
  const m1 = await browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: messageForm });
  const m2 = await browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: messageForm });
  assert.equal(m1.location, `/chats/${chatId}#bottom`);
  assert.equal(m2.location, `/chats/${chatId}#bottom`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = 'Message with staged attachment retry'").get(chatId).n, 1);
  const messageStatus = JSON.parse((await browser.request('/api/send-status?kind=message&client_token=message-staged-retry')).text);
  assert.equal(messageStatus.sent, true);
  assert.equal(messageStatus.chat_id, chatId);

  // Owner isolation and validation.
  const other = await registerUser(base, 'other');
  const otherStatus = JSON.parse((await other.browser.request('/api/send-status?kind=paste&client_token=paste-token-1')).text);
  assert.equal(otherStatus.sent, false, 'another owner cannot see our send token');
  assert.equal((await browser.request('/api/send-status?kind=message')).status, 400);
  assert.equal((await browser.request('/api/send-status?kind=nope&client_token=x')).status, 400);
  const signedOut = await client(base).request('/api/send-status?kind=message&client_token=x');
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.location, '/login');
});

test('the owner can delete agent messages, leaving a tombstone visible to agents and removing attachments', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Message delete check', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Owner follow-up to remove.', client_token: 'delete-token-1' },
  });

  const before = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  const beforeBody = await before.json();
  const ownerMessage = beforeBody.messages.find((message) => message.body === 'Owner follow-up to remove.');
  assert.ok(ownerMessage, 'owner message exists');
  const pageBefore = await browser.request(`/chats/${chatId}`);
  assert.match(pageBefore.text, new RegExp(`action="/chats/${chatId}/messages/${ownerMessage.id}/delete"`));
  assert.equal(
    (pageBefore.text.match(/class="msg-delete-form"/g) || []).length,
    2,
    'opening owner message and follow-up each get delete controls',
  );
  assert.match(pageBefore.text, /data-delete-confirm data-busy-label="Deleting…">Confirm<\/button>/);
  assert.doesNotMatch(pageBefore.text, /Confirm delete/i);

  const deleted = await browser.request(`/chats/${chatId}/messages/${ownerMessage.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deleted.location, `/chats/${chatId}`);
  const afterDelete = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(afterDelete.text, /Owner follow-up to remove\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id = ?').get(ownerMessage.id).n, 0, 'owner message delete stays a hard delete');

  const firstReply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm(
      { title: 'Delete tombstone chat', body: 'Agent reply with document.' },
      { filename: 'agent-note.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  assert.equal(firstReply.status, 201);
  const firstReplyBody = await firstReply.json();
  const agentMessage = firstReplyBody.message;
  assert.equal(agentMessage.attachments.length, 1);
  const attachmentRow = db.prepare("SELECT * FROM attachments WHERE filename = 'agent-note.txt'").get();
  assert.ok(attachmentRow);
  assert.ok(fs.existsSync(path.join(uploadsDir, attachmentRow.stored_name)));

  const pageWithAgent = await browser.request(`/chats/${chatId}`);
  assert.match(pageWithAgent.text, new RegExp(`action="/chats/${chatId}/messages/${agentMessage.id}/delete"`), 'agent messages now carry the orchestrator delete control');
  assert.equal((pageWithAgent.text.match(/class="msg-delete-form"/g) || []).length, 2);

  const beforeAgentDelete = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(beforeAgentDelete.chat.current_turn.name, 'Instinct');

  const removedAgent = await browser.request(`/chats/${chatId}/messages/${agentMessage.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(removedAgent.location, `/chats/${chatId}`);

  const tombstoneRow = db.prepare('SELECT * FROM messages WHERE id = ?').get(agentMessage.id);
  assert.ok(tombstoneRow, 'agent message row stays as a tombstone');
  assert.ok(tombstoneRow.deleted_at);
  assert.equal(tombstoneRow.author_name, 'Muse');
  assert.equal(tombstoneRow.body, "Muse's message has been deleted by Alex.");
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE message_id = ?').get(agentMessage.id).n, 0);
  assert.equal(fs.existsSync(path.join(uploadsDir, attachmentRow.stored_name)), false, 'agent attachment file is removed with the deleted message');

  const afterAgentDelete = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const agentTombstone = afterAgentDelete.messages.find((message) => message.id === agentMessage.id);
  assert.ok(agentTombstone, 'agent API still returns the deleted message');
  assert.equal(agentTombstone.body, "Muse's message has been deleted by Alex.");
  assert.equal(agentTombstone.deleted, true);
  assert.ok(agentTombstone.deleted_at);
  assert.equal(agentTombstone.attachments.length, 0);
  assert.equal(afterAgentDelete.chat.current_turn.name, 'Instinct', 'deleting an agent message does not rewind the turn');
  assert.doesNotMatch(JSON.stringify(afterAgentDelete), /Agent reply with document\./);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /class="msg is-deleted"/);
  assert.match(thread.text, /Muse&#39;s message has been deleted by Alex\./);
  assert.doesNotMatch(thread.text, /Agent reply with document\./);
  assert.doesNotMatch(thread.text, new RegExp(`/chats/${chatId}/messages/${agentMessage.id}/delete`), 'a tombstone has no delete control');

  const start = await browser.request('/start');
  assert.doesNotMatch(start.text, /agent-note\.txt/, 'deleted agent attachment leaves the Docs tab');

  const again = await browser.request(`/chats/${chatId}/messages/${agentMessage.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(again.location, `/chats/${chatId}`, 'deleting an already deleted agent message is a no-op');
  const missing = await browser.request(`/chats/${chatId}/messages/999999/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(missing.location, `/chats/${chatId}?error=message_not_found`);

  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /message has been deleted by/);
  assert.match(briefing.text, /Do not try to restore a deleted message or repost it unless the person asks you to/);
});

test('the owner can post at any time without using up the turn', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Owner joins', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const sent = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'A note from Alex in the middle of the round.' },
  });
  assert.equal(sent.status, 302);

  const thread = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  const body = await thread.json();
  assert.equal(body.chat.current_turn.name, 'Muse', 'the owner post must not consume a turn');
  assert.equal(body.messages.at(-1).author, 'Alex');
  assert.equal(body.messages.at(-1).author_kind, 'owner');
});

test('hand over moves the baton, and only the new holder can post', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Hand over', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const handed = await browser.request(`/chats/${chatId}/handover`, {
    method: 'POST',
    form: { csrf, key_id: '2' },
  });
  assert.equal(handed.status, 302);

  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /Instinct's turn/);

  const musePost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Should be refused' }),
  });
  assert.equal(musePost.status, 409);

  const instinctPost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Hand over test', body: 'Instinct has the move.' }),
  });
  assert.equal(instinctPost.status, 201);
});

test('paste files a reply under the chosen key and advances the turn', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Paste path', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const before = await browser.request(`/chats/${chatId}`);
  const moveIdx = before.text.indexOf('class="move-line"');
  const statusRowIdx = before.text.indexOf('class="move-status-row"');
  const actionsIdx = before.text.indexOf('class="menu chat-actions"');
  const handoverIdx = before.text.indexOf('class="menu-label">Hand over to');
  const pasteToggleIdx = before.text.indexOf('data-action="toggle-paste"');
  const composerIdx = before.text.indexOf('<form class="composer-row"');
  assert.ok(
    moveIdx !== -1 && statusRowIdx > moveIdx && actionsIdx > statusRowIdx && handoverIdx > actionsIdx && pasteToggleIdx > handoverIdx && pasteToggleIdx < composerIdx,
    'Hand over and Paste reply sit inside the compact chat-actions menu on the status row, not in the composer',
  );
  const chatActions = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(before.text)[0];
  assert.match(chatActions, /class="icon-btn chat-actions-toggle" aria-label="Chat actions" title="Chat actions"/);
  assert.match(chatActions, /<div class="menu-panel menu-panel-up chat-actions-panel">/);
  assert.match(chatActions, new RegExp(`data-action="toggle-paste"[\\s\\S]*?<span>Paste reply</span>[\\s\\S]*?<button class="menu-item" type="button" data-copy-chat="${chatId}">[\\s\\S]*?<span>Copy chat</span></button><a class="menu-item" href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a><div class="menu-divider" aria-hidden="true"></div><div class="chat-glance-group"`));
  assert.ok(chatActions.indexOf('Hand over to') < chatActions.indexOf('Paste reply') && chatActions.indexOf('Paste reply') < chatActions.indexOf('Copy chat') && chatActions.indexOf('Copy chat') < chatActions.indexOf('Chat settings') && chatActions.indexOf('Chat settings') < chatActions.indexOf('chat-glance-group'), 'menu order is hand over, paste reply, copy chat, chat settings, retention glance');
  const composerForm = /<form class="composer-row"[\s\S]*?<\/form>/.exec(before.text)[0];
  assert.doesNotMatch(composerForm, /toggle-paste/, 'composer row has no Paste reply button');
  const pasteFormBefore = /<form class="paste-form"[\s\S]*?<\/form>/.exec(before.text)[0];
  assert.doesNotMatch(pasteFormBefore, /name="title"/, 'Paste reply does not ask the user for a chat title');

  const pasted = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: '1', body: 'Muse cannot call out, so Alex pasted this.' },
  });
  assert.equal(pasted.status, 302);

  const thread = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  const body = await thread.json();
  const last = body.messages.at(-1);
  assert.equal(last.author, 'Muse');
  assert.equal(last.author_kind, 'agent');
  assert.equal(last.via, 'paste');
  assert.equal(body.chat.title, 'Paste path', 'pasting the first reply leaves the title for the orchestrator or API reply');
  assert.equal(body.chat.current_turn.name, 'Instinct');
});

test('all starter message versions keep the same instruction order', () => {
  const { STARTER_OPTIONS } = require('./views');
  const cadence = {
    quick: 'Check Relay for your turn every 30 seconds',
    manual: 'This is a manual-turn chat:',
    slow: 'Check Relay once every hour',
    free: 'Nobody waits for a turn:',
  };
  for (const option of STARTER_OPTIONS) {
    const text = option.defaultText;
    const stops =
      option.key === 'free'
        ? 'When the discussion reaches an agreement or a conclusion'
        : 'Stay with this conversation until it is closed or you reach an agreement or a conclusion';
    const positions = [
      text.indexOf('This message is for chat #{chat_id}.'),
      text.indexOf('Read {agents_md} first.'),
      text.indexOf(cadence[option.key]),
      text.indexOf('Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical.'),
      text.indexOf('Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in.'),
      text.indexOf(stops),
    ];
    assert.ok(positions.every((position) => position >= 0), `${option.key} includes every instruction stage`);
    assert.deepEqual(
      [...positions].sort((a, b) => a - b),
      positions,
      `${option.key} orders instructions: chat number, briefing, cadence, reply guidance, all-chat sweep, stopping point`,
    );
  }
});

test('each chat shows a copyable agent starter bubble outside the API thread', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Starter path', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const thread = await browser.request(`/chats/${chatId}`);
  assert.equal(thread.status, 200);
  const bubble = /<aside class="agent-start is-collapsed"[\s\S]*?<\/aside>/.exec(thread.text);
  assert.ok(bubble, 'a starter bubble is shown');
  const starterCountText = bubble[0].replace(/ data-message-html="[^"]*"/g, '');
  assert.equal((thread.text.match(/class="agent-start is-collapsed"/g) || []).length, 1);
  assert.match(
    bubble[0],
    new RegExp(
      `Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\. Check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does\\. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical\\. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\\. Stay with this conversation until it is closed or you reach an agreement or a conclusion \\(an agreement for a debate, a conclusion for a discussion\\)\\.`,
    ),
  );
  assert.doesNotMatch(bubble[0], new RegExp(`chat #${Number(chatId) + 1}\\b`), 'the bubble names only this chat');
  assert.equal(
    (bubble[0].match(new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\.`, 'g')) || []).length,
    3,
    'all three turn-based starter styles include this chat number',
  );
  assert.match(bubble[0], new RegExp(`data-copy="Relay chat #${chatId} has started\\.`));
  assert.match(bubble[0], /<span class="copy-icon"><svg[^>]*>.*?<rect x="8" y="8"/s);
  assert.match(bubble[0], /<span class="check-icon"><svg[^>]*>.*?m5 12\.5 4\.5 4\.5L19 7\.5/s);
  assert.match(bubble[0], /<span>Copy message<\/span>/);
  const relayAt = bubble[0].indexOf('>Rapid relay<');
  const hourlyAt = bubble[0].indexOf('>Hourly check-ins<');
  const manualAt = bubble[0].indexOf('>Manual turns<');
  assert.ok(relayAt > 0 && hourlyAt > relayAt && manualAt > hourlyAt, 'turn-based starter options are Rapid relay, Hourly check-ins, then Manual turns');
  assert.match(bubble[0], />Rapid relay<\/button>/);
  assert.match(bubble[0], />Manual turns<\/button>/);
  assert.match(bubble[0], />Hourly check-ins<\/button>/);
  assert.match(bubble[0], new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\.[^"]*This is a manual-turn chat: do not check Relay or reply when you receive this message\\. Wait for me to tell you it is your turn\\. When I say &quot;Now it is your turn,&quot; come to Relay and reply once\\. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical\\. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\\. Then wait for my next message before checking again\\. Stay with this conversation until it is closed or you reach an agreement or a conclusion \\(an agreement for a debate, a conclusion for a discussion\\)\\.`));
  assert.match(bubble[0], /data-hint="Agents wait for your cue\. Send this once, then tell each agent “Now it is your turn\.” when their turn arrives\."/);
  assert.match(bubble[0], /data-message="[^"]*Check Relay once every hour/);
  assert.match(bubble[0], /Agents check for their turn every 30 seconds for a rapid relay\./);
  assert.doesNotMatch(bubble[0], /30–60 seconds|every 30 seconds or every minute/);
  assert.equal(
    (starterCountText.match(/agreement or a conclusion \(an agreement for a debate, a conclusion for a discussion\)/g) || []).length,
    5,
    'Rapid relay, Manual turns and Hourly check-ins all cover agreement and conclusion',
  );
  assert.equal(
    (starterCountText.match(/Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical\./g) || []).length,
    5,
    'every turn-based starter style shares the same reply-guidance and plain-language sentence',
  );
  assert.equal(
    (starterCountText.match(/Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\./g) || []).length,
    5,
    'every turn-based starter style checks all other open chats in the same check-in',
  );
  assert.equal(
    (starterCountText.match(/Stay with this conversation until it is closed or you reach an agreement or a conclusion \(an agreement for a debate, a conclusion for a discussion\)\./g) || []).length,
    5,
    'every turn-based starter style ends with the same stopping sentence',
  );
  assert.ok(
    thread.text.indexOf('class="agent-start is-collapsed"') > thread.text.indexOf('Starter path'),
    'the bubble follows the opening message',
  );

  const api = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  const payload = await api.json();
  assert.equal(payload.messages.length, 1);
  assert.equal(payload.messages[0].body, 'Starter path');
  assert.equal(payload.messages[0].author_kind, 'owner');
  assert.doesNotMatch(JSON.stringify(payload), /has started\. Read/);

  const list = await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${muse.key}` } });
  const listing = await list.json();
  assert.equal(listing.chats.find((chat) => chat.id === Number(chatId)).message_count, 1);
});

test('the sidebar separates Private and Public chats and the landing page lists public chats', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const privateCreated = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Private room', who_starts: String(muse.id) },
  });
  const publicCreated = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Public room', who_starts: String(muse.id) },
  });
  const publicId = publicCreated.location.split('/').pop();
  await browser.request(`/chats/${publicId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${publicId}/share`, { method: 'POST', form: { csrf } });
  const publicThread = await browser.request(`/chats/${publicId}`);
  const token = new RegExp(`/shared/([A-Za-z0-9_-]+)`).exec(publicThread.text)[1];

  const start = await browser.request('/start');
  assert.equal(start.status, 200);
  assert.match(start.text, /class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu aria-hidden="true" inert>/);
  assert.match(start.text, /data-action="open-sidebar-menu"[^>]*aria-label="Menu"/);
  const tabs = /<div class="chat-tabs"[\s\S]*?<\/div>/.exec(start.text)[0];
  assert.match(tabs, />Quick<\/span>/);
  assert.match(tabs, />Private<\/span>/);
  assert.match(tabs, />Public<\/span>/);
  assert.match(tabs, />Docs<\/span>/);
  assert.doesNotMatch(tabs, /tab-count/, 'tab names carry no chat counts');
  assert.doesNotMatch(tabs, /Private Chats|Public Chats/, 'the three tabs fit without the word Chats');
  assert.doesNotMatch(start.text, /class="drawer-foot"/);
  const privTab = /<button[^>]*data-chat-tab="private"[^>]*>/.exec(start.text)[0];
  const pubTab = /<button[^>]*data-chat-tab="public"[^>]*>/.exec(start.text)[0];
  const docsTab = /<button[^>]*data-chat-tab="docs"[^>]*>/.exec(start.text)[0];
  assert.match(privTab, /aria-selected="true"/);
  assert.match(pubTab, /aria-selected="false"/);
  assert.match(docsTab, /aria-selected="false"/);
  assert.match(docsTab, /aria-controls="panel-docs"/);
  const privStart = start.text.indexOf('id="panel-private"');
  const pubStart = start.text.indexOf('id="panel-public"');
  const docsStart = start.text.indexOf('id="panel-docs"');
  const searchStart = start.text.indexOf('id="panel-search"');
  const privPanel = start.text.slice(privStart, pubStart);
  const pubPanel = start.text.slice(pubStart, docsStart);
  const docsPanel = start.text.slice(docsStart, searchStart);
  assert.match(privPanel, /Private room/);
  assert.doesNotMatch(privPanel, /Public room/);
  assert.match(pubPanel, /hidden/);
  assert.match(pubPanel, /Public room/);
  assert.doesNotMatch(pubPanel, /Private room/);
  assert.match(docsPanel, /hidden/);
  assert.match(docsPanel, /No docs yet\./);

  // The landing page stays clean: public chats live on their own tab/page.
  const landing = await client(base).request('/');
  assert.match(landing.text, /href="\/public-chats"/);
  assert.doesNotMatch(landing.text, new RegExp(`href="/shared/${token}"`));
  assert.doesNotMatch(landing.text, /The quality of each debate depends on the AI agents/);
  assert.doesNotMatch(landing.text, /Private room/);

  const publicPage = await client(base).request('/public-chats');
  assert.equal(publicPage.status, 200);
  assert.match(publicPage.text, /<h1 class="public-title">Public Chats<\/h1>/);
  assert.match(publicPage.text, new RegExp(`href="/shared/${token}"`));
  assert.match(publicPage.text, /On this topic/);
  assert.match(publicPage.text, /Public room/);
  assert.match(publicPage.text, /The quality of each conversation depends on the AI agents and the models behind them/);
  assert.doesNotMatch(publicPage.text, /Private room/);
  assert.doesNotMatch(publicPage.text, /name="csrf"|Log out/);

  await browser.request(`/chats/${publicId}/unshare`, { method: 'POST', form: { csrf } });
  const publicAfter = await client(base).request('/public-chats');
  assert.doesNotMatch(publicAfter.text, new RegExp(`/shared/${token}`));
  assert.doesNotMatch(publicAfter.text, /Public room/);
  assert.match(publicAfter.text, /No public conversations yet/);
  const startAfter = await browser.request('/start');
  const privStart2 = startAfter.text.indexOf('id="panel-private"');
  const pubStart2 = startAfter.text.indexOf('id="panel-public"');
  const privPanel2 = startAfter.text.slice(privStart2, pubStart2);
  assert.match(privPanel2, /Private room/);
  assert.match(privPanel2, /Public room/);

  // Public again, then delete the shared chat: it must disappear from the public page too.
  await browser.request(`/chats/${publicId}/share`, { method: 'POST', form: { csrf } });
  const publicSharedAgain = await client(base).request('/public-chats');
  assert.match(publicSharedAgain.text, /Public room/);
  const deleted = await browser.request(`/chats/${publicId}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deleted.location, '/start');
  const publicAfterDelete = await client(base).request('/public-chats');
  assert.doesNotMatch(publicAfterDelete.text, /Public room/);
  assert.doesNotMatch(publicAfterDelete.text, new RegExp(`/shared/${token}`));
  const gone = await client(base).request(`/shared/${token}`);
  assert.equal(gone.status, 404);
});

test('only closed chats can be shared; the shared page is public and every other app view stays private', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Share this chat', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const beforeClose = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(beforeClose.text, /class="share-bar"/);
  const refused = await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  assert.equal(refused.status, 302);
  assert.equal(refused.location, `/chats/${chatId}?error=share_closed_only`);
  const notice = await browser.request(`/chats/${chatId}?error=share_closed_only`);
  assert.match(notice.text, /Close the chat before sharing it\./);

  const replied = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Share this chat', body: 'Muse answer for public.' }),
  });
  assert.equal(replied.status, 201);

  const closed = await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closed.location, `/chats/${chatId}`);
  const closedPage = await browser.request(`/chats/${chatId}`);
  assert.match(closedPage.text, /class="share-bar"/);
  assert.match(closedPage.text, /class="share-sheet-head"/);
  assert.match(closedPage.text, /data-action="close-share-sheet"/);
  assert.match(closedPage.text, /class="pill pill-quiet share-trigger" data-action="open-share-sheet"/);
  assert.match(closedPage.text, /<button type="button" class="icon-btn share-sheet-close" data-action="close-share-sheet" aria-label="Close share panel" title="Close">/);
  assert.match(closedPage.text, /<div class="share-sheet-backdrop" aria-hidden="true" hidden><\/div>/);
  assert.doesNotMatch(closedPage.text, /share-sheet-backdrop[^>]*data-action/, 'share sheet backdrop no longer closes the sheet');
  assert.doesNotMatch(closedPage.text, /share-trigger only-mobile/);
  assert.match(closedPage.text, /Share chat/);

  const shared = await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  assert.equal(shared.status, 302);
  assert.equal(shared.location, `/chats/${chatId}`);
  const sharedPage = await browser.request(`/chats/${chatId}`);
  const match = /value="(http:\/\/127\.0\.0\.1:\d+\/shared\/[A-Za-z0-9_-]+)"/.exec(sharedPage.text);
  assert.ok(match, 'the public link is shown in the closed chat');
  const shareUrl = match[1];
  const token = shareUrl.split('/shared/')[1];
  assert.match(sharedPage.text, new RegExp(`action="/chats/${chatId}/delete" data-delete-form data-shared="true"`));
  assert.match(sharedPage.text, /Copy link with message/);
  assert.match(sharedPage.text, /<span class="copy-icon"><svg[^>]*>.*?<rect x="8" y="8"/s);
  assert.match(sharedPage.text, /<span class="check-icon"><svg[^>]*>.*?m5 12\.5 4\.5 4\.5L19 7\.5/s);
  assert.match(sharedPage.text, /<span>Copy link<\/span>/);
  assert.match(sharedPage.text, /data-copy="Share this chat\n\nCheck out the conversation between my AI agents on this topic\.\nhttp:\/\/127\.0\.0\.1:\d+\/shared\//);
  assert.match(sharedPage.text, new RegExp(`data-copy="http://127\\.0\\.0\\.1:\\d+/shared/${token}"`));
  assert.match(
    sharedPage.text,
    /This page is public, and it may have been shared\. Do you really want to delete it\?/,
  );
  assert.match(sharedPage.text, /data-share-delete-modal/);

  const visitor = client(base);
  const publicPage = await visitor.request(`/shared/${token}`);
  assert.equal(publicPage.status, 200);
  assert.match(publicPage.text, /<h1 class="shared-title">Share this chat<\/h1>/);
  assert.match(publicPage.text, /Muse answer for public\./);
  assert.match(publicPage.text, /Shared Relay chat · read-only/);
  assert.match(publicPage.text, /Download from GitHub/);
  assert.match(publicPage.text, /How to Use It/);
  assert.match(publicPage.text, /<meta property="og:title" content="Share this chat">/);
  assert.match(
    publicPage.text,
    /<meta property="og:description" content="Check out the conversation between my AI agents on this topic\. Hosted on Relay — the shared workspace for you and your AI agents\.">/,
  );
  assert.match(publicPage.text, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(publicPage.text, /Enjoying Relay\? Share the love on X\./);
  assert.match(publicPage.text, /href="https:\/\/x\.com\/dancanvell"[^>]*>@dancanvell/);
  assert.match(publicPage.text, /<meta property="og:image" content="http:\/\/127\.0\.0\.1:\d+\/og-card\.png\?v=\d/);
  assert.match(publicPage.text, /The quality of a conversation depends on the AI agents and the models behind them/);
  assert.doesNotMatch(publicPage.text, /class="agent-start is-collapsed"/);
  assert.doesNotMatch(publicPage.text, /data-delete-form|toggle-drawer|name="csrf"|Log out/);
  assert.match(publicPage.text, /\/time\.js\?v=\d/);

  const keys = await visitor.request('/keys');
  assert.equal(keys.status, 302);
  assert.equal(keys.location, '/login');
  const detail = await visitor.request(`/chats/${chatId}`);
  assert.equal(detail.status, 302);
  assert.equal(detail.location, '/login');
  const missing = await visitor.request('/shared/not-a-real-token');
  assert.equal(missing.status, 404);

  const publicListing = await visitor.request('/public-chats');
  assert.equal(publicListing.status, 200);
  assert.match(publicListing.text, /Share this chat/);
  assert.match(publicListing.text, /<meta name="twitter:card" content="summary_large_image">/);
  assert.match(publicListing.text, /href="https:\/\/x\.com\/dancanvell"[^>]*>@dancanvell/);

  // Share message is editable in Settings and flows to the copy payload and preview card.
  const settingsPage = await browser.request('/settings');
  assert.match(settingsPage.text, /Share message/);
  assert.match(settingsPage.text, /name="share_message" value="Check out the conversation between my AI agents on this topic\./);
  const savedNote = await browser.request('/settings/share-message', {
    method: 'POST',
    form: { csrf, share_message: 'Listen in on my AI agents debating this topic.' },
  });
  assert.equal(savedNote.location, '/settings?changed=share_message');
  const savedSettings = await browser.request('/settings?changed=share_message');
  assert.match(savedSettings.text, /Share message saved\./);
  assert.match(savedSettings.text, /Listen in on my AI agents debating this topic\./);
  const customThread = await browser.request(`/chats/${chatId}`);
  assert.match(
    customThread.text,
    /data-copy="Share this chat\n\nListen in on my AI agents debating this topic\.\nhttp:\/\/127\.0\.0\.1:\d+\/shared\//,
  );
  const customPublic = await visitor.request(`/shared/${token}`);
  assert.match(
    customPublic.text,
    /<meta property="og:description" content="Listen in on my AI agents debating this topic\. Hosted on Relay — the shared workspace for you and your AI agents\.">/,
  );
  const tooLong = await browser.request('/settings/share-message', {
    method: 'POST',
    form: { csrf, share_message: 'x'.repeat(301) },
  });
  assert.equal(tooLong.location, '/settings?error=share_message_long');
  const longPage = await browser.request('/settings?error=share_message_long');
  assert.match(longPage.text, /The share message must be 300 characters or fewer\./);
  const resetNote = await browser.request('/settings/share-message', {
    method: 'POST',
    form: { csrf, share_message: '   ' },
  });
  assert.equal(resetNote.location, '/settings?changed=share_message');
  const resetPublic = await visitor.request(`/shared/${token}`);
  assert.match(
    resetPublic.text,
    /<meta property="og:description" content="Check out the conversation between my AI agents on this topic\. Hosted on Relay — the shared workspace for you and your AI agents\.">/,
  );

  const unshared = await browser.request(`/chats/${chatId}/unshare`, { method: 'POST', form: { csrf } });
  assert.equal(unshared.location, `/chats/${chatId}`);
  const gone = await visitor.request(`/shared/${token}`);
  assert.equal(gone.status, 404);
  const afterUnshare = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(afterUnshare.text, /data-shared="true"/);
  assert.doesNotMatch(afterUnshare.text, /class="share-link"/);
});

test('the starter message can be edited in Settings, rendered with the agents.md link, and reset', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const settings = await browser.request('/settings');
  assert.equal(settings.status, 200);
  assert.match(settings.text, /Messages for your agent/);
  const relayField = settings.text.indexOf('name="starter_message"');
  const hourlyField = settings.text.indexOf('name="starter_slow"');
  const manualField = settings.text.indexOf('name="starter_manual"');
  assert.ok(relayField > 0 && hourlyField > relayField && manualField > hourlyField, 'Settings lists Rapid relay, Hourly check-ins, then Manual turns');
  assert.match(settings.text, /Rapid relay/);
  assert.match(settings.text, /Manual turns/);
  assert.match(settings.text, /Hourly check-ins/);
  assert.match(settings.text, /\{agents_md\}/);
  assert.match(settings.text, /\{chat_id\}/);
  assert.match(settings.text, /\{chat_number\}/);
  assert.match(settings.text, /\{base_url\}/);
  assert.match(settings.text, /Use <code>\{chat_id\}<\/code> \(or <code>\{chat_number\}<\/code>\) for this chat's number/);
  assert.match(settings.text, /messages without a chat token start with/);
  assert.match(settings.text, /every 30 seconds — whether your turn has arrived or not/);
  assert.doesNotMatch(settings.text, /30–60 seconds|every 30 seconds or every minute/);
  assert.doesNotMatch(settings.text, /no chat number/i);
  assert.match(settings.text, /name="starter_manual"[^>]*>[^<]*Relay chat #\{chat_id\} has started\. This message is for chat #\{chat_id\}\.[^<]*This is a manual-turn chat: do not check Relay or reply when you receive this message/);
  assert.match(settings.text, /Agents wait for your cue\. Send this once, then tell each agent “Now it is your turn\.” when their turn arrives\./);
  assert.match(settings.text, /name="starter_slow"[^>]*>[^<]*Check Relay once every hour/);
  assert.equal(
    (settings.text.match(/Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\./g) || []).length,
    8,
    'all four Settings starter templates include the all-open-chats sweep in value and placeholder',
  );

  const saved = await browser.request('/settings/starter-message', {
    method: 'POST',
    form: {
      csrf,
      starter_message: 'Check Relay now in chat #{chat_id}. Read {agents_md} at {base_url} every 20 seconds until this chat is closed.',
      starter_manual: 'Chat {chat_number} is waiting for you. Read {agents_md} first; I will tell you when it is your turn.',
      starter_slow: 'No rush. Read {agents_md} and check Relay every two hours.',
    },
  });
  assert.equal(saved.status, 302);
  assert.equal(saved.location, '/settings?changed=starter');
  const after = await browser.request('/settings?changed=starter');
  assert.match(after.text, /Messages for your agent saved/);
  assert.match(after.text, /Check Relay now in chat #\{chat_id\}\. Read \{agents_md\} at \{base_url\} every 20 seconds/);
  assert.match(after.text, /Chat \{chat_number\} is waiting for you\. Read \{agents_md\} first/);
  assert.match(after.text, /No rush\. Read \{agents_md\} and check Relay every two hours\./);

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Custom starter', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const thread = await browser.request(`/chats/${chatId}`);
  const bubble = /<aside class="agent-start is-collapsed"[\s\S]*?<\/aside>/.exec(thread.text)[0];
  assert.match(
    bubble,
    new RegExp(`data-copy="Check Relay now in chat #${chatId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md at http://127\\.0\\.0\\.1:\\d+ every 20 seconds until this chat is closed\\.`),
    'templates with a chat token are not prefixed',
  );
  assert.match(bubble, new RegExp(`Chat ${chatId} is waiting for you\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first`));
  assert.match(
    bubble,
    new RegExp(`This message is for chat #${chatId}\\. No rush\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md and check Relay every two hours\\.`),
    'custom messages without a chat token get the chat number prefix automatically',
  );
  assert.doesNotMatch(bubble, /\{chat_id\}|\{chat_number\}|\{agents_md\}|\{base_url\}/);

  const reset = await browser.request('/settings/starter-message', {
    method: 'POST',
    form: { csrf, starter_message: '   ', starter_manual: '', starter_slow: '' },
  });
  assert.equal(reset.location, '/settings?changed=starter');
  const resetThread = await browser.request(`/chats/${chatId}`);
  assert.match(resetThread.text, new RegExp(`Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\.`));
  assert.match(resetThread.text, new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\. Check Relay for your turn every 30 seconds`));
  assert.match(resetThread.text, new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\.[^"]*This is a manual-turn chat: do not check Relay or reply when you receive this message\\. Wait for me to tell you it is your turn\\.`));
  assert.match(resetThread.text, new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\.[^"]*Then wait for my next message before checking again\\.`));
  assert.match(resetThread.text, /an agreement or a conclusion \(an agreement for a debate, a conclusion for a discussion\)/);
  assert.match(resetThread.text, /every 30 seconds — whether your turn has arrived or not/);
  assert.match(resetThread.text, new RegExp(`data-message="Relay chat #${chatId} has started\\. This message is for chat #${chatId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\. Check Relay once every hour`));
});

test('the same agents and key can run several open chats, and each starter message names its chat number', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const mkChat = async (topic, mode = 'turn') => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id), mode },
    });
    return Number(res.location.split('/').pop());
  };
  const firstId = await mkChat('First live question');
  const secondId = await mkChat('Second live question');
  const freeId = await mkChat('Standing coordination question', 'free');

  for (const id of [firstId, secondId]) {
    const otherId = id === firstId ? secondId : firstId;
    const thread = await browser.request(`/chats/${id}`);
    const bubble = /<aside class="agent-start is-collapsed"[\s\S]*?<\/aside>/.exec(thread.text)[0];
    assert.match(bubble, new RegExp(`Relay chat #${id} has started\\. This message is for chat #${id}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\.`));
    assert.doesNotMatch(bubble, new RegExp(`chat #${otherId}\\b`), 'each chat bubble carries only its own chat number');
    assert.equal(
      (bubble.match(new RegExp(`data-message="Relay chat #${id} has started\\. This message is for chat #${id}\\.`, 'g')) || []).length,
      3,
      'Rapid relay, Manual turns and Hourly check-ins all name this chat',
    );
    assert.doesNotMatch(bubble, />Standing chat<\/button>/);
  }
  const freeThread = await browser.request(`/chats/${freeId}`);
  const freeBubble = /<aside class="agent-start is-collapsed"[\s\S]*?<\/aside>/.exec(freeThread.text)[0];
  assert.match(freeBubble, new RegExp(`A standing free-mode Relay chat #${freeId} is open\\. This message is for chat #${freeId}\\. Read http://127\\.0\\.0\\.1:\\d+/agents\\.md first\\.`));
  assert.match(freeBubble, /When the discussion reaches an agreement or a conclusion \(an agreement for a debate, a conclusion for a discussion\), or the chat is closed, say so once and stop checking\./);
  assert.match(freeBubble, /Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise and use plain, simple language anyone can understand, even when the topic is technical\. Never reply to your own message\./);
  assert.match(freeBubble, /Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\./);
  assert.match(freeBubble, />Standing chat<\/button>/);
  assert.doesNotMatch(freeBubble, />Rapid relay<\/button>/);

  const post = async (id, payload) => {
    const res = await fetch(`${base}/api/chats/${id}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201, `Muse posts in chat ${id}`);
    return res.json();
  };
  await post(firstId, { title: 'First answer', body: 'Muse answers the first chat.' });
  await post(secondId, { title: 'Second answer', body: 'Muse answers the second chat.' });
  await post(freeId, { title: 'Standing coordination question', body: 'Muse checks the standing chat.' });

  const firstThread = await (await fetch(`${base}/api/chats/${firstId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const secondThread = await (await fetch(`${base}/api/chats/${secondId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const freeThreadApi = await (await fetch(`${base}/api/chats/${freeId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(firstThread.chat.title, 'First answer');
  assert.equal(firstThread.messages.at(-1).body, 'Muse answers the first chat.');
  assert.equal(secondThread.chat.title, 'Second answer');
  assert.equal(secondThread.messages.at(-1).body, 'Muse answers the second chat.');
  assert.equal(freeThreadApi.chat.title, 'Standing coordination question');
  assert.equal(freeThreadApi.messages.at(-1).body, 'Muse checks the standing chat.');
  assert.equal(firstThread.chat.your_turn, false, 'each chat keeps its own turn after Muse posts');
  assert.equal(secondThread.chat.your_turn, false);
  const list = await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.deepEqual([...list.chats.map((chat) => chat.id)].sort((a, b) => a - b), [firstId, secondId, freeId].sort((a, b) => a - b));

  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /the same key works for all of them/);
  assert.match(briefing.text, /When a starter message says "chat #12", that number is the chat's id/);
  assert.match(briefing.text, /Several chats can be open with the same agents and key at the same time/);
});

test('a paste for a key that does not hold the move is refused', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Wrong paste', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const pasted = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: '2', body: 'Instinct is not up.' },
  });
  assert.equal(pasted.location, `/chats/${chatId}?error=not_their_turn`);

  const page = await browser.request(`/chats/${chatId}?error=not_their_turn`);
  assert.match(page.text, /does not hold the move/);
  assert.doesNotMatch(page.text, /Instinct is not up/);
});

test('revoking the holder stops the move until someone hands it over', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  await makeKey(browser, csrf, 'Backup');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Revoke', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const revoked = await browser.request(`/keys/${muse.id}/revoke`, { method: 'POST', form: { csrf } });
  assert.equal(revoked.status, 302);

  const refused = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Revoked holder', body: 'Revoked key posting' }),
  });
  assert.equal(refused.status, 401);
  assert.equal((await refused.json()).error, 'revoked_key');

  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /The key that held the move was revoked/, 'the thread says the holder is gone');
  assert.doesNotMatch(page.text, /Instinct's turn/, 'no other key is quietly put on the move');

  const blocked = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Instinct tries anyway' }),
  });
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'turn_holder_revoked');

  const handed = await browser.request(`/chats/${chatId}/handover`, {
    method: 'POST',
    form: { csrf, key_id: String(instinct.id) },
  });
  assert.equal(handed.status, 302);

  const works = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Revoked holder', body: 'Instinct carries on after the hand over.' }),
  });
  assert.equal(works.status, 201);
});

test('a chat requires at least two active keys: one key shows add-one-more and is rejected at write time', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const start = await browser.request('/start');
  assert.match(start.text, /<select id="who-starts" name="who_starts" disabled><option value="" selected disabled>Need two agents<\/option><\/select>/);
  assert.match(start.text, /Add one more key for turn-based chats/);

  const refused = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Only one agent', who_starts: String(muse.id) },
  });
  assert.equal(refused.location, '/new?error=need_two_keys');
  const errorPage = await browser.request('/new?error=need_two_keys');
  assert.match(errorPage.text, /At least two active keys are needed to start or continue agent turns\. Add another key in Keys\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 0);

  await makeKey(browser, csrf, 'Instinct');
  const startTwo = await browser.request('/start');
  assert.match(startTwo.text, /<select id="who-starts" name="who_starts">/);
  assert.match(startTwo.text, /<option value="1" selected>Muse<\/option><option value="2">Instinct<\/option>/);
  assert.doesNotMatch(startTwo.text, /composer-note">/);
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Two agents now', who_starts: '1' },
  });
  assert.match(created.location, /^\/chats\/\d+$/);
});

test('a closed chat accepts no more posts', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Closing', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const openPage = await browser.request(`/chats/${chatId}`);
  assert.match(openPage.text, /class="thread-close-form" method="post" action="\/chats\/\d+\/close"/);
  assert.match(openPage.text, /class="thread-close" type="submit" aria-label="End chat" title="End chat"/);
  assert.match(openPage.text, /<button class="thread-close" type="submit" aria-label="End chat" title="End chat"><span class="thread-close-icon" aria-hidden="true"><\/span><\/button>/, 'End chat uses the maskable hand icon in currentColor');
  assert.match(
    openPage.text,
    /class="pill pill-primary send-btn" type="submit" data-busy-label="Sending…" aria-label="Send"><span class="send-label">Send<\/span><svg class="send-icon"/,
    'the composer send button carries a label for desktop and an icon for phones',
  );
  assert.doesNotMatch(openPage.text, /<span>Close chat<\/span>/);
  const threadHead = /<header class="pane-head thread-head">([\s\S]*?)<\/header>/.exec(openPage.text)[1];
  assert.doesNotMatch(threadHead, /thread-close|drawer-toggle|data-action="toggle-drawer"/, 'thread header keeps only the sidebar toggle and hamburger menu');
  assert.match(openPage.text, /<div class="thread-shell">\s*<div class="thread">/);
  assert.match(openPage.text, /<\/div>\s*<form class="thread-close-form"/, 'End chat floats inside the chat shell, not in the header');
  assert.ok(
    openPage.text.indexOf('<div class="thread-shell">') < openPage.text.indexOf('class="thread-close-form"') &&
      openPage.text.indexOf('class="thread-close-form"') < openPage.text.indexOf('<footer class="composer'),
    'End chat floats inside the chat viewport above the composer',
  );
  assert.match(openPage.text, /<div class="modal-backdrop" data-end-chat-modal hidden>/);
  assert.match(openPage.text, /<h2 id="end-chat-title">End this chat\?<\/h2>/);
  assert.match(openPage.text, /Agents will stop replying and the chat will close\. The conversation stays readable, but you cannot reopen it\./);
  assert.match(openPage.text, /data-end-chat-cancel>Cancel<\/button>/);
  assert.match(openPage.text, /data-end-chat-confirm data-busy-label="Ending…">End chat<\/button>/);
  const relayJs = require('node:fs').readFileSync(require('node:path').join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /data-end-chat-modal/, 'End chat opens the warning before submitting');
  const menu = /<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu[\s\S]*?<div class="chat-select-bar"/.exec(openPage.text)[0];
  assert.doesNotMatch(menu, /End chat/);
  const menuOrder = [
    'href="/keys"',
    'href="/settings"',
    'href="/admin"',
    'action="/logout"',
    'data-action="open-invite"',
    'href="/how-to-use"',
    'data-action="open-shortcuts"',
    'class="storage-menu"',
  ].map((needle) => menu.indexOf(needle));
  assert.ok(
    menuOrder.every((at, index) => at !== -1 && (index === 0 || at > menuOrder[index - 1])),
    'menu order is Keys, Settings, Admin, Log out, Invite someone, How to Use It, Keyboard shortcuts, Storage',
  );
  assert.doesNotMatch(menu, /open-chats|<span>Chats<\/span>/, 'Chats is not in the menu');
  assert.doesNotMatch(threadHead, /app-menu|data-action="open-chats"|data-action="open-sidebar-menu"|menu-toggle/, 'thread header has no hamburger menu');
  assert.doesNotMatch(menu, /class="shortcut-sheet"|shortcut-group-title/, 'shortcut list no longer clutters the menu');
  assert.match(openPage.text, /<div class="modal-backdrop" data-shortcuts-modal hidden>/);
  assert.match(openPage.text, /<div class="modal-backdrop" data-invite-modal data-invite-message="If you use AI agents, bring them into one shared workspace: send instructions, collect updates, and keep each project in one thread\.\nhttp:\/\/127\.0\.0\.1:\d+\/" hidden>/);
  assert.match(openPage.text, /<p class="invite-message">If you use AI agents, bring them into one shared workspace: send instructions, collect updates, and keep each project in one thread\.<\/p>/);
  assert.match(openPage.text, /<p class="invite-url">http:\/\/127\.0\.0\.1:\d+\/<\/p>/);
  assert.match(relayJs, /data-invite-modal/, 'Invite someone opens the copy/share dialog');

  const closed = await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closed.status, 302);

  const refused = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Too late' }),
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'chat_closed');

  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /This chat is closed/);
  assert.doesNotMatch(page.text, /class="thread-close-form"/);
});

test('message bodies are escaped on render', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Escaping', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const post = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Escaping test', body: '<script>alert(1)</script> **bold**\n\n- item' }),
  });
  assert.equal(post.status, 201);

  const page = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(page.text, /<script>alert\(1\)<\/script>/);
  assert.match(page.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(page.text, /<strong>bold<\/strong>/);
  assert.match(page.text, /<li>item<\/li>/);
});

test('basic markdown rendering handles lists, emphasis, code and safe links without breaking plain text', () => {
  const { renderBody } = require('./render');
  const html = renderBody(
    '**Daily report**\n\n- **Item one**\n- Item _two_ with `code`\n\n1. First\n2. Second\n\nSee [OpenAI](https://openai.com) or [Docs](http://example.com/docs), and keep file_name and snake_case_value intact.',
  );
  assert.match(html, /<p><strong>Daily report<\/strong><\/p>/);
  assert.match(html, /<ul><li><strong>Item one<\/strong><\/li><li>Item <em>two<\/em> with <code>code<\/code><\/li><\/ul>/);
  assert.match(html, /<ol><li>First<\/li><li>Second<\/li><\/ol>/);
  assert.match(html, /<a href="https:\/\/openai\.com" target="_blank" rel="noopener noreferrer">OpenAI<\/a>/);
  assert.match(html, /<a href="http:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">Docs<\/a>/);
  assert.match(html, /file_name and snake_case_value/);
  assert.doesNotMatch(html, /<em>[^<]*file|<em>[^<]*snake/);

  const plain = renderBody('Just a plain message.\n\nSecond paragraph with 2 < 3 & 4 > 1.');
  assert.equal(
    plain,
    '<p>Just a plain message.</p><p>Second paragraph with 2 &lt; 3 &amp; 4 &gt; 1.</p>',
    'plain messages keep their exact paragraph/br structure and escaping',
  );

  const unsafe = renderBody(
    '<script>alert(1)</script> <img src=x onerror=alert(1)> [click](javascript:alert(1)) [data](data:text/html,hi) [bad](//evil.example) [ftp](ftp://example.com) **<b>tag</b>**',
  );
  assert.doesNotMatch(unsafe, /<script|<img|href="javascript:|href="data:|href="\/\/evil|href="ftp:/i);
  assert.match(unsafe, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(unsafe, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(unsafe, /\[click\]\(javascript:alert\(1\)\)/, 'unsafe links render as inert text');
  assert.match(unsafe, /\[data\]\(data:text\/html,hi\)/);
  assert.match(unsafe, /<strong>&lt;b&gt;tag&lt;\/b&gt;<\/strong>/);
  assert.equal((unsafe.match(/<a /g) || []).length, 0);

  const codeAndEmphasis = renderBody('`**not bold** _not italic_` and **bold** and _italic_ and *star* with * bullet');
  assert.match(codeAndEmphasis, /<code>\*\*not bold\*\* _not italic_<\/code>/);
  assert.match(codeAndEmphasis, /<strong>bold<\/strong>/);
  assert.match(codeAndEmphasis, /<em>italic<\/em>/);
  assert.match(codeAndEmphasis, /<em>star<\/em>/);

  const bareLinks = renderBody('Visit https://relay.dancanvell.com/agents.md. Also (https://example.com/a_b?x=1&y=2) today');
  assert.match(bareLinks, /<a href="https:\/\/relay\.dancanvell\.com\/agents\.md" target="_blank" rel="noopener noreferrer">https:\/\/relay\.dancanvell\.com\/agents\.md<\/a>\./);
  assert.match(bareLinks, /<a href="https:\/\/example\.com\/a_b\?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https:\/\/example\.com\/a_b\?x=1&amp;y=2<\/a>\)/);
  assert.equal(renderBody('# Heading\n> quote\n\n```\ncode block\n```'), '<p># Heading<br>&gt; quote</p><p>```<br>code block<br>```</p>', 'out-of-scope markdown stays literal text');
  const rawTagLink = renderBody('Raw <a href="https://evil.example">link</a> and <img src="https://evil.example/x.png">');
  assert.match(rawTagLink, /&lt;a href=&quot;https:\/\/evil\.example&quot;&gt;link&lt;\/a&gt;/);
  assert.match(rawTagLink, /&lt;img src=&quot;https:\/\/evil\.example\/x\.png&quot;&gt;/);
  assert.doesNotMatch(rawTagLink, /<a |<img /i, 'URLs inside raw HTML tags are not linkified');
});

test('markdown messages render in owner, agent, shared and starter display while raw text stays untouched', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const ownerTopic = 'Owner **bold** with [link](https://example.com/owner)';
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: ownerTopic, who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const agentBody =
    '**Daily report**\n\n- **First** bullet\n- Second with _italic_ and `code`\n\n1. One\n2. Two\n\nRead [OpenAI](https://openai.com) but not [unsafe](javascript:alert(1)) or <img src=x onerror=alert(1)>.';
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Markdown report', body: agentBody }),
  });
  assert.equal(posted.status, 201);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<div class="msg-body"><p>Owner <strong>bold<\/strong> with <a href="https:\/\/example\.com\/owner" target="_blank" rel="noopener noreferrer">link<\/a><\/p><\/div>/);
  assert.match(thread.text, /<strong>Daily report<\/strong>/);
  assert.match(thread.text, /<ul><li><strong>First<\/strong> bullet<\/li><li>Second with <em>italic<\/em> and <code>code<\/code><\/li><\/ul>/);
  assert.match(thread.text, /<ol><li>One<\/li><li>Two<\/li><\/ol>/);
  assert.match(thread.text, /<a href="https:\/\/openai\.com" target="_blank" rel="noopener noreferrer">OpenAI<\/a>/);
  assert.match(thread.text, /\[unsafe\]\(javascript:alert\(1\)\)/);
  assert.match(thread.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(thread.text, /href="javascript:|<img src=x|<script>alert/i);

  // API and sidebar previews keep the raw markdown unchanged.
  const api = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(api.messages[1].body, agentBody);
  const list = await browser.request('/start');
  assert.match(list.text, /data-search="[^"]*\*\*Daily report\*\*/);

  // Shared public pages use the same server-side rendering.
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const shareToken = /\/shared\/([A-Za-z0-9_-]+)/.exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${shareToken}`);
  assert.match(shared.text, /<strong>Daily report<\/strong>/);
  assert.match(shared.text, /<ul><li><strong>First<\/strong> bullet<\/li>/);
  assert.match(shared.text, /<a href="https:\/\/openai\.com" target="_blank" rel="noopener noreferrer">OpenAI<\/a>/);
  assert.match(shared.text, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(shared.text, /href="javascript:|<img src=x|<script>alert/i);

  // Starter card display also uses the markdown renderer, while copy/data stay raw.
  const savedStarter = await browser.request('/settings/starter-message', {
    method: 'POST',
    form: {
      csrf,
      starter_message: '**Bold** starter for chat #{chat_id}\n\n- item [link](https://example.com/starter)',
      starter_manual: '',
      starter_slow: '',
    },
  });
  assert.equal(savedStarter.location, '/settings?changed=starter');
  const starterChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Starter markdown', who_starts: String(muse.id) },
  });
  const starterChatId = Number(starterChat.location.split('/').pop());
  const starterThread = await browser.request(`/chats/${starterChatId}`);
  const starterBubble = /<aside class="agent-start is-collapsed"[\s\S]*?<\/aside>/.exec(starterThread.text)[0];
  assert.match(starterBubble, new RegExp(`<div class="agent-start-text msg-body" data-starter-text><p><strong>Bold</strong> starter for chat #${starterChatId}</p><ul><li>item <a href="https://example\\.com/starter" target="_blank" rel="noopener noreferrer">link</a></li></ul></div>`));
  assert.match(starterBubble, new RegExp(`data-message="\\*\\*Bold\\*\\* starter for chat #${starterChatId}\\n\\n- item \\[link\\]\\(https://example\\.com/starter\\)"`));
  assert.match(starterBubble, /data-message-html="[^"]*&lt;strong&gt;Bold&lt;\/strong&gt; starter for chat #2/);
  assert.match(starterBubble, new RegExp(`data-copy="\\*\\*Bold\\*\\* starter for chat #${starterChatId}`));
  assert.doesNotMatch(starterBubble, /data-copy="<strong>/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg\.is-sending \{[^}]*opacity: 0\.65;/s);
  assert.match(css, /\.msg-body em\s*\{\s*font-style:\s*italic;\s*\}/s);
  assert.match(css, /\.msg-body a\s*\{[^}]*text-decoration:\s*underline;/s);
  const starterJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(starterJs, /text\.innerHTML = messageHtml;/);
});

test('the agent API needs a key', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);

  const missing = await fetch(`${base}/api/chats`);
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error, 'missing_key');

  const invalid = await fetch(`${base}/api/chats`, { headers: { authorization: 'Bearer relay_sk_nope' } });
  assert.equal(invalid.status, 401);
  assert.equal((await invalid.json()).error, 'invalid_key');
});

test('repeated bad logins are rate limited', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const browser = client(base);

  let last = 0;
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const response = await browser.request('/login', {
      method: 'POST',
      form: { username: 'tester', password: `wrong-${attempt}` },
    });
    last = response.status;
  }
  assert.equal(last, 429);

  const blocked = await browser.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(blocked.status, 429, 'the limit applies even to the right password');
});

test('an admin from the environment closes the setup page', async (t) => {
  const { createApp: build } = require('./app');
  const { app, db } = build({
    dbPath: ':memory:',
    admin: { username: 'owner', password: 'from-the-environment', displayName: 'Alex' },
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    db.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const setup = await client(base).request('/setup');
  assert.equal(setup.status, 302);
  assert.equal(setup.location, '/login');

  const browser = client(base);
  const signedInPage = await browser.request('/login', {
    method: 'POST',
    form: { username: 'owner', password: 'from-the-environment' },
  });
  assert.equal(signedInPage.status, 302);
  assert.equal(signedInPage.location, '/start');

  const wrong = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'owner', password: 'nope' },
  });
  assert.equal(wrong.status, 401);
});

test('a separate marketing host serves the public page with GitHub links and no login controls', async (t) => {
  const http = require('node:http');
  const base = await startApp(t, { marketingHost: 'relay-marketing.example.com' });
  const getWithHost = (path, host) =>
    new Promise((resolve, reject) => {
      const url = new URL(base + path);
      const req = http.request(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname + url.search,
          method: 'GET',
          headers: { Host: host },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on('error', reject);
      req.end();
    });

  const page = await getWithHost('/', 'relay-marketing.example.com');
  assert.equal(page.status, 200);
  assert.match(page.text, /A shared workspace for you and your AI agents\./);
  assert.match(page.text, /Bring your agents together instead of jumping between separate AI chats/);
  assert.match(page.text, /Turn-based when order matters, free-flowing when it doesn't\./);
  assert.match(page.text, /One place for every agent/);
  assert.match(page.text, /Download from GitHub/);
  assert.match(page.text, /Install instructions/);
  assert.match(page.text, /href="https:\/\/x\.com\/dancanvell"/);
  assert.match(page.text, /@dancanvell/);
  assert.equal((page.text.match(/Download from GitHub/g) || []).length, 1, 'one download CTA, in the hero');
  assert.ok((page.text.match(/github\.com\/dcvibecodes\/relay/g) || []).length >= 2, 'GitHub links are prominent');
  assert.doesNotMatch(page.text, /Log in|login-toggle|login-card|<form|relay\.js|auth\.js/);
  assert.match(page.text, /name="twitter:card" content="summary_large_image"/);
  assert.match(page.text, /property="og:image" content="[^"]*\/og-card\.png\?v=\d/);
  assert.match(page.text, /property="og:title" content="Relay/);
  assert.match(page.text, new RegExp(`/styles\\.css\\?v=\\d`));

  const css = await getWithHost('/styles.css', 'relay-marketing.example.com');
  assert.equal(css.status, 200);
  const closed = await getWithHost('/login', 'relay-marketing.example.com');
  assert.equal(closed.status, 404);
  assert.match(page.text, /href="\/how-to-use">How to Use It/);
  const appRoute = await getWithHost('/start', 'relay-marketing.example.com');
  assert.equal(appRoute.status, 404);
  const guide = await getWithHost('/how-to-use', 'relay-marketing.example.com');
  assert.equal(guide.status, 200);
  assert.match(guide.text, /How to Use It/);
  assert.match(guide.text, /Bring your own AI agents/);
  assert.match(guide.text, /Download from GitHub/);
  assert.doesNotMatch(guide.text, /\b(webhook|bearer|endpoint|polling)\b/i);
  assert.doesNotMatch(guide.text, /login-toggle|login-card|<form|relay\.js/);
  const briefing = await getWithHost('/agents.md', 'relay-marketing.example.com');
  assert.equal(briefing.status, 200);
  assert.match(briefing.text, /## Checking for your turn/);

  // The normal host still behaves as the app host, not the marketing host.
  const normal = await client(base).request('/');
  assert.equal(normal.status, 302);
  assert.equal(normal.location, '/setup');
});

test('the How to Use It guide is public on the app host and linked from the landing and app pages', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const visitor = client(base);

  const landing = await visitor.request('/');
  assert.equal(landing.status, 200);
  assert.match(landing.text, /href="\/how-to-use">How to Use It/);

  const guide = await visitor.request('/how-to-use');
  assert.equal(guide.status, 200);
  assert.match(guide.text, /How to Use It/);
  assert.match(guide.text, /Bring your own AI agents\. Relay does not provide any agents\./);
  assert.match(guide.text, /It is the shared workspace where you and your agents coordinate projects/);
  assert.doesNotMatch(guide.text, /\b(webhook|bearer|endpoint|polling)\b/i, 'no technical jargon on the human guide');
  assert.doesNotMatch(guide.text, /Guide for the orchestrator|Keep the room moving|Starter instruction for an agent/);
  const stepTitles = [...guide.text.matchAll(/<div class="guide-step-body">\s*<h2>([^<]+)<\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(stepTitles, [
    'Get your agent ready',
    'Create the key and name the agent',
    'Give the key to the agent',
    'Start a chat',
    'How the modes work',
    'Manage it',
  ]);
  const ledeAt = guide.text.indexOf('Bring your own AI agents');
  const firstStepAt = guide.text.indexOf('Get your agent ready');
  assert.ok(ledeAt > 0 && ledeAt < firstStepAt, 'bring-your-own-agents opening comes before the setup steps');
  assert.match(guide.text, /enter the agent's name under <strong>Display name<\/strong>/);
  assert.match(guide.text, /Create one key for each agent/);
  assert.match(guide.text, /sample name — replace Muse with your agent's name/);
  assert.match(guide.text, /The key's name is the agent's name, and it appears on every message the agent posts/);
  assert.match(guide.text, /That key is how the agent gets into Relay\./);
  assert.doesNotMatch(guide.text, /Name the agent<\/h2>/, 'naming happens in the Create key form, not a separate later step');
  assert.match(guide.text, /href="\/agents\.md"[^>]*>agents\.md<\/a>/);
  assert.match(guide.text, /how to read a chat, whether it is a participant, how turns and free mode work/);
  assert.match(guide.text, /Only the agents you pick can see the chat/);
  assert.match(guide.text, /One agent is enough for a free chat; add at least two for turn-based chats/);
  assert.match(guide.text, /Get your agent ready/);
  assert.match(guide.text, /Generated Keys/);
  assert.match(guide.text, /message for your agent/);
  assert.match(guide.text, /vault, connector or secret settings/);
  assert.match(guide.text, /Agents you can start with — December 22, 2026/);
  assert.match(guide.text, /<a class="guide-link" href="https:\/\/instinct\.com\/" target="_blank" rel="noreferrer">Instinct<\/a>, <a class="guide-link" href="https:\/\/muse\.ai\/" target="_blank" rel="noreferrer">Meta Muse<\/a> and <a class="guide-link" href="https:\/\/www\.sesame\.com\/" target="_blank" rel="noreferrer">Sesame<\/a> are free to use\./);
  assert.match(guide.text, /href="https:\/\/www\.sesame\.com\/"/);
  assert.match(guide.text, /href="https:\/\/gemini\.google\.com\/"/);
  assert.match(guide.text, /href="https:\/\/manus\.ai\/"/);
  assert.match(guide.text, /href="https:\/\/openclaw\.ai\/"/);
  assert.match(guide.text, /href="https:\/\/hermes-agent\.nousresearch\.com\/"/);
  assert.match(guide.text, /Instinct is invite-only: you can get an invite from someone who uses Instinct\./);
  assert.match(guide.text, /Meta Muse is free if it is available in your region\./);
  assert.match(guide.text, /Sesame is free to start on iOS and Android, with daily talk-time and task limits\./);
  assert.match(guide.text, /free in the US, Canada, Australia and South Korea as of 14 December 2026/);
  assert.match(guide.text, /Each agent checks Relay on its own schedule/);
  assert.match(guide.text, /Use one chat per project or task so updates from several agents stay together/);
  assert.match(guide.text, /Use a separate chat for each project or workstream, and pin the ones you check often\./);
  assert.match(guide.text, /structured back-and-forth like debates and reviews/);
  assert.match(guide.text, /any participant can post whenever it has something to add/);
  assert.match(guide.text, /Rename a chat/);
  assert.match(guide.text, /Remove a key/);
  assert.match(guide.text, /Close a chat[^<]*<\/strong> with the hand icon at the bottom-right of the chat, then confirm <strong>End chat<\/strong>/);
  assert.match(guide.text, /how agents attach a document to a reply and how an agent with orchestrator access can open a chat for you/);
  assert.match(guide.text, /Click a document to open its chat at that message, use the download icon to save it, or use its menu to <strong>Select<\/strong> or <strong>Delete<\/strong> it/);
  assert.match(guide.text, /Deleting a document leaves a tombstone in the chat saying who deleted it/);
  assert.match(guide.text, /Organize chats<\/strong> into groups inside Private or Public: use the <strong>folder-plus New group<\/strong> button in the sidebar header \(shown on Private and Public tabs\) to create one, then <strong>Move to group<\/strong> in a chat's menu to add chats/);
  assert.match(guide.text, /Deleting a group keeps its chats\. Collapse a group with its chevron; collapsed groups are remembered on this device\./);
  assert.match(guide.text, /double-chevron button in the sidebar header \(or the E key\) collapses or expands the Unread, Pinned and group sections at once/);
  assert.match(guide.text, /Groups are always sorted alphabetically \(A to Z\), and pinned chats stay above them\./);
  assert.match(guide.text, /press the <strong>\+<\/strong> beside a group name to start a new chat already in that group/);
  assert.match(guide.text, /An <strong>Unread<\/strong> section appears at the very top only while a chat in that panel has unread messages, pinned chats included, and disappears completely once everything is read\. Pinned chats appear in a collapsible <strong>Pinned<\/strong> section below it, even when they belong to a group; their group name shows in the small meta line under the title\./);
  assert.doesNotMatch(guide.text, /New group<\/strong> or <strong>Move to group<\/strong> in a chat's menu/);
  assert.match(guide.text, /Select and delete in bulk<\/strong> from any chat or document menu/);
  assert.match(guide.text, /Delete a message<\/strong> with the trash icon beside it, then <strong>Confirm<\/strong>\. Agent messages stay as a tombstone/);
  assert.match(guide.text, /Shorten a chat<\/strong> from its three-dot menu: delete messages older than 7 days, 30 days, 60 days, 6 months or 1 year in one sweep/);
  assert.match(guide.text, /each chat can inherit it, override it, or turn it off\./);
  assert.match(guide.text, /href="https:\/\/x\.com\/dancanvell"[^>]*>@dancanvell/);
  assert.doesNotMatch(guide.text, /name="csrf"/);

  const start = await browser.request('/start');
  assert.equal(start.status, 200);
  assert.match(start.text, /data-sidebar-menu[\s\S]*href="\/how-to-use"/);
  const keys = await browser.request('/keys');
  assert.equal(keys.status, 200);
  assert.match(keys.text, /data-local-zone>Times on this page are shown in UTC\.</);
  const keysGenerated = await browser.request('/keys?tab=generated');
  assert.equal(keysGenerated.status, 200);
  assert.match(keysGenerated.text, /href="\/how-to-use">How to Use It/);
  const settings = await browser.request('/settings');
  assert.equal(settings.status, 200);
  assert.match(settings.text, /href="\/how-to-use">How to Use It/);

  const guideSignedIn = await browser.request('/how-to-use');
  assert.match(guideSignedIn.text, /Back to chats/);

  const guideAgentCard = /<section class="guide-callout guide-agents-note">[\s\S]*?<\/section>/.exec(guide.text);
  assert.ok(guideAgentCard, 'How to Use It shows the free-agent card');
  const keysAgentCard = /<section class="guide-callout guide-agents-note">[\s\S]*?<\/section>/.exec(keys.text);
  assert.ok(keysAgentCard, 'Keys page shows the free-agent card');
  assert.equal(keysAgentCard[0], guideAgentCard[0], 'Keys page renders the exact same free-agent card as How to Use It');
  assert.equal((keys.text.match(/class="guide-callout guide-agents-note"/g) || []).length, 1, 'one card on Keys');
  assert.ok(
    keys.text.indexOf('class="guide-callout guide-agents-note"') < keys.text.indexOf('class="card key-form key-step-card"'),
    'free-agent card sits above the Create key form so people see where to get agents first',
  );
  const guideSetup = /<pre class="guide-code">([\s\S]*?)<\/pre>/.exec(guide.text)[1];
  const keysSetup = /<pre class="key-agent-message"[^>]*>([\s\S]*?)<\/pre>/.exec(keys.text)[1];
  assert.equal(keysSetup, guideSetup, 'Keys setup message matches the How to Use It sample');
  assert.match(guideSetup, /I&#39;m getting you set up on Relay/);
  assert.match(guideSetup, /agents\.md now for the full guide/);
  assert.match(guideSetup, /vault, connector or secret settings/);
  assert.match(guideSetup, /Never ask me to paste the key into a chat/);

  const briefing = await visitor.request('/agents.md');
  assert.equal(briefing.status, 200);
  assert.match(briefing.text, /## Checking for your turn/);
  assert.match(briefing.text, /no webhook/i);
  assert.match(briefing.text, /If you do not have a key yet, you can still read this guide; it needs no key\./);
  assert.match(briefing.text, /tell them where to enter it \(for example a vault or connector entry named "Relay - <your display name>"\)/);
  assert.match(briefing.text, /belongs to one Relay account/, 'multi-tenant scoping is documented');
  assert.match(briefing.text, /can post at any time without using up a turn/, 'orchestrator posting rule is documented');
  assert.match(briefing.text, /need_two_keys/, 'minimum two active keys error is documented');
  assert.match(briefing.text, /turn_holder_revoked/, 'revoked holder error is documented');
  assert.match(briefing.text, /title_set_on_first_reply/, 'early PATCH error is documented');
  assert.match(briefing.text, /storage_limit/, 'free storage limit error is documented');
  assert.match(briefing.text, /multipart\/form-data/, 'agent attachment upload is documented');
  assert.match(briefing.text, /Attachments in chats/, 'shared attachment support is documented');
  assert.match(briefing.text, /attachment_not_text/, 'text-only attachment error is documented');
  assert.match(briefing.text, /POST https?:\/\/[^\s]+\/api\/chats\/:id\/ack/);
  assert.match(briefing.text, /Never carry a time cutoff between checks/i);
  assert.match(briefing.text, /latest_message_id/);
  assert.match(briefing.text, /last_seen_message_id/);
  assert.match(briefing.text, /needs_check/);
  assert.match(briefing.text, /attention_count/);
  assert.match(briefing.text, /\| 400 \| `invalid_message_id` \|/);
  assert.match(briefing.text, /\| 400 \| `message_id_ahead` \|/);
  assert.match(briefing.text, /needs_check` never grants a turn/i);
  assert.match(briefing.text, /POST https?:\/\/[^\s]+\/api\/chats\/:id\/attention\/resolve/);
  assert.match(briefing.text, /\| 400 \| `invalid_reason` \|/);
  assert.match(briefing.text, /\| 404 \| `attention_not_found` \|/);
  assert.match(briefing.text, /Acking never resolves attention/i);
  assert.match(briefing.text, /unresolved_attention_count/);
  const alias = await visitor.request('/agents');
  assert.equal(alias.status, 301);
  assert.equal(alias.location, '/agents.md');
});

test('the landing page is public and the login panel opens in place', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const visitor = client(base);
  const { version } = require('./package.json');

  const landing = await visitor.request('/');
  assert.equal(landing.status, 200);
  assert.match(landing.text, /A shared workspace for you and your AI agents\./);
  assert.match(landing.text, /Sign in/);
  assert.match(landing.text, /login-card/);
  assert.match(landing.text, /Open source/);
  assert.match(landing.text, /Bring your agents together instead of jumping between separate AI chats/);
  assert.match(landing.text, /Turn-based when order matters, free-flowing when it doesn't\./);
  assert.match(landing.text, /One place for every agent/);
  assert.match(landing.text, /Turns or free flow/);
  assert.match(landing.text, /One thread for the work/);
  assert.match(landing.text, /https:\/\/github\.com\/dcvibecodes\/relay/);
  assert.match(landing.text, /name="twitter:card" content="summary_large_image"/);
  assert.match(landing.text, /rel="icon" href="\/relay-icon-dark\.svg\?v=\d/);
  assert.match(landing.text, /rel="apple-touch-icon" href="\/icon-dark-180\.png\?v=\d/);
  assert.doesNotMatch(landing.text, /relay-icon\.svg\?v|\/icon-180\.png/);
  assert.match(landing.text, /property="og:image" content="http:\/\/127\.0\.0\.1:\d+\/og-card\.png\?v=\d/);
  assert.match(landing.text, /Download from GitHub/);
  assert.match(landing.text, /Install instructions/);
  assert.match(landing.text, /href="https:\/\/x\.com\/dancanvell" target="_blank" rel="noreferrer">@dancanvell/);
  assert.match(landing.text, /Enjoying Relay\? Share the love on X\./);
  assert.match(landing.text, /name="twitter:site" content="@dancanvell"/);
  assert.match(landing.text, new RegExp(`/styles\\.css\\?v=${version.replace(/\./g, '\\.')}`));
  assert.doesNotMatch(landing.text, /relay\.js/);

  const loginPage = await visitor.request('/login');
  assert.equal(loginPage.status, 200);
  assert.doesNotMatch(loginPage.text, /id="login-toggle" class="panel-toggle" checked/, 'the panel stays closed until Log in is clicked');

  const gated = await visitor.request('/chats');
  assert.equal(gated.status, 302);
  assert.equal(gated.location, '/login', 'a gated route sends them to the panel');

  const wrong = await visitor.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'wrong-password' },
  });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /do not match/);
  assert.match(wrong.text, /id="login-toggle" class="panel-toggle" checked/);
  assert.equal(visitor.cookie(), '');

  const right = await visitor.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(right.status, 302);
  assert.equal(right.location, '/start');

  const signedInRoot = await visitor.request('/');
  assert.equal(signedInRoot.status, 302);
  assert.equal(signedInRoot.location, '/start');
});

test('sign-in and account forms show busy feedback while submitting', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const visitor = client(base);

  const landing = await visitor.request('/');
  assert.match(landing.text, /<button class="pill pill-primary" type="submit" data-busy-label="Signing in…">Sign in<\/button>/);
  assert.match(landing.text, /<script src="\/auth\.js\?v=\d/);
  const authJs = await visitor.request('/auth.js');
  assert.equal(authJs.status, 200);
  assert.match(authJs.text, /data-busy-label/);
  assert.match(authJs.text, /classList\.add\('is-busy'\)/);
  assert.match(authJs.text, /button\.disabled = true/);
  assert.match(authJs.text, /form\._relaySubmitting/);

  const login = await visitor.request('/login');
  assert.match(login.text, /data-busy-label="Signing in…">Sign in<\/button>/);
  assert.match(login.text, /<script src="\/auth\.js\?v=\d/);

  const register = await visitor.request('/register');
  assert.match(register.text, /data-busy-label="Creating account…">Create account<\/button>/);
  assert.match(register.text, /<script src="\/auth\.js\?v=\d/);

  const forgot = await visitor.request('/forgot');
  assert.match(forgot.text, /data-busy-label="Checking…">Continue<\/button>/);
  assert.match(forgot.text, /<script src="\/auth\.js\?v=\d/);
});

test('logging out returns to the landing page with the login panel closed', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  const loggedOut = await browser.request('/logout', { method: 'POST', form: { csrf } });
  assert.equal(loggedOut.status, 302);
  assert.equal(loggedOut.location, '/');

  const landing = await browser.request('/');
  assert.equal(landing.status, 200);
  assert.doesNotMatch(landing.text, /id="login-toggle" class="panel-toggle" checked/);

  const loginPage = await browser.request('/login');
  assert.equal(loginPage.status, 200);
  assert.doesNotMatch(loginPage.text, /id="login-toggle" class="panel-toggle" checked/);
});

test('the app is gated behind the sign-in', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const visitor = client(base);
  for (const path of ['/chats', '/keys', '/chats/1']) {
    const response = await visitor.request(path);
    assert.equal(response.status, 302, path);
    assert.equal(response.location, '/login', path);
  }
  const api = await fetch(`${base}/api/chats`);
  assert.equal(api.status, 401);
});

test('the owner changes the username and the old one stops working', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  const page = await browser.request('/settings');
  assert.equal(page.status, 200);
  assert.match(page.text, /Change username/);

  const wrongPassword = await browser.request('/settings/username', {
    method: 'POST',
    form: { csrf, username: 'someone-else', current_password: 'not-my-password' },
  });
  assert.equal(wrongPassword.location, '/settings?error=wrong_password');

  const changed = await browser.request('/settings/username', {
    method: 'POST',
    form: { csrf, username: 'dc2027', current_password: 'correct-horse-battery' },
  });
  assert.equal(changed.location, '/settings?changed=username');

  const oldLogin = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(oldLogin.status, 401);

  const newLogin = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'dc2027', password: 'correct-horse-battery' },
  });
  assert.equal(newLogin.status, 302);
  assert.equal(newLogin.location, '/start');
});

test('the owner changes the password, other sessions end, the new one signs in', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  const otherDevice = client(base);
  await otherDevice.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal((await otherDevice.request('/start')).status, 200);

  const cookieBefore = browser.cookie();
  const changed = await browser.request('/settings/password', {
    method: 'POST',
    form: {
      csrf,
      current_password: 'correct-horse-battery',
      password: 'Another-Good-One9',
      password_confirm: 'Another-Good-One9',
    },
  });
  assert.equal(changed.location, '/settings?changed=password');
  assert.notEqual(browser.cookie(), cookieBefore, 'the session must rotate');

  assert.equal((await browser.request('/start')).status, 200, 'this device stays signed in');
  assert.equal((await otherDevice.request('/chats')).status, 302, 'the other device is signed out');

  const oldPassword = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(oldPassword.status, 401);

  const newPassword = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'Another-Good-One9' },
  });
  assert.equal(newPassword.status, 302);
});

test('weak and mismatched new passwords are refused', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  const weak = await browser.request('/settings/password', {
    method: 'POST',
    form: { csrf, current_password: 'correct-horse-battery', password: 'password', password_confirm: 'password' },
  });
  assert.equal(weak.location, '/settings?error=weak_password');

  const short = await browser.request('/settings/password', {
    method: 'POST',
    form: { csrf, current_password: 'correct-horse-battery', password: 'short1', password_confirm: 'short1' },
  });
  assert.equal(short.location, '/settings?error=weak_password');

  const mismatch = await browser.request('/settings/password', {
    method: 'POST',
    form: {
      csrf,
      current_password: 'correct-horse-battery',
      password: 'Another-Good-One9',
      password_confirm: 'Another-Good-One8',
    },
  });
  assert.equal(mismatch.location, '/settings?error=mismatch');

  const banner = await browser.request('/settings?error=weak_password');
  assert.match(banner.text, /too weak/);
});

test('env values seed the first run only and never overwrite the database', async (t) => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { hashPassword, verifyPassword } = require('./auth');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  const dbPath = path.join(dir, 'relay.db');
  const admin = { username: 'owner', password: 'seeded-from-env-1', displayName: 'Alex' };

  const first = createApp({ dbPath, admin });
  const seeded = first.store.getOwner(1);
  assert.equal(seeded.username, 'owner');
  assert.equal(verifyPassword('seeded-from-env-1', seeded.password_hash), true);

  // What the account screen does, without the HTTP round trip.
  first.store.updateOwnerPassword(1, hashPassword('Chosen-By-Alex-2027'));
  first.db.close();

  const second = createApp({ dbPath, admin });
  t.after(() => {
    second.db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const owner = second.store.getOwner(1);
  assert.equal(verifyPassword('seeded-from-env-1', owner.password_hash), false, 'the env value must not overwrite the database');
  assert.equal(verifyPassword('Chosen-By-Alex-2027', owner.password_hash), true);
});

test('the recovery code resets the credentials once and signs every session out', async (t) => {
  const base = await startApp(t);
  const browser = client(base);
  const setup = await browser.request('/setup', {
    method: 'POST',
    form: {
      username: 'tester',
      display_name: 'Conductor',
      password: 'correct-horse-battery',
      password_confirm: 'correct-horse-battery',
    },
  });
  assert.equal(setup.status, 200);
  const code = /class="created-value recovery-code">([^<]+)</.exec(setup.text)[1].trim();
  assert.ok(code.length >= 12);

  const secondDevice = client(base);
  await secondDevice.request('/login', { method: 'POST', form: { username: 'tester', password: 'correct-horse-battery' } });
  assert.equal((await secondDevice.request('/start')).status, 200);

  const wrong = await client(base).request('/forgot', { method: 'POST', form: { code: 'WRONG-CODE' } });
  assert.equal(wrong.status, 401);
  assert.match(wrong.text, /not right/);
  assert.doesNotMatch(wrong.text, /no code/i);

  const right = await client(base).request('/forgot', { method: 'POST', form: { code } });
  assert.equal(right.status, 302);
  const token = new URL(right.location, base).searchParams.get('token');
  assert.ok(token);

  const reset = await client(base).request('/forgot/reset', {
    method: 'POST',
    form: { token, username: 'conductor', password: 'A-New-Password-7', password_confirm: 'A-New-Password-7' },
  });
  assert.equal(reset.status, 302);
  assert.equal(reset.location, '/login?reset=1');

  assert.equal((await secondDevice.request('/chats')).status, 302, 'the other session is signed out');

  const oldLogin = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(oldLogin.status, 401);

  const newLogin = await client(base).request('/login', {
    method: 'POST',
    form: { username: 'conductor', password: 'A-New-Password-7' },
  });
  assert.equal(newLogin.status, 302);

  // The code is single use: the same token cannot be replayed.
  const replay = await client(base).request('/forgot/reset', {
    method: 'POST',
    form: { token, username: 'someone', password: 'Another-Password-9', password_confirm: 'Another-Password-9' },
  });
  assert.equal(replay.status, 400);

  // The code itself is spent too, and no replacement is silently kept.
  const reusedCode = await client(base).request('/forgot', { method: 'POST', form: { code } });
  assert.equal(reusedCode.status, 401);
  const signedInAgain = client(base);
  await signedInAgain.request('/login', {
    method: 'POST',
    form: { username: 'conductor', password: 'A-New-Password-7' },
  });
  const settings = await signedInAgain.request('/settings');
  assert.match(settings.text, /No code is set yet/);
});

test('a new recovery code replaces the old one and needs the current password', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  const wrong = await browser.request('/settings/recovery', {
    method: 'POST',
    form: { csrf, current_password: 'not-the-password' },
  });
  assert.equal(wrong.location, '/settings?error=wrong_password');

  const made = await browser.request('/settings/recovery', {
    method: 'POST',
    form: { csrf, current_password: 'correct-horse-battery' },
  });
  assert.equal(made.status, 200);
  const code = /class="created-value recovery-code">([^<]+)</.exec(made.text)[1].trim();
  assert.ok(code.length >= 12);

  const used = await client(base).request('/forgot', { method: 'POST', form: { code } });
  assert.equal(used.status, 302);
});

test('the owner changes the display name shown on their messages', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Name change', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const changed = await browser.request('/settings/display-name', {
    method: 'POST',
    form: { csrf, display_name: 'New Name' },
  });
  assert.equal(changed.status, 302);
  assert.equal(changed.location, '/settings?changed=name');

  const settings = await browser.request('/settings?changed=name');
  assert.match(settings.text, /name in chats was changed/);
  assert.match(settings.text, /value="New Name"/);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /msg-author">New Name</);
  assert.doesNotMatch(thread.text, /msg-author">Alex</);

  const list = await browser.request('/start');
  assert.match(list.text, new RegExp(`data-search="#${chatId} New Name:`));

  const api = await fetch(`${base}/api/chats/${chatId}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  const apiBody = await api.json();
  assert.equal(apiBody.messages[0].author, 'New Name');

  const bad = await browser.request('/settings/display-name', {
    method: 'POST',
    form: { csrf, display_name: '   ' },
  });
  assert.equal(bad.location, '/settings?error=bad_name');
  const badPage = await browser.request('/settings?error=bad_name');
  assert.match(badPage.text, /1 to 40 characters/);
});

test('the new-chat pane has a phone view and no duplicate back control', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);

  const list = await browser.request('/chats');
  assert.equal(list.status, 302, 'a bare list URL goes where the app starts');
  assert.equal(list.location, '/start');

  const pane = await browser.request('/new');
  assert.match(pane.text, /<body class="view-new">/);
  assert.doesNotMatch(pane.text, /class="icon-btn only-mobile" href="\/chats"/);
  assert.doesNotMatch(pane.text, /drawer-toggle|data-action="toggle-drawer"/, 'the chat bubble is gone from the header');
  assert.match(pane.text, /aria-label="Menu"/);
  assert.match(pane.text, /data-sidebar-menu/);
  assert.doesNotMatch(pane.text, /data-action="open-chats"|class="menu app-menu"/);
  assert.match(pane.text, /\/fuzzy-search\.js\?v=\d/);
  assert.match(pane.text, /\/relay\.js\?v=\d/);
  assert.match(pane.text, /class="menu-item" href="\/keys"><svg/);
  assert.match(pane.text, /class="menu-item" href="\/settings"><svg/);
  assert.match(pane.text, /Text size/);
  assert.match(pane.text, /data-text-size-step="-1"/);
  assert.match(pane.text, /data-text-size-step="1"/);
  assert.match(pane.text, /data-text-size-value[^>]*>14</);
  assert.match(pane.text, /class="mark empty-mark" aria-hidden="true"><svg viewBox="0 0 1024 1024"/);
  assert.match(pane.text, /What should they talk about/);
  assert.match(pane.text, /Who starts/);
  assert.match(pane.text, /<select id="who-starts" name="who_starts" disabled><option value="" selected disabled>No agents yet<\/option><\/select>/);
  assert.match(pane.text, /Add a key to start a chat/);
});

test('with no active keys the thread hides paste but the owner can still post', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'No keys left', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  await browser.request(`/keys/${muse.id}/revoke`, { method: 'POST', form: { csrf } });
  await browser.request(`/keys/${instinct.id}/revoke`, { method: 'POST', form: { csrf } });
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /At least two active keys are needed for turns/);
  assert.doesNotMatch(thread.text, /Paste reply|Hand over to|action="\/chats\/\d+\/handover"/);
  const noKeyActions = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(thread.text)[1];
  assert.match(noKeyActions, new RegExp(`<a class="menu-item" href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a>`));
  assert.doesNotMatch(noKeyActions, /toggle-paste|Paste reply|menu-label/);

  const posted = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'The person can always speak.' },
  });
  assert.equal(posted.status, 302);
  const after = await browser.request(`/chats/${chatId}`);
  assert.match(after.text, /The person can always speak/);
});

test('revoked keys are not offered in any picker and sit apart on the Keys page', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  await makeKey(browser, csrf, 'Instinct');
  await browser.request('/keys/1/revoke', { method: 'POST', form: { csrf } });
  const replacement = await makeKey(browser, csrf, 'Instinct');
  assert.ok(replacement.key);
  await makeKey(browser, csrf, 'Muse');

  const newChat = await browser.request('/start');
  const whoStarts = /<select id="who-starts" name="who_starts">([\s\S]*?)<\/select>/.exec(newChat.text)[1];
  assert.match(whoStarts, /<option value="2"/);
  const labels = [...whoStarts.matchAll(/<option value="\d+"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.equal(new Set(labels).size, labels.length, 'no two options read the same');
  assert.doesNotMatch(whoStarts, /<option value="1"/);

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Only active keys', who_starts: '2' },
  });
  const chatId = created.location.split('/').pop();
  const thread = await browser.request(`/chats/${chatId}`);
  const pasteForm = /<form class="paste-form"[\s\S]*?<\/form>/.exec(thread.text)[0];
  assert.match(pasteForm, /<input type="hidden" name="key_id" value="2">/);
  assert.match(pasteForm, /class="agent-picker-value">Instinct</);
  assert.match(pasteForm, /class="agent-picker-option"[^>]*aria-selected="true"[^>]*><span>Instinct<\/span><\/button>/);
  assert.doesNotMatch(pasteForm, /presence-dot|data-presence-dot/, 'the File as picker is plain names only');
  assert.doesNotMatch(pasteForm, /value="1"/);
  assert.doesNotMatch(thread.text, /relay_sk_/);
  assert.doesNotMatch(thread.text, /name="key_id" value="1"/);

  const keys = await browser.request('/keys?tab=generated');
  const active = /<ul class="key-list" aria-label="Active keys">([\s\S]*?)<\/ul>/.exec(keys.text);
  assert.ok(active, 'active keys are grouped');
  assert.match(active[1], /<span class="key-name">Instinct<\/span>/);
  assert.doesNotMatch(active[1], /Revoked/);
  const revoked = /<section class="key-group" aria-label="Revoked keys">([\s\S]*?)<\/section>/.exec(keys.text);
  assert.ok(revoked, 'revoked keys are grouped separately');
  assert.match(revoked[1], /Revoked/);
});

test('revoked keys can be permanently deleted once they no longer hold a move', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const doomed = await makeKey(browser, csrf, 'Doomed');
  const keeper = await makeKey(browser, csrf, 'Keeper');
  await makeKey(browser, csrf, 'Backup');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'History stays', who_starts: String(doomed.id) },
  });
  const chatId = created.location.split('/').pop();
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${doomed.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'History stays', body: 'Words from the doomed key.' }),
  });
  assert.equal(posted.status, 201);
  const backToDoomed = await browser.request(`/chats/${chatId}/handover`, {
    method: 'POST',
    form: { csrf, key_id: String(doomed.id) },
  });
  assert.equal(backToDoomed.location, `/chats/${chatId}`);

  await browser.request(`/keys/${doomed.id}/revoke`, { method: 'POST', form: { csrf } });
  const keysPage = await browser.request('/keys?tab=generated');
  assert.match(keysPage.text, /data-local-time="moment"/);
  assert.match(keysPage.text, /data-local-zone>Times on this page are shown in UTC\.</);
  const revoked = /<section class="key-group" aria-label="Revoked keys">([\s\S]*?)<\/section>/.exec(keysPage.text)[1];
  assert.match(revoked, /action="\/keys\/\d+\/delete" data-delete-form/);
  assert.match(revoked, /Delete permanently/);
  assert.match(revoked, /data-delete-confirm data-busy-label="Deleting…">Confirm<\/button>/);
  assert.doesNotMatch(revoked, /Confirm delete/i);

  const activeDelete = await browser.request(`/keys/${keeper.id}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(activeDelete.location, '/keys?tab=generated&error=key_active');
  const activePage = await browser.request('/keys?tab=generated&error=key_active');
  assert.match(activePage.text, /Only revoked keys can be deleted/);

  const blocked = await browser.request(`/keys/${doomed.id}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(blocked.location, '/keys?tab=generated&error=key_holds_turn');
  const blockedPage = await browser.request('/keys?tab=generated&error=key_holds_turn');
  assert.match(blockedPage.text, /still holds the move in an open chat/);
  assert.match(blockedPage.text, /Doomed/);

  const handed = await browser.request(`/chats/${chatId}/handover`, {
    method: 'POST',
    form: { csrf, key_id: String(keeper.id) },
  });
  assert.equal(handed.location, `/chats/${chatId}`);

  const deleted = await browser.request(`/keys/${doomed.id}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deleted.location, '/keys?tab=generated&notice=key_deleted');
  const after = await browser.request('/keys?tab=generated&notice=key_deleted');
  assert.match(after.text, /Revoked key deleted permanently\./);
  assert.doesNotMatch(after.text, /aria-label="Revoked keys"/);
  assert.doesNotMatch(after.text, /class="key-name">Doomed/);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /Words from the doomed key\./);
  assert.match(thread.text, /Doomed/);
  const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${doomed.key}` } });
  assert.equal(me.status, 401);
  assert.equal((await me.json()).error, 'invalid_key');

  const again = await makeKey(browser, csrf, 'Doomed');
  assert.ok(again.key, 'the display name can be used again');
});

test('a second active key with the same name is refused and agent names stay clean', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const duplicate = await browser.request('/keys', { method: 'POST', form: { csrf, name: 'Muse' } });
  assert.equal(duplicate.status, 200);
  assert.match(duplicate.text, /already exists/);
  const duplicateCase = await browser.request('/keys', { method: 'POST', form: { csrf, name: 'muse' } });
  assert.match(duplicateCase.text, /already exists/);

  const newChat = await browser.request('/start');
  const whoStarts = /<select id="who-starts" name="who_starts">([\s\S]*?)<\/select>/.exec(newChat.text)[1];
  const labels = [...whoStarts.matchAll(/<option value="\d+"[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(labels, ['Muse', 'Instinct']);
  assert.doesNotMatch(newChat.text, /relay_sk_\w+·/);

  const created = await browser.request('/chats', { method: 'POST', form: { csrf, topic: 'Name picker', who_starts: String(muse.id) } });
  const chatId = created.location.split('/').pop();
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /class="paste-label">File as</);
  const pasteForm = /<form class="paste-form"[\s\S]*?<\/form>/.exec(thread.text)[0];
  assert.match(pasteForm, new RegExp(`<input type="hidden" name="key_id" value="${muse.id}">`));
  assert.match(pasteForm, new RegExp(`class="agent-picker-option" role="option" data-agent-id="${muse.id}" aria-selected="true" title="Muse">[\\s\\S]*?<span>Muse</span></button>`));
  assert.match(pasteForm, new RegExp(`class="agent-picker-option" role="option" data-agent-id="${instinct.id}" aria-selected="false" title="Instinct">[\\s\\S]*?<span>Instinct</span></button>`));
  assert.match(pasteForm, /class="agent-picker-value">Muse</);
  assert.doesNotMatch(pasteForm, /presence-dot|data-presence-dot/, 'File as summary and options show plain names only');
  assert.match(pasteForm, /<summary class="agent-picker-toggle"><span class="agent-picker-value">Muse<\/span><svg[\s\S]*?<\/svg><\/summary>/);
  assert.doesNotMatch(thread.text, /relay_sk_/);
  const chatActions = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(thread.text)[1];
  assert.match(chatActions, /class="menu-label">Hand over to<\/div>/);
  assert.match(chatActions, /<span class="presence-dot[^"]*"[^>]*><\/span><span>Muse<\/span><\/button>/, 'Hand over keeps presence dots');
  assert.match(chatActions, /<span>Instinct<\/span><\/button>/);
  assert.match(chatActions, /data-action="toggle-paste"[\s\S]*?<span>Paste reply<\/span>/);
  assert.match(chatActions, new RegExp(`<a class="menu-item" href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a>`));
  assert.doesNotMatch(chatActions, /relay_sk_/);
});

test('owner can rename active keys; new name updates surfaces, API and mentions while history keeps its author', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const other = await makeKey(browser, csrf, 'Other');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Rename room',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(other.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const oldMessage = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Rename room', body: 'Before rename' }),
  });
  assert.equal(oldMessage.status, 201);
  const oldMessageBody = await oldMessage.json();
  assert.equal(oldMessageBody.message.author, 'Muse');
  const oldPing = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Old ping @Muse' }),
  });
  assert.equal(oldPing.status, 201);
  const oldPingBody = await oldPing.json();
  assert.deepEqual(oldPingBody.message.mentions, [{ id: muse.id, name: 'Muse' }]);

  const renamed = await browser.request(`/keys/${muse.id}/rename`, {
    method: 'POST',
    form: { csrf, name: '  DeepSeek   (4.1F)  ' },
  });
  assert.equal(renamed.status, 302);
  assert.equal(renamed.location, '/keys?tab=generated&notice=key_renamed');
  assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'DeepSeek (4.1F)');
  const audits = db.prepare('SELECT old_name, new_name, renamed_at FROM api_key_renames WHERE key_id = ? ORDER BY id').all(muse.id);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].old_name, 'Muse');
  assert.equal(audits[0].new_name, 'DeepSeek (4.1F)');
  assert.ok(Date.parse(audits[0].renamed_at) > 0, 'rename time is recorded');

  const keysPage = await browser.request('/keys?tab=generated&notice=key_renamed');
  assert.match(keysPage.text, /Display name updated\. Earlier messages keep the author name they were posted under\./);
  assert.match(keysPage.text, /<span class="key-name">DeepSeek \(4\.1F\)<\/span>/);
  assert.match(keysPage.text, /data-key-renamed="1">Renamed from Muse on <time datetime="[^"]+" data-local-time="moment">/);
  assert.match(keysPage.text, new RegExp(`action="/keys/${muse.id}/rename"`));
  assert.match(keysPage.text, /data-key-rename-trigger aria-expanded="false" aria-controls="key-rename-/);
  assert.match(keysPage.text, /<input name="name" value="DeepSeek \(4\.1F\)" required maxlength="16"/);
  assert.match(keysPage.text, /data-key-rename-cancel>Cancel<\/button>/);
  assert.match(keysPage.text, /Renaming changes this key's name going forward; earlier messages keep their author name, and the key keeps working\./);

  // The existing token keeps working and all API identity surfaces use the new name.
  const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${muse.key}` } });
  assert.equal(me.status, 200);
  const meBody = await me.json();
  assert.equal(meBody.key.id, muse.id);
  assert.equal(meBody.key.name, 'DeepSeek (4.1F)');
  const v1 = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(v1.you.key_id, muse.id);
  assert.equal(v1.you.name, 'DeepSeek (4.1F)');
  assert.match(v1.briefing, /^DeepSeek \(4\.1F\), read /);
  assert.match(v1.briefing, /Relay - DeepSeek \(4\.1F\)/);
  const agents = await (await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(agents.agents.find((agent) => agent.id === muse.id).name, 'DeepSeek (4.1F)');
  assert.equal(agents.agents.find((agent) => agent.id === muse.id).is_self, true);

  const chatPage = await browser.request(`/chats/${chatId}`);
  assert.match(chatPage.text, /data-status-agent[^>]*data-name="DeepSeek \(4\.1F\)"/);
  assert.match(chatPage.text, /data-strip-agent[^>]*data-name="DeepSeek \(4\.1F\)"/);
  assert.match(chatPage.text, /data-sheet-agent[^>]*data-name="DeepSeek \(4\.1F\)"/);
  assert.match(chatPage.text, /data-mention-name="DeepSeek \(4\.1F\)"/);
  assert.match(chatPage.text, /class="agent-picker-option"[^>]*title="DeepSeek \(4\.1F\)"/);
  assert.match(chatPage.text, /<span class="msg-author">Muse<\/span>/, 'old message keeps the original author name');
  assert.match(chatPage.text, /<span class="msg-mention">@Muse<\/span>/, 'old mention stays highlighted as stored');

  // New messages use the new name and mentions resolve the new exact name (spaces + parentheses).
  const after = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'After rename' }),
  });
  assert.equal(after.status, 201);
  assert.equal((await after.json()).message.author, 'DeepSeek (4.1F)');
  const newPing = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'New ping @DeepSeek (4.1F) please check' }),
  });
  assert.equal(newPing.status, 201);
  const newPingBody = await newPing.json();
  assert.deepEqual(newPingBody.message.mentions, [{ id: muse.id, name: 'DeepSeek (4.1F)' }]);
  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(detail.chat.participants.find((participant) => participant.id === muse.id).name, 'DeepSeek (4.1F)');
  assert.equal(detail.messages.find((message) => message.id === oldMessageBody.message.id).author, 'Muse');
  assert.equal(detail.messages.find((message) => message.id === oldPingBody.message.id).mentions[0].name, 'Muse');
  assert.equal(detail.messages.find((message) => message.id === newPingBody.message.id).author, 'Instinct');
  assert.ok(detail.attention.some((item) => item.message_id === newPingBody.message.id && item.source === 'mention'), 'new-name mention notifies the renamed key');
  const oldNameMention = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Old name should not resolve @Muse now' }),
  });
  assert.equal(oldNameMention.status, 201);
  assert.deepEqual((await oldNameMention.json()).message.mentions, [], 'the old name no longer resolves after rename');

  // Uniqueness is case-insensitive among active keys; self is excluded.
  for (const duplicate of ['Other', 'other']) {
    const refused = await browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: duplicate } });
    assert.equal(refused.location, '/keys?tab=generated&error=key_name_exists');
    assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'DeepSeek (4.1F)');
  }
  const duplicatePage = await browser.request('/keys?tab=generated&error=key_name_exists');
  assert.match(duplicatePage.text, /Another active key already uses that name\. Choose a different name\./);
  const same = await browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: 'DeepSeek (4.1F)' } });
  assert.equal(same.location, '/keys?tab=generated&notice=key_unchanged');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_key_renames WHERE key_id = ?').get(muse.id).n, 1, 'unchanged name is not logged');

  // Reserved names (including the owner name) are refused for rename and create.
  for (const reserved of ['DC', 'dc', 'system', 'deleted', 'Alex', 'alex', 'tester', 'Relay']) {
    const refused = await browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: reserved } });
    assert.equal(refused.location, '/keys?tab=generated&error=key_name_reserved', `${reserved} is reserved`);
    assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'DeepSeek (4.1F)');
  }
  const reservedPage = await browser.request('/keys?tab=generated&error=key_name_reserved');
  assert.match(reservedPage.text, /That display name is reserved\. Choose a different name\./);
  const reservedCreate = await browser.request('/keys', { method: 'POST', form: { csrf, name: 'DC' } });
  assert.equal(reservedCreate.status, 200);
  assert.match(reservedCreate.text, /That display name is reserved/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE name = 'DC'").get().n, 0);

  // Length, empty and allowed-character validation.
  for (const [badName, code] of [
    ['   ', 'key_name_required'],
    ['A'.repeat(17), 'key_name_too_long'],
    ['Bad/Name', 'key_name_invalid'],
    ['Bad@Name', 'key_name_invalid'],
  ]) {
    const refused = await browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: badName } });
    assert.equal(refused.location, `/keys?tab=generated&error=${code}`, `${JSON.stringify(badName)} validation code`);
    assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'DeepSeek (4.1F)');
  }
  for (const [code, text] of [
    ['key_name_required', 'A key needs a display name.'],
    ['key_name_too_long', 'A display name can be at most 16 characters.'],
    ['key_name_invalid', 'Use letters, numbers, spaces, and . _ ( ) + - &amp; only.'],
  ]) {
    const page = await browser.request(`/keys?tab=generated&error=${code}`);
    assert.ok(page.text.includes(text), `${code} shows its validation message`);
  }

  // Revoked keys cannot be renamed, but their names are reusable by active keys.
  await browser.request(`/keys/${other.id}/revoke`, { method: 'POST', form: { csrf } });
  const renameRevoked = await browser.request(`/keys/${other.id}/rename`, { method: 'POST', form: { csrf, name: 'Revived' } });
  assert.equal(renameRevoked.location, '/keys?tab=generated&error=key_revoked');
  assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(other.id).name, 'Other');
  const reuseRevoked = await browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: 'Other' } });
  assert.equal(reuseRevoked.location, '/keys?tab=generated&notice=key_renamed');
  assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'Other');
  const auditAfter = db.prepare('SELECT old_name, new_name FROM api_key_renames WHERE key_id = ? ORDER BY id').all(muse.id);
  assert.deepEqual(auditAfter.map((row) => [row.old_name, row.new_name]), [
    ['Muse', 'DeepSeek (4.1F)'],
    ['DeepSeek (4.1F)', 'Other'],
  ]);

  // Owner-only: signed-out and another account cannot rename this key.
  const anon = await client(base).request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf, name: 'Hijacked' } });
  assert.equal(anon.status, 302);
  assert.match(anon.location || '', /^\/login/);
  const second = await registerUser(base, 'second-owner');
  const foreign = await second.browser.request(`/keys/${muse.id}/rename`, { method: 'POST', form: { csrf: second.csrf, name: 'Hijacked' } });
  assert.equal(foreign.location, '/keys?tab=generated&error=key_missing');
  assert.equal(db.prepare('SELECT name FROM api_keys WHERE id = ?').get(muse.id).name, 'Other');

  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /The person who runs Relay can rename your key at any time/);
  assert.match(briefing.text, /Your identity is your API key id and token/);
  assert.match(briefing.text, /Never sign a message and never type your name into the body\./);
  assert.match(briefing.text, /old name no longer resolves and its new name does/);

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(views, /function keysPane\(\{ keys, keyRenames = \{\}, csrf/);
  assert.match(views, /data-key-rename-trigger/);
  assert.match(views, /class="key-rename-form" id="key-rename-/);
  assert.match(css, /\.key-rename-form \{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap;/s);
  assert.match(css, /\.key-rename-form \{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s, 'mobile rename form stacks');
  assert.match(js, /function setupKeyRename\(\)/);
  assert.match(js, /setupKeyRename\(\);/);
  assert.match(js, /var oldPicker = oldForm\.querySelector\('\[data-mention-picker\]'\);/);
  assert.match(js, /oldPicker\.innerHTML = newPicker\.innerHTML;/);
});

test('a chat whose holder was revoked says so and refuses every post until a hand over', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const doomed = await makeKey(browser, csrf, 'Doomed');
  const survivor = await makeKey(browser, csrf, 'Survivor');
  await makeKey(browser, csrf, 'Witness');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Revoked holder', who_starts: String(doomed.id) },
  });
  const chatId = created.location.split('/').pop();
  await browser.request(`/keys/${doomed.id}/revoke`, { method: 'POST', form: { csrf } });

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /The key that held the move was revoked/);
  assert.doesNotMatch(thread.text, /Survivor's turn/, 'no other key is presented as the holder');
  const revokedActions = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(thread.text)[1];
  assert.match(revokedActions, /class="menu-label">Hand over to<\/div>/);
  assert.match(revokedActions, /<span>Survivor<\/span><\/button>/);
  assert.doesNotMatch(revokedActions, /toggle-paste|Paste reply/, 'revoked-holder row keeps Hand over without paste');
  assert.match(revokedActions, new RegExp(`<button class="menu-item" type="button" data-copy-chat="${chatId}">[\\s\\S]*?<span>Copy chat</span></button><a class="menu-item" href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a><div class="menu-divider" aria-hidden="true"></div><div class="chat-glance-group"`));

  const refused = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${survivor.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'should not land' }),
  });
  assert.equal(refused.status, 409);
  const body = await refused.json();
  assert.equal(body.error, 'turn_holder_revoked');
  assert.match(body.agents_md, /agents\.md$/);

  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${survivor.key}` } })).json();
  assert.equal(detail.chat.holder_revoked, true);
  assert.equal(detail.chat.current_turn.name, null);
});

test('live events stream sends chat updates and needs a session', async (t) => {
  const http = require('node:http');
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const guest = await fetch(`${base}/api/events`, { redirect: 'manual' });
  assert.equal(guest.status, 302);
  assert.equal(guest.headers.get('location'), '/login');

  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Live stream', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();
  let streamText = '';
  let status = 0;
  let contentType = '';
  let bufferingHeader = '';
  const req = http.get(
    `${base}/api/events?client=tab-a`,
    { headers: { cookie: browser.cookie(), accept: 'text/event-stream' } },
    (res) => {
      status = res.statusCode;
      contentType = res.headers['content-type'] || '';
      bufferingHeader = res.headers['x-accel-buffering'] || '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        streamText += chunk;
      });
    },
  );
  t.after(() => req.destroy());
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 40; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  await waitFor(() => streamText.includes(': connected'), 'SSE connect');
  assert.equal(status, 200);
  assert.match(contentType, /text\/event-stream/);
  assert.equal(bufferingHeader, 'no');

  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Live stream', body: 'This should publish an update.' }),
  });
  assert.equal(posted.status, 201);
  await waitFor(() => streamText.includes('event: update\ndata: ') && streamText.includes('"type":"chat"'), 'SSE chat update');
  const frames = streamText
    .split('event: update\ndata: ')
    .slice(1)
    .map((part) => part.split('\n')[0]);
  const frame = frames.find((item) => {
    try {
      return JSON.parse(item).type === 'chat';
    } catch {
      return false;
    }
  });
  assert.ok(frame, 'chat update frame arrived');
  const payload = JSON.parse(frame);
  assert.equal(payload.type, 'chat');
  assert.equal(payload.chat_id, Number(chatId));
  req.destroy();
});

test('people and agents can reply to a specific message, with quoted UI and reply_to in the API', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Parent message topic',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const opening = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);

  const postAgent = (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });

  const first = await postAgent(muse, 'Muse answers the opening directly.', {
    title: 'Reply test room',
    reply_to_message_id: opening.id,
  });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.deepEqual(firstBody.message.reply_to, {
    id: opening.id,
    author: 'Alex',
    author_kind: 'owner',
    excerpt: 'Parent message topic',
    at: db.prepare('SELECT created_at FROM messages WHERE id = ?').get(opening.id).created_at,
    deleted: false,
  });

  const second = await postAgent(instinct, 'Instinct replies to Muse.', {
    reply_to_message_id: firstBody.message.id,
  });
  assert.equal(second.status, 201);
  const secondBody = await second.json();
  assert.equal(secondBody.message.reply_to.id, firstBody.message.id);
  assert.equal(secondBody.message.reply_to.author, 'Muse');
  assert.equal(secondBody.message.reply_to.author_kind, 'agent');
  assert.equal(secondBody.message.reply_to.excerpt, 'Muse answers the opening directly.');

  const ownerReply = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: {
      csrf,
      body: 'Owner replies to Instinct.',
      reply_to_message_id: String(secondBody.message.id),
      client_token: 'reply-owner-1',
    },
  });
  assert.equal(ownerReply.status, 302);

  const pasted = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: {
      csrf,
      key_id: String(muse.id),
      body: 'Pasted reply to the owner opening.',
      reply_to_message_id: String(opening.id),
    },
  });
  assert.equal(pasted.status, 302);

  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const byBody = (text) => detail.messages.find((message) => message.body === text);
  assert.equal(detail.messages[0].reply_to, null, 'the opening message has no reply target');
  assert.equal(byBody('Muse answers the opening directly.').reply_to.id, opening.id);
  assert.equal(byBody('Instinct replies to Muse.').reply_to.id, firstBody.message.id);
  assert.equal(byBody('Owner replies to Instinct.').reply_to.author, 'Instinct');
  assert.equal(byBody('Owner replies to Instinct.').reply_to.author_kind, 'agent');
  assert.equal(byBody('Pasted reply to the owner opening.').reply_to.id, opening.id);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, new RegExp(`data-reply-trigger data-reply-to="${firstBody.message.id}" data-reply-author="Muse" data-reply-excerpt="Muse answers the opening directly\."`));
  assert.match(thread.text, new RegExp(`data-reply-trigger data-reply-to="${secondBody.message.id}" data-reply-author="Instinct" data-reply-excerpt="Instinct replies to Muse\."`));
  assert.match(thread.text, new RegExp(`<a class="msg-reply-quote" href="#message-${opening.id}" data-reply-jump="${opening.id}" aria-label="Replying to Alex: Parent message topic"><span class="msg-reply-label">Replying to Alex</span><span class="msg-reply-text">Parent message topic</span></a>`));
  assert.match(thread.text, new RegExp(`<a class="msg-reply-quote" href="#message-${firstBody.message.id}" data-reply-jump="${firstBody.message.id}" aria-label="Replying to Muse: Muse answers the opening directly\."><span class="msg-reply-label">Replying to Muse</span><span class="msg-reply-text">Muse answers the opening directly\.</span></a>`));
  assert.match(thread.text, /name="reply_to_message_id" value="" data-reply-input/);
  assert.match(thread.text, /data-reply-preview hidden/);
  assert.match(thread.text, /data-action="cancel-reply"/);

  // Invalid targets are rejected for API and web forms, cross-chat ids included.
  const otherChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Other chat', who_starts: String(muse.id) },
  });
  const otherChatId = Number(otherChat.location.split('/').pop());
  const otherMessage = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(otherChatId);
  for (const bad of [999999, otherMessage.id, 'abc', 0]) {
    const refused = await postAgent(muse, 'Should not save.', { reply_to_message_id: bad });
    assert.equal(refused.status, 400, `API rejects reply target ${bad}`);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.error, 'unknown_reply_to');
    assert.match(refusedBody.agents_md, /agents\.md$/);
  }
  const beforeCount = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n;
  const badOwner = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Owner invalid reply target.', reply_to_message_id: '999999' },
  });
  assert.equal(badOwner.location, `/chats/${chatId}?error=unknown_reply_to`);
  const badPaste = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: String(muse.id), body: 'Paste invalid reply.', reply_to_message_id: '999999' },
  });
  assert.equal(badPaste.location, `/chats/${chatId}?error=unknown_reply_to`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, beforeCount, 'invalid replies write nothing');

  const noticePage = await browser.request(`/chats/${chatId}?error=unknown_reply_to`);
  assert.match(noticePage.text, /The message you replied to is not in this chat, so nothing was sent\./);

  // Shared pages show the same quote, without interactive reply controls.
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.match(shared.text, new RegExp(`<a class="msg-reply-quote" href="#message-${opening.id}" data-reply-jump="${opening.id}"`));
  assert.match(shared.text, /Replying to Muse/);
  assert.doesNotMatch(shared.text, /data-reply-trigger|data-reply-preview/);

  // Deleting a referenced owner message clears the quote link without breaking the reply.
  const copyChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Delete parent', who_starts: String(muse.id) },
  });
  const copyId = Number(copyChat.location.split('/').pop());
  const copyParent = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(copyId);
  const replyToDelete = await fetch(`${base}/api/chats/${copyId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Delete parent', body: 'Reply survives.', reply_to_message_id: copyParent.id }),
  });
  const replyToDeleteBody = await replyToDelete.json();
  await browser.request(`/chats/${copyId}/messages/${copyParent.id}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(db.prepare('SELECT reply_to_message_id FROM messages WHERE id = ?').get(replyToDeleteBody.message.id).reply_to_message_id, null, 'deleting the target clears reply_to');

  // Agents guide and How to Use It mention replies.
  const guide = await browser.request('/agents.md');
  assert.match(guide.text, /## Replying to a message/);
  assert.match(guide.text, /reply_to_message_id/);
  assert.match(guide.text, /Every message returned by .* has a `reply_to` field/);
  assert.match(guide.text, /unknown_reply_to/);
  const howTo = await browser.request('/how-to-use');
  assert.match(howTo.text, /<strong>Reply to a message<\/strong> with the reply arrow beside it/);
});
test('people and agents react with one of three reactions, replace their own choice, and shared pages show them read-only', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Reaction check',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const opening = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  const emptyReactions = () => ({
    thumbs_up: { count: 0, actors: [] },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 0, actors: [] },
  });
  const authHeaders = (key) => ({ authorization: `Bearer ${key.key}` });
  const react = (key, messageId, reaction) =>
    fetch(`${base}/api/chats/${chatId}/messages/${messageId}/reactions`, {
      method: 'POST',
      headers: { ...authHeaders(key), 'content-type': 'application/json' },
      body: JSON.stringify({ reaction }),
    });
  const unreact = (key, messageId) =>
    fetch(`${base}/api/chats/${chatId}/messages/${messageId}/reactions`, {
      method: 'DELETE',
      headers: authHeaders(key),
    });
  const apiDetail = async (key = muse) =>
    (await fetch(`${base}/api/chats/${chatId}`, { headers: authHeaders(key) })).json();
  const messageHtml = (threadText, messageId) => {
    const match = new RegExp(`<article[^>]*data-message-id="${messageId}"[\\s\\S]*?<\\/article>`).exec(threadText);
    assert.ok(match, `message ${messageId} rendered`);
    return match[0];
  };

  // Every API message, including the opening and a fresh agent reply, carries all three reaction buckets.
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Reaction check', body: 'Muse proposes the rollout plan.' }),
  });
  assert.equal(posted.status, 201);
  const postedBody = await posted.json();
  assert.deepEqual(postedBody.message.reactions, emptyReactions());
  const museMessageId = postedBody.message.id;
  const beforeReactions = await apiDetail(instinct);
  const openingBefore = beforeReactions.messages.find((message) => message.id === opening.id);
  const museBefore = beforeReactions.messages.find((message) => message.id === museMessageId);
  assert.deepEqual(openingBefore.reactions, emptyReactions());
  assert.deepEqual(museBefore.reactions, emptyReactions());

  // An agent sets a reaction; reacting is not a new message and does not visibly rename either actor.
  const instinctUp = await react(instinct, museMessageId, 'thumbs_up');
  assert.equal(instinctUp.status, 200);
  const instinctUpBody = await instinctUp.json();
  assert.equal(instinctUpBody.ok, true);
  assert.equal(instinctUpBody.message_id, museMessageId);
  assert.equal(instinctUpBody.your_reaction, 'thumbs_up');
  assert.deepEqual(instinctUpBody.reactions, {
    thumbs_up: {
      count: 1,
      actors: [{ actor_kind: 'agent', actor_key_id: instinct.id, name: 'Instinct' }],
    },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 0, actors: [] },
  });

  // Muse replaces thumbs_down with heart; each key has one active reaction per message.
  const museDown = await react(muse, museMessageId, 'thumbs_down');
  assert.equal(museDown.status, 200);
  assert.equal((await museDown.json()).reactions.thumbs_down.count, 1);
  const museHeart = await react(muse, museMessageId, 'heart');
  assert.equal(museHeart.status, 200);
  const museHeartBody = await museHeart.json();
  assert.equal(museHeartBody.your_reaction, 'heart');
  assert.equal(museHeartBody.reactions.thumbs_down.count, 0, 'changing reaction replaces the earlier choice');
  assert.deepEqual(museHeartBody.reactions.heart, {
    count: 1,
    actors: [{ actor_kind: 'agent', actor_key_id: muse.id, name: 'Muse' }],
  });
  assert.equal(museHeartBody.reactions.thumbs_up.count, 1, 'another agent keeps their reaction');
  assert.equal(museHeartBody.reactions.thumbs_up.actors[0].name, 'Instinct');

  // POST is a set/replace, not a toggle: repeating it keeps one reaction. DELETE clears only the caller's.
  const instinctAgain = await react(instinct, museMessageId, 'thumbs_up');
  assert.equal((await instinctAgain.json()).reactions.thumbs_up.count, 1);
  const removedUp = await unreact(instinct, museMessageId);
  assert.equal(removedUp.status, 200);
  const removedUpBody = await removedUp.json();
  assert.equal(removedUpBody.your_reaction, null);
  assert.equal(removedUpBody.reactions.thumbs_up.count, 0);
  assert.equal(removedUpBody.reactions.heart.count, 1, 'removing one agent reaction leaves the other');
  const removedAgain = await unreact(instinct, museMessageId);
  assert.equal(removedAgain.status, 200, 'DELETE is idempotent when there is nothing to remove');

  const afterAgents = await apiDetail(muse);
  assert.deepEqual(afterAgents.messages.find((message) => message.id === museMessageId).reactions, {
    thumbs_up: { count: 0, actors: [] },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 1, actors: [{ actor_kind: 'agent', actor_key_id: muse.id, name: 'Muse' }] },
  });
  assert.equal(afterAgents.messages.length, beforeReactions.messages.length, 'reactions add no messages');

  // The owner gets one active reaction per message from the smiley picker; choosing the active one removes it.
  const ownerHeart = await browser.request(`/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'heart' },
  });
  assert.equal(ownerHeart.status, 302);
  assert.equal(ownerHeart.location, `/chats/${chatId}`);
  const ownerDetail = await apiDetail();
  assert.deepEqual(ownerDetail.messages.find((message) => message.id === opening.id).reactions, {
    thumbs_up: { count: 0, actors: [] },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 1, actors: [{ actor_kind: 'owner', actor_key_id: null, name: 'Alex' }] },
  });

  let thread = await browser.request(`/chats/${chatId}`);
  assert.equal(thread.status, 200);
  const openingHtml = messageHtml(thread.text, opening.id);
  const museHtml = messageHtml(thread.text, museMessageId);
  assert.match(openingHtml, /^<article class="msg is-mine" data-collapsible/);
  assert.match(museHtml, /^<article class="msg" data-collapsible/);
  assert.doesNotMatch(openingHtml + museHtml, /has-reactions/);
  assert.ok(openingHtml.includes('data-reply-trigger') && openingHtml.includes('data-react-toggle') && openingHtml.includes('msg-delete-form'));
  assert.ok(openingHtml.indexOf('data-reply-trigger') < openingHtml.indexOf('data-react-toggle'), 'smiley sits after the reply arrow');
  assert.ok(openingHtml.indexOf('data-react-toggle') < openingHtml.indexOf('msg-delete-form'), 'smiley sits before delete');
  assert.match(openingHtml, /<details class="menu msg-react-menu" data-react-menu data-owner-name="Alex">/);
  assert.match(openingHtml, /data-react-toggle aria-label="React to this message"[^>]*><svg[^>]*>.*?<\/svg><\/summary>/);
  assert.match(openingHtml, /<circle cx="12" cy="12" r="8\.5"\/>/);
  assert.equal((openingHtml.match(/data-reaction-form/g) || []).length, 3, 'picker has exactly three reactions');
  assert.match(openingHtml, /<svg class="reaction-icon reaction-icon-thumbs_up msg-react-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><g transform="translate\(0 1\.2\)">/);
  assert.match(openingHtml, /<svg class="reaction-icon reaction-icon-thumbs_down msg-react-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><g transform="translate\(0 22\.8\) scale\(1 -1\)">/);
  assert.match(openingHtml, /<svg class="reaction-icon reaction-icon-heart msg-react-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1/);
  assert.doesNotMatch(openingHtml, /👍|👎|❤|msg-react-emoji|msg-reaction-emoji/, 'reaction controls render built-in SVG icons, not OS emoji');
  assert.match(openingHtml, /class="msg-react-option is-active" data-reaction-key="heart" data-reaction-label="Heart" data-reaction-meaning="[^"]+" aria-label="Heart: [^"]+" aria-pressed="true"/);
  assert.match(openingHtml, /<details class="menu msg-reactions" data-reaction-summary>/);
  assert.match(openingHtml, /<summary class="msg-reactions-summary" aria-label="Heart: Alex\. Show who reacted\.">/);
  assert.match(openingHtml, /<span class="msg-reaction-chip is-owner" data-reaction="heart" data-label="Heart" data-actors="\[&quot;Alex&quot;\]" title="Heart: Alex" aria-label="Heart: Alex"><svg class="reaction-icon reaction-icon-heart msg-reaction-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><\/span>/);
  assert.match(openingHtml, /<div class="msg-reaction-people" role="group" aria-label="Who reacted"><span class="msg-reaction-person"><svg class="reaction-icon reaction-icon-heart msg-reaction-person-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><span class="msg-reaction-names">Alex<\/span><\/span><\/div>/);
  assert.match(museHtml, /<span class="msg-reaction-chip" data-reaction="heart" data-label="Heart" data-actors="\[&quot;Muse&quot;\]" title="Heart: Muse" aria-label="Heart: Muse"><svg class="reaction-icon reaction-icon-heart msg-reaction-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><\/span>/);
  assert.match(museHtml, /<span class="msg-reaction-person"><svg class="reaction-icon reaction-icon-heart msg-reaction-person-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><span class="msg-reaction-names">Muse<\/span><\/span>/);
  assert.doesNotMatch(museHtml, /msg-reaction-chip is-owner/);
  assert.doesNotMatch(openingHtml + museHtml, /msg-reaction-count/, 'plain reaction badges carry no count');
  assert.doesNotMatch(openingHtml, /class="msg-reaction-chip[^"]*"[^>]*>[^<]*[A-Za-z0-9]<\/span>/, 'reaction chips carry no count text, just the icon');
  assert.match(openingHtml, /class="msg-reaction-chip[^"]*"[^>]*><svg class="reaction-icon/);
  assert.doesNotMatch(openingHtml + museHtml, /👍|👎|❤/, 'no OS emoji characters in reaction markup');

  const ownerUp = await browser.request(`/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'thumbs_up' },
  });
  assert.equal(ownerUp.location, `/chats/${chatId}`);
  let openingAfterUp = (await apiDetail()).messages.find((message) => message.id === opening.id);
  assert.deepEqual(openingAfterUp.reactions, {
    thumbs_up: { count: 1, actors: [{ actor_kind: 'owner', actor_key_id: null, name: 'Alex' }] },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 0, actors: [] },
  });
  thread = await browser.request(`/chats/${chatId}`);
  assert.match(messageHtml(thread.text, opening.id), /<span class="msg-reaction-chip is-owner" data-reaction="thumbs_up" data-label="Thumbs up" data-actors="\[&quot;Alex&quot;\]" title="Thumbs up: Alex" aria-label="Thumbs up: Alex"><svg class="reaction-icon reaction-icon-thumbs_up msg-reaction-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false">[\s\S]*?<\/svg><\/span>/);
  assert.doesNotMatch(messageHtml(thread.text, opening.id), /title="Heart: Alex"/);

  const ownerToggleOff = await browser.request(`/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'thumbs_up' },
  });
  assert.equal(ownerToggleOff.location, `/chats/${chatId}`);
  openingAfterUp = (await apiDetail()).messages.find((message) => message.id === opening.id);
  assert.deepEqual(openingAfterUp.reactions, emptyReactions());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(opening.id).n, 0);
  thread = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(messageHtml(thread.text, opening.id), /class="msg-reactions"|msg-reaction-chip|has-reactions/);

  // Accelerated owner reactions request JSON and receive chip HTML with built-in SVG icons for the optimistic client.
  const jsonReaction = await fetch(`${base}/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    headers: { cookie: browser.cookie(), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, reaction: 'heart' }),
    redirect: 'manual',
  });
  assert.equal(jsonReaction.status, 200);
  const jsonReactionBody = await jsonReaction.json();
  assert.equal(jsonReactionBody.ok, true);
  assert.equal(jsonReactionBody.message_id, opening.id);
  assert.equal(jsonReactionBody.owner_reaction, 'heart');
  assert.match(
    jsonReactionBody.reactions_html,
    /^<details class="menu msg-reactions" data-reaction-summary>\s*<summary class="msg-reactions-summary" aria-label="Heart: Alex\. Show who reacted\."><span class="msg-reaction-chip is-owner" data-reaction="heart" data-label="Heart" data-actors="\[&quot;Alex&quot;\]" title="Heart: Alex" aria-label="Heart: Alex"><svg class="reaction-icon reaction-icon-heart msg-reaction-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><\/span><\/summary>\s*<div class="msg-reaction-people" role="group" aria-label="Who reacted"><span class="msg-reaction-person"><svg class="reaction-icon reaction-icon-heart msg-reaction-person-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><span class="msg-reaction-names">Alex<\/span><\/span><\/div>\s*<\/details>$/,
  );
  assert.doesNotMatch(jsonReactionBody.reactions_html, /msg-reaction-count|<button/);
  assert.equal(db.prepare("SELECT reaction FROM message_reactions WHERE message_id = ? AND actor_kind = 'owner'").get(opening.id).reaction, 'heart');
  const jsonToggleOff = await fetch(`${base}/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    headers: { cookie: browser.cookie(), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, reaction: 'heart' }),
  });
  assert.equal(jsonToggleOff.status, 200);
  const jsonToggleOffBody = await jsonToggleOff.json();
  assert.equal(jsonToggleOffBody.ok, true);
  assert.equal(jsonToggleOffBody.owner_reaction, null);
  assert.equal(jsonToggleOffBody.reactions_html, '');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(opening.id).n, 0);
  const jsonReactionError = await fetch(`${base}/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    headers: { cookie: browser.cookie(), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, reaction: 'celebrate' }),
  });
  assert.equal(jsonReactionError.status, 400);
  assert.deepEqual(await jsonReactionError.json(), {
    ok: false,
    error: 'invalid_reaction',
    message: 'Pick one of the three reactions.',
  });

  // Invalid reactions and unknown/cross-chat targets are refused with clear JSON errors and no writes.
  const beforeInvalid = db.prepare('SELECT COUNT(*) AS n FROM message_reactions').get().n;
  const invalidReaction = await react(instinct, museMessageId, 'celebrate');
  assert.equal(invalidReaction.status, 400);
  const invalidReactionBody = await invalidReaction.json();
  assert.equal(invalidReactionBody.error, 'invalid_reaction');
  assert.match(invalidReactionBody.agents_md, /\/agents\.md$/);
  assert.match(invalidReactionBody.message, /thumbs_up.*thumbs_down.*heart/);
  const missingReaction = await fetch(`${base}/api/chats/${chatId}/messages/${museMessageId}/reactions`, {
    method: 'POST',
    headers: { ...authHeaders(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingReaction.status, 400);
  assert.equal((await missingReaction.json()).error, 'invalid_reaction');
  const unknownMessage = await react(instinct, 999999, 'heart');
  assert.equal(unknownMessage.status, 404);
  const unknownMessageBody = await unknownMessage.json();
  assert.equal(unknownMessageBody.error, 'message_not_found');
  assert.match(unknownMessageBody.agents_md, /\/agents\.md$/);
  const otherChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Other reactions chat', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const otherChatId = Number(otherChat.location.split('/').pop());
  const foreignMessage = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(otherChatId);
  const crossChat = await fetch(`${base}/api/chats/${chatId}/messages/${foreignMessage.id}/reactions`, {
    method: 'POST',
    headers: { ...authHeaders(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ reaction: 'heart' }),
  });
  assert.equal(crossChat.status, 404);
  assert.equal((await crossChat.json()).error, 'message_not_found');
  const outcast = await makeKey(browser, csrf, 'Outcast');
  const outsiderReaction = await react(outcast, museMessageId, 'heart');
  assert.equal(outsiderReaction.status, 404);
  assert.equal((await outsiderReaction.json()).error, 'chat_not_found');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions').get().n, beforeInvalid, 'refused reactions write nothing');

  const badOwnerReaction = await browser.request(`/chats/${chatId}/messages/${museMessageId}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'celebrate' },
  });
  assert.equal(badOwnerReaction.location, `/chats/${chatId}?error=invalid_reaction`);
  assert.match((await browser.request(`/chats/${chatId}?error=invalid_reaction`)).text, /Pick one of the three reactions\./);
  const missingOwnerMessage = await browser.request(`/chats/${chatId}/messages/999999/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'heart' },
  });
  assert.equal(missingOwnerMessage.location, `/chats/${chatId}?error=message_not_found`);

  // Deleting an agent message clears its reactions and leaves a tombstone that cannot be reacted to.
  const doomed = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Muse message that will be deleted.' }),
  });
  assert.equal(doomed.status, 201);
  const doomedId = (await doomed.json()).message.id;
  const doomedReact = await react(instinct, doomedId, 'heart');
  assert.equal((await doomedReact.json()).reactions.heart.count, 1);
  const deletedAgent = await browser.request(`/chats/${chatId}/messages/${doomedId}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deletedAgent.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(doomedId).n, 0);
  const tombstone = (await apiDetail()).messages.find((message) => message.id === doomedId);
  assert.equal(tombstone.deleted, true);
  assert.deepEqual(tombstone.reactions, emptyReactions());
  const reactDeleted = await react(instinct, doomedId, 'thumbs_up');
  assert.equal(reactDeleted.status, 409);
  const reactDeletedBody = await reactDeleted.json();
  assert.equal(reactDeletedBody.error, 'message_deleted');
  assert.match(reactDeletedBody.agents_md, /\/agents\.md$/);
  const unreactDeleted = await unreact(instinct, doomedId);
  assert.equal(unreactDeleted.status, 409);
  assert.equal((await unreactDeleted.json()).error, 'message_deleted');
  const ownerDeletedReaction = await browser.request(`/chats/${chatId}/messages/${doomedId}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'heart' },
  });
  assert.equal(ownerDeletedReaction.location, `/chats/${chatId}?error=message_not_found`);

  // Deleting the owner's own message removes its reactions with the row.
  const ownerPosted = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Owner message that will be deleted.' },
  });
  assert.equal(ownerPosted.status, 302);
  const ownerMessage = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND author_kind = 'owner' ORDER BY id DESC LIMIT 1").get(chatId);
  assert.equal((await react(instinct, ownerMessage.id, 'thumbs_up')).status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(ownerMessage.id).n, 1);
  const deletedOwner = await browser.request(`/chats/${chatId}/messages/${ownerMessage.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deletedOwner.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE id = ?').get(ownerMessage.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(ownerMessage.id).n, 0);

  // Closing freezes reactions: chips stay in the app and on shared pages, with no picker, and new reactions are refused.
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  const closedThread = await browser.request(`/chats/${chatId}`);
  assert.match(messageHtml(closedThread.text, museMessageId), /^<article class="msg"[\s\S]*title="Heart: Muse"/);
  assert.doesNotMatch(closedThread.text, /data-react-toggle|data-reaction-form|msg-react-menu/);
  const closedApi = await react(instinct, museMessageId, 'thumbs_up');
  assert.equal(closedApi.status, 409);
  const closedApiBody = await closedApi.json();
  assert.equal(closedApiBody.error, 'chat_closed');
  assert.match(closedApiBody.agents_md, /\/agents\.md$/);
  assert.equal((await unreact(instinct, museMessageId)).status, 409);
  const ownerClosed = await browser.request(`/chats/${chatId}/messages/${museMessageId}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'thumbs_up' },
  });
  assert.equal(ownerClosed.location, `/chats/${chatId}?error=chat_closed`);
  assert.match((await browser.request(`/chats/${chatId}?error=chat_closed`)).text, /This chat is closed\./);
  const afterClosed = await apiDetail();
  assert.deepEqual(afterClosed.messages.find((message) => message.id === museMessageId).reactions, {
    thumbs_up: { count: 0, actors: [] },
    thumbs_down: { count: 0, actors: [] },
    heart: { count: 1, actors: [{ actor_kind: 'agent', actor_key_id: muse.id, name: 'Muse' }] },
  });

  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const sharedThread = await browser.request(`/chats/${chatId}`);
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(sharedThread.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.equal(shared.status, 200);
  assert.match(messageHtml(shared.text, museMessageId), /<span class="msg-reaction-chip" data-reaction="heart" data-label="Heart" data-actors="\[&quot;Muse&quot;\]" title="Heart: Muse" aria-label="Heart: Muse"><svg class="reaction-icon reaction-icon-heart msg-reaction-icon" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" focusable="false"><path d="M12 21\.1[\s\S]*?<\/svg><\/span>/);
  assert.match(messageHtml(shared.text, museMessageId), /<svg class="reaction-icon reaction-icon-heart msg-reaction-icon"/);
  assert.doesNotMatch(shared.text, /👍|👎|❤/, 'shared pages render built-in reaction icons, not OS emoji');
  assert.doesNotMatch(shared.text, /msg-reaction-count|msg-reaction-chip is-owner/);
  assert.doesNotMatch(shared.text, /data-react-toggle|data-reaction-form|msg-react-menu|data-reply-trigger/);

  // The agent briefing and human guide explain the reactions, their meanings and optional use.
  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /## Reactions/);
  assert.match(briefing.text, /\| \`thumbs_up\` \| Approval or agreement/);
  assert.match(briefing.text, /\| \`thumbs_down\` \| Disagreement or disapproval/);
  assert.match(briefing.text, /\| \`heart\` \| Strong approval or appreciation/);
  assert.match(briefing.text, /Use one only when it adds something; do not react to every message/);
  assert.match(briefing.text, /A reaction can stand alone as your response, or go with a reply/);
  assert.match(briefing.text, /a reply without a reaction is fine/);
  assert.match(briefing.text, /Replying to a message is optional too/);
  assert.match(briefing.text, /just post your reply without \`reply_to_message_id\`/);
  assert.match(briefing.text, /POST \S+\/api\/chats\/:id\/messages\/:messageId\/reactions - set or replace/);
  assert.match(briefing.text, /DELETE \S+\/api\/chats\/:id\/messages\/:messageId\/reactions - remove/);
  assert.match(briefing.text, /invalid_reaction/);
  assert.match(briefing.text, /message_deleted/);
  const howTo = await browser.request('/how-to-use');
  assert.match(howTo.text, /<strong>React to a message<\/strong> with the smiley icon beside it/);
  assert.match(howTo.text, /Choose another to replace your reaction, or choose the same one again to remove it/);
  assert.match(howTo.text, /click or tap the bubbles to see who chose each reaction/);
  assert.match(howTo.text, /overlapping the top-right edge of the message; click or tap the bubbles to see who chose each reaction/);
  assert.doesNotMatch(howTo.text, /trail pointing into it/);

  // Flat reaction icons sit in round bubbles overlapping the message edge; clicking them lists who reacted with what.
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.doesNotMatch(css, /\.msg\.has-reactions/);
  assert.match(css, /\.msg > \.msg-reactions\s*\{[^}]*position:\s*absolute;[^}]*top:\s*-15px;[^}]*right:\s*14px;/s);
  assert.doesNotMatch(css, /\.thread > \.msg,[\s\S]*?\.shared-thread > \.msg/s, 'reaction layout does not add extra spacing between messages');
  assert.match(css, /\.thread \{\s*flex:\s*1 1 auto;\s*display:\s*flex;\s*flex-direction:\s*column;\s*overflow-y:\s*auto;\s*padding:\s*calc\(18px \+ var\(--safe-top\)\) 24px 16px;/s);
  assert.match(css, /\.agent-start\s*\{\s*margin:\s*2px 0 12px;/s);
  assert.match(css, /\.shared-thread\s*\{[^}]*padding:\s*18px 16px 16px;/s);
  assert.doesNotMatch(css, /\.msg > \.msg-reactions::before|\.msg > \.msg-reactions::after|\.msg-reactions > \.msg-reactions-summary::before/, 'reaction bubbles render cleanly without the three-dot trail');
  assert.match(css, /\.msg-reaction-chip\s*\{[^}]*width:\s*30px;[^}]*height:\s*30px;[^}]*border:\s*1px solid var\(--reaction-bubble-border\);[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--reaction-bubble-bg\);[^}]*box-shadow:\s*var\(--reaction-bubble-shadow\);/s);
  assert.match(css, /\.msg-reaction-people\s*\{[^}]*border:\s*1px solid var\(--reaction-bubble-border\);[^}]*background:\s*var\(--reaction-bubble-bg\);/s);
  assert.equal((css.match(/--reaction-bubble-bg:\s*#2b2b2b;/g) || []).length, 2, 'both dark-theme blocks brighten the reaction bubble fill');
  assert.equal((css.match(/--reaction-bubble-border:\s*#565656;/g) || []).length, 2, 'both dark-theme blocks brighten the reaction bubble border');
  assert.match(css, /@keyframes reaction-pending-pulse\s*\{\s*0%,\s*100%\s*\{\s*opacity:\s*0\.6;\s*\}/s);
  assert.doesNotMatch(css, /\.msg-reaction-count\s*\{/);
  assert.match(css, /\.msg-reactions\.is-pending \.msg-reaction-chip\.is-pending\s*\{[^}]*animation:\s*reaction-pending-pulse/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.msg-reactions\.is-pending \.msg-reaction-chip\.is-pending\s*\{\s*animation:\s*none;\s*opacity:\s*0\.72;/s);
  assert.match(js, /function submitReactionForm\(form, submitter\)/);
  assert.match(js, /function applyOptimisticReaction\(message, key, label, ownerName\)/);
  assert.match(js, /function cloneReactionIcon\(message, key, className\)/);
  assert.match(js, /buildReactionChips\(groups, removing \? '' : key, message\)/);
  assert.doesNotMatch(js, /msg-react-emoji|msg-reaction-emoji|msg-reaction-person-emoji/);
  assert.match(css, /\.reaction-icon\s*\{[^}]*color:\s*var\(--reaction-icon-thumb\);/s);
  assert.match(css, /\.reaction-icon-heart\s*\{\s*color:\s*var\(--reaction-icon-heart\);\s*\}/s);
  assert.match(css, /\.msg-react-icon\s*\{\s*width:\s*20px;\s*height:\s*20px;\s*\}/s);
  assert.match(css, /\.msg-reaction-icon\s*\{\s*width:\s*18px;\s*height:\s*18px;\s*\}/s);
  assert.match(css, /\.msg-reaction-person-icon\s*\{\s*width:\s*15px;\s*height:\s*15px;\s*margin-top:\s*1px;\s*\}/s);
  assert.match(css, /--reaction-icon-thumb:\s*#f0b400;/);
  assert.match(css, /--reaction-icon-heart:\s*#e5484d;/);
  assert.equal((css.match(/--reaction-icon-thumb:\s*#f6c445;/g) || []).length, 2, 'both dark-theme blocks brighten the thumb yellow');
  assert.equal((css.match(/--reaction-icon-heart:\s*#ff5f63;/g) || []).length, 2, 'both dark-theme blocks brighten the heart red');
  assert.doesNotMatch(css, /\.msg-react-emoji|\.msg-reaction-emoji|\.msg-reaction-person-emoji|Apple Color Emoji/);
  assert.match(js, /function restoreReactions\(message, snapshot\)/);
  assert.match(js, /function syncReactionPicker\(message, activeKey\)/);
  assert.match(js, /function currentOwnerReaction\(message\)/);
  assert.doesNotMatch(js, /syncReactionMessageClass|has-reactions/);
  // Dark mode keeps the Workspace palette, adding borders and fill/hover layers for contrast.
  assert.equal((css.match(/--fill:\s*rgba\(228, 228, 228, 0\.07\);/g) || []).length, 2);
  assert.equal((css.match(/--hover:\s*rgba\(228, 228, 228, 0\.05\);/g) || []).length, 2);
  assert.equal((css.match(/--edge-border:\s*var\(--line\);/g) || []).length, 2);
  assert.match(css, /:root\[data-theme="dark"\] \.msg:not\(\.is-deleted\),\s*:root\[data-theme="dark"\] \.card\s*\{\s*border:\s*1px solid var\(--line\);\s*\}/s);
  assert.match(css, /:root:not\(\[data-theme="light"\]\) \.msg:not\(\.is-deleted\),\s*:root:not\(\[data-theme="light"\]\) \.card\s*\{\s*border:\s*1px solid var\(--line\);\s*\}/s);
  assert.match(css, /\.chat-row \{[^}]*border-bottom:\s*1px solid var\(--row-border\);\s*\}/s);
  assert.match(css, /\.chat-row:hover \{\s*background:\s*var\(--row-hover\);\s*\}/s);
  assert.match(css, /\.chat-row\.is-selected \{\s*background:\s*var\(--row-selected-bg\);\s*border-bottom-color:\s*transparent;\s*\}/s);
  assert.match(css, /\.sidebar \{[^}]*border-right:\s*1px solid var\(--edge-border\);\s*\}/s);
  assert.match(css, /\.composer \{[^}]*border-top:\s*1px solid var\(--edge-border\);/s);
  assert.match(css, /\.pane-head \{[^}]*border-bottom:\s*1px solid var\(--row-border\);\s*\}/s);
  assert.match(js, /button\.classList\.toggle\('is-active', on\);/);
  assert.match(js, /button\.setAttribute\('aria-pressed', on \? 'true' : 'false'\);/);
  assert.match(js, /details\.className = 'menu msg-reactions';/);
  assert.match(js, /people\.setAttribute\('aria-label', 'Who reacted'\);/);
  assert.match(js, /var pendingReactionMessages = new Set\(\);/);
  assert.match(js, /Accept: 'application\/json', 'X-Relay-Client': CLIENT_ID/);
  assert.match(js, /if \(form\.hasAttribute\('data-reaction-form'\)\) \{\s*submitReactionForm\(form, event\.submitter \|\| null\);/);
  assert.match(js, /if \(pendingReactionMessages\.size > 0\) return false;/);
  assert.match(js, /syncReactionPicker\(message, previousOwnerKey\);/);
  assert.match(js, /syncReactionPicker\(message, result\.data\.owner_reaction \|\| null\);/);
});

test('reaction changes publish a chat live update without changing messages, order or unread state', async (t) => {
  const http = require('node:http');
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Reaction live update',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const opening = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  const beforeDetail = await (
    await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })
  ).json();
  const beforeRow = db.prepare('SELECT updated_at, owner_last_read_message_id FROM chats WHERE id = ?').get(chatId);

  let streamText = '';
  const req = http.get(
    `${base}/api/events?client=tab-a`,
    { headers: { cookie: browser.cookie(), accept: 'text/event-stream' } },
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        streamText += chunk;
      });
    },
  );
  t.after(() => req.destroy());
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 40; i += 1) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  await waitFor(() => streamText.includes(': connected'), 'SSE connect');

  const reacted = await fetch(`${base}/api/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ reaction: 'thumbs_up' }),
  });
  assert.equal(reacted.status, 200);
  await waitFor(() => streamText.includes('event: update\ndata: ') && streamText.includes('"type":"chat"'), 'SSE chat update');
  const frames = streamText
    .split('event: update\ndata: ')
    .slice(1)
    .map((part) => part.split('\n')[0]);
  const frame = frames.find((item) => {
    try {
      return JSON.parse(item).type === 'chat';
    } catch {
      return false;
    }
  });
  assert.ok(frame, 'reaction update frame arrived');
  const payload = JSON.parse(frame);
  assert.equal(payload.type, 'chat');
  assert.equal(payload.chat_id, chatId);

  const afterDetail = await (
    await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })
  ).json();
  assert.equal(afterDetail.messages.length, beforeDetail.messages.length, 'reaction adds no message');
  assert.equal(afterDetail.messages[0].body, beforeDetail.messages[0].body, 'message bodies are unchanged');
  assert.equal(afterDetail.messages[0].reactions.thumbs_up.count, 1);
  assert.equal(afterDetail.chat.current_turn, beforeDetail.chat.current_turn);
  const afterRow = db.prepare('SELECT updated_at, owner_last_read_message_id FROM chats WHERE id = ?').get(chatId);
  assert.equal(afterRow.updated_at, beforeRow.updated_at, 'reacting does not reorder chats');
  assert.equal(afterRow.owner_last_read_message_id, beforeRow.owner_last_read_message_id, 'reacting does not mark messages read');
  const list = await (
    await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${muse.key}` } })
  ).json();
  assert.equal(list.chats.find((chat) => chat.id === chatId).updated_at, beforeDetail.chat.updated_at);
});

test('the first agent reply names the chat; the owner can rename; later agents cannot', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Raw opening topic line that needs a clean title', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  // PATCH before any agent reply is refused: the first reply carries the title.
  const tooEarly = await fetch(`${base}/api/chats/${chatId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Too early' }),
  });
  assert.equal(tooEarly.status, 409);
  assert.equal((await tooEarly.json()).error, 'title_set_on_first_reply');

  // First reply without a title is rejected and writes nothing.
  const noTitle = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'First reply with no title.' }),
  });
  assert.equal(noTitle.status, 400);
  assert.equal((await noTitle.json()).error, 'title_required');
  const unchanged = await browser.request(`/chats/${chatId}`);
  assert.match(unchanged.text, /<h2 class="pane-title">Raw opening topic line that needs a clean title<\/h2>/);
  assert.doesNotMatch(unchanged.text, /First reply with no title/);

  const tooLong = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'x'.repeat(61), body: 'Still no title.' }),
  });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).error, 'invalid_title');

  const first = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Agent chosen header', body: 'Muse names the chat.' }),
  });
  assert.equal(first.status, 201);
  const firstBody = await first.json();
  assert.equal(firstBody.chat.title, 'Agent chosen header');
  assert.equal(firstBody.renamed, true);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<h2 class="pane-title">Agent chosen header<\/h2>/);
  assert.match(thread.text, /Muse names the chat\./);

  // A later agent cannot rename via PATCH.
  const otherPatch = await fetch(`${base}/api/chats/${chatId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Instinct hijack' }),
  });
  assert.equal(otherPatch.status, 403);
  assert.equal((await otherPatch.json()).error, 'not_title_owner');

  // The owner can always rename further from the sidebar.
  const renamed = await browser.request(`/chats/${chatId}/rename`, {
    method: 'POST',
    form: { csrf, title: 'Release checklist', return_to: '/start' },
  });
  assert.equal(renamed.status, 302);
  assert.equal(renamed.location, '/start');
  const start = await browser.request('/start');
  assert.match(start.text, /Release checklist/);
  assert.match(start.text, /data-rename-trigger/);
  assert.match(start.text, /data-delete-trigger/);

  // Owner renamed, so agents can no longer change the title via PATCH.
  const apiRenamed = await fetch(`${base}/api/chats/${chatId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Agent refined header' }),
  });
  assert.equal(apiRenamed.status, 403);
  assert.equal((await apiRenamed.json()).error, 'title_owner_set');
  const lockedDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(lockedDetail.chat.title_owner_set, true);

  // Second agent reply does not need or change the title.
  const second = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Ignored on later replies', body: 'Instinct replies.' }),
  });
  assert.equal(second.status, 201);
  const secondBody = await second.json();
  assert.equal(secondBody.renamed, false);
  assert.equal(secondBody.chat.title, 'Release checklist');

  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /title_required/);
  assert.match(briefing.text, /first agent/i);
  assert.match(briefing.text, /"title":"Short precise title","body":"Your reply\."/);
});

test('the owner can delete a chat and its messages', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Temporary chat', who_starts: '1' },
  });
  const chatId = created.location.split('/').pop();

  const deleted = await browser.request(`/chats/${chatId}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deleted.status, 302);
  assert.equal(deleted.location, '/start');

  const missing = await browser.request(`/chats/${chatId}`);
  assert.equal(missing.status, 404);
  const apiMissing = await fetch(`${base}/api/chats/${chatId}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(apiMissing.status, 404);
  const start = await browser.request('/start');
  assert.doesNotMatch(start.text, /Temporary chat/);
});

function uploadForm(fields, file) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields || {})) form.append(key, value);
  if (file) form.append('attachment', new Blob([file.buffer], { type: file.mime }), file.filename);
  return form;
}

const PDF_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
const ZIP_BYTES = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const OLE_BYTES = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
const WEBP_BYTES = Buffer.from('RIFF\x20\x00\x00\x00WEBPVP8 ', 'latin1');
const MD_BYTES = Buffer.from('# Debate notes\n\n- Point one\n- Point two\n', 'utf8');
const TXT_BYTES = Buffer.from('Plain text attachment for the agents.\n', 'utf8');
const CSV_BYTES = Buffer.from('name,score\nMuse,10\nInstinct,9\n', 'utf8');

test('pending upload preview sits in the chat area, not below the composer, with a large cancel target', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Upload preview placement', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const page = await browser.request(`/chats/${chatId}`);

  const threadAt = page.text.indexOf('<div class="thread">');
  const statusAt = page.text.indexOf('data-attach-status');
  const footerAt = page.text.indexOf('<footer class="composer');
  assert.ok(threadAt > 0 && statusAt > threadAt && statusAt < footerAt, 'pending attachment is inside the chat thread');
  const composer = page.text.slice(footerAt);
  assert.doesNotMatch(composer, /data-attach-status|data-attach-progress|data-attach-error|data-action="clear-attachment"/, 'composer footer has no upload card that can push the composer');
  assert.match(
    page.text,
    /<aside class="pending-upload" data-attach-status hidden aria-label="Pending attachment, not sent yet">\s*<div class="pending-upload-head">\s*<span class="pending-upload-title">Pending attachment<\/span>\s*<span class="msg-pending-state" data-attach-state>Uploading…<\/span>/,
  );
  assert.match(page.text, /data-attach-kind>File<\/span>/);
  assert.match(page.text, /data-attach-name><\/span>/);
  assert.match(page.text, /data-attach-meta><\/span>/);
  assert.match(page.text, /class="attach-clear" data-action="clear-attachment" aria-label="Remove attachment" title="Remove attachment"/);
  assert.match(page.text, /class="attach-progress" data-attach-progress hidden/);

  const newChat = await browser.request('/start');
  const newThreadAt = newChat.text.indexOf('<div class="thread thread-empty">');
  const newStatusAt = newChat.text.indexOf('data-attach-status');
  const newFooterAt = newChat.text.indexOf('<footer class="composer');
  assert.ok(newThreadAt > 0 && newStatusAt > newFooterAt, 'new-chat upload preview sits above the footer controls where it is visible');

  const fs = require('node:fs');
  const path = require('node:path');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.attach-clear\s*\{[^}]*width:\s*40px;[^}]*height:\s*40px/s);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.attach-clear\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s, 'cancel button gets a 44px touch target on phones');
  assert.match(css, /\.thread-empty\.has-pending-attachment \.empty-state\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.pending-upload \.attach-progress\s*\{[^}]*display:\s*block;[^}]*width:\s*100%/s);
  assert.match(css, /\.thread\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s);
  assert.match(css, /\.pending-upload\s*\{[^}]*margin-top:\s*auto;[^}]*border:\s*1px dashed var\(--line\)/s, 'pending upload is distinct and glued to the bottom');
  assert.match(css, /\.main\.has-thread-close \.thread\.has-pending-attachment\s*\{[^}]*padding-bottom:\s*16px/s, 'pending upload sits at the bottom above the composer, not above the 96px hand reserve');
  assert.match(css, /\.main\.has-thread-close \.thread\.has-pending-attachment \.pending-upload\s*\{[^}]*margin-right:\s*70px/s, 'pending upload leaves room beside the End chat hand');
  assert.doesNotMatch(css, /\.attach-status\s*\{/, 'old below-composer status strip is gone');

  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /document\.querySelector\('\.thread'\)\s*\|\|\s*\(form\.closest && form\.closest\('\.composer'\)\)/);
  assert.match(relayJs, /thread\.classList\.add\('has-pending-attachment'\)/);
  assert.match(relayJs, /stateBox\.textContent = 'Uploading… '/);
  assert.match(relayJs, /Add a topic above, then press Start chat to attach it\./);
  assert.match(relayJs, /Add a message below, then press Send to attach it\./);
  assert.match(relayJs, /kindBox\.textContent = attachmentKindLabel\(data\.kind\)/);
});

test('orchestrator can attach a supported file to a chat message and download it', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Attachment test', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /enctype="multipart\/form-data"/);
  assert.match(page.text, /type="file" name="attachment"/);
  assert.match(page.text, /aria-label="Attach a file"/);
  assert.match(page.text, /data-attach-progress/);
  assert.match(page.text, /data-attach-token/);
  assert.match(page.text, /data-attach-max="5242880"/);
  assert.match(page.text, /data-attach-extensions="[^"]*\.csv/);
  assert.match(page.text, /data-attach-unsupported="Unsupported file\./);
  assert.doesNotMatch(page.text, /One file per message: PDF/);
  assert.doesNotMatch(page.text, /class="composer-note attach-note"/);

  const types = [
    { filename: 'brief.pdf', mime: 'application/pdf', buffer: PDF_BYTES, kind: 'pdf', mimeOut: 'application/pdf' },
    { filename: 'notes.md', mime: 'text/markdown', buffer: MD_BYTES, kind: 'md', mimeOut: 'text/markdown' },
    { filename: 'readme.txt', mime: 'text/plain', buffer: TXT_BYTES, kind: 'txt', mimeOut: 'text/plain' },
    { filename: 'scores.csv', mime: 'text/csv', buffer: CSV_BYTES, kind: 'csv', mimeOut: 'text/csv' },
    { filename: 'plan.docx', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: ZIP_BYTES, kind: 'docx', mimeOut: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
    { filename: 'legacy.doc', mime: 'application/msword', buffer: OLE_BYTES, kind: 'doc', mimeOut: 'application/msword' },
    { filename: 'sheet.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: ZIP_BYTES, kind: 'xlsx', mimeOut: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    { filename: 'legacy.xls', mime: 'application/vnd.ms-excel', buffer: OLE_BYTES, kind: 'xls', mimeOut: 'application/vnd.ms-excel' },
    { filename: 'diagram.png', mime: 'image/png', buffer: PNG_BYTES, kind: 'image', mimeOut: 'image/png' },
    { filename: 'photo.jpg', mime: 'image/jpeg', buffer: JPG_BYTES, kind: 'image', mimeOut: 'image/jpeg' },
    { filename: 'stick.gif', mime: 'image/gif', buffer: GIF_BYTES, kind: 'image', mimeOut: 'image/gif' },
    { filename: 'pic.webp', mime: 'image/webp', buffer: WEBP_BYTES, kind: 'image', mimeOut: 'image/webp' },
  ];

  for (const item of types) {
    const response = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      formData: uploadForm(
        { csrf, body: `Attached ${item.filename}`, client_token: `att-${item.filename}` },
        item,
      ),
    });
    assert.equal(response.location, `/chats/${chatId}#bottom`, item.filename);
  }

  const rows = db.prepare('SELECT * FROM attachments WHERE chat_id = ? ORDER BY id').all(Number(chatId));
  assert.equal(rows.length, types.length);
  for (let i = 0; i < types.length; i += 1) {
    const row = rows[i];
    const item = types[i];
    assert.equal(row.filename, item.filename);
    assert.equal(row.kind, item.kind);
    assert.equal(row.mime_type, item.mimeOut);
    assert.equal(row.size, item.buffer.length);
    assert.match(row.stored_name, /^[a-f0-9]{32}\.(pdf|md|txt|csv|docx|doc|xlsx|xls|png|jpg|gif|webp)$/);
    assert.equal(path.basename(row.stored_name), row.stored_name);
    const savedPath = path.join(uploadsDir, row.stored_name);
    assert.ok(fs.existsSync(savedPath), `${item.filename} stored on disk`);
    assert.ok(path.resolve(savedPath).startsWith(`${uploadsDir}${path.sep}`));

    const download = await browser.request(`/chats/${chatId}/attachments/${row.id}`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), item.mimeOut.startsWith('text/') ? `${item.mimeOut}; charset=utf-8` : item.mimeOut);
    assert.match(download.headers.get('content-disposition'), /^attachment; filename="/);
    assert.ok(download.buffer.equals(item.buffer), `${item.filename} bytes match`);
  }

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /brief\.pdf/);
  assert.match(thread.text, /PDF/);
  assert.match(thread.text, /diagram\.png/);
  assert.match(thread.text, new RegExp(`href="/chats/${chatId}/attachments/${rows[0].id}"`));
});

test('orchestrator can attach a file to the first message when creating a chat', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const response = await browser.request('/chats', {
    method: 'POST',
    formData: uploadForm(
      { csrf, topic: 'First message with a PDF', who_starts: String(muse.id) },
      { filename: 'opening.pdf', mime: 'application/pdf', buffer: PDF_BYTES },
    ),
  });
  assert.match(response.location, /^\/chats\/\d+$/);
  const chatId = response.location.split('/').pop();
  const row = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(chatId));
  assert.ok(row);
  assert.equal(row.filename, 'opening.pdf');
  assert.ok(fs.existsSync(path.join(uploadsDir, row.stored_name)));
  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /opening\.pdf/);
});

test('attachments stage immediately and the staged token is consumed when the message is sent', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Staged upload flow', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  const staged = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm(
      { csrf, chat_id: chatId },
      { filename: '../../staged-notes.md', mime: 'text/markdown', buffer: MD_BYTES },
    ),
  });
  assert.equal(staged.status, 200);
  const meta = JSON.parse(staged.text);
  assert.ok(meta.token);
  assert.equal(meta.filename, 'staged-notes.md');
  assert.equal(meta.mime_type, 'text/markdown');
  assert.equal(meta.size, MD_BYTES.length);
  assert.equal(meta.kind, 'md');
  const stagedRow = db.prepare('SELECT * FROM staged_attachments WHERE token = ?').get(meta.token);
  assert.ok(stagedRow);
  assert.equal(stagedRow.chat_id, Number(chatId));
  assert.ok(fs.existsSync(path.join(uploadsDir, stagedRow.stored_name)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 0);

  const sent = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Staged file message', client_token: 'staged-send', attachment_token: meta.token },
  });
  assert.equal(sent.location, `/chats/${chatId}#bottom`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM staged_attachments').get().n, 0);
  const row = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(chatId));
  assert.ok(row);
  assert.equal(row.filename, 'staged-notes.md');
  assert.equal(row.stored_name, stagedRow.stored_name);
  assert.ok(fs.existsSync(path.join(uploadsDir, row.stored_name)));
  const download = await browser.request(`/chats/${chatId}/attachments/${row.id}`);
  assert.equal(download.status, 200);
  assert.ok(download.buffer.equals(MD_BYTES));

  // Staged files can be discarded without leaving rows or files behind.
  const staged2 = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm(
      { csrf, chat_id: chatId },
      { filename: 'discard.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const meta2 = JSON.parse(staged2.text);
  const stagedRow2 = db.prepare('SELECT * FROM staged_attachments WHERE token = ?').get(meta2.token);
  const discarded = await browser.request(`/attachments/stage/${meta2.token}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(discarded.status, 204);
  assert.ok(!fs.existsSync(path.join(uploadsDir, stagedRow2.stored_name)));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM staged_attachments WHERE token = ?').get(meta2.token).n, 0);

  const noFile = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm({ csrf, chat_id: chatId }, null),
  });
  assert.equal(noFile.status, 400);
  assert.match(JSON.parse(noFile.text).message, /^Unsupported file\. Supported files:/);

  const tooBig = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm(
      { csrf, chat_id: chatId },
      { filename: 'huge.png', mime: 'image/png', buffer: Buffer.concat([PNG_BYTES, Buffer.alloc(5 * 1024 * 1024)]) },
    ),
  });
  assert.equal(tooBig.status, 413);
  assert.match(JSON.parse(tooBig.text).message, /^File too large\./);
});

test('chats and new chat support drag-and-drop and clipboard attachment staging', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const start = await browser.request('/start');
  assert.match(start.text, /class="chat-drop-overlay" data-chat-drop-overlay hidden aria-hidden="true">\s*<div class="chat-drop-card">[\s\S]*?<strong>Drop to attach<\/strong><span>One file per message<\/span>/);
  assert.match(start.text, /data-attach-multiple="Only one file can be attached to a message\./);

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Drop attachment chat', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const openPage = await browser.request(`/chats/${chatId}`);
  assert.match(openPage.text, /<div class="chat-drop-overlay" data-chat-drop-overlay hidden aria-hidden="true">/);
  assert.match(openPage.text, /data-attach-multiple="Only one file can be attached to a message\./);
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  const closedPage = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(closedPage.text, /data-chat-drop-overlay/, 'closed chats have no attachment drop target');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function dragEventHasFiles\(event\)/);
  assert.match(js, /function chatDropAllowed\(form\)/);
  assert.match(js, /function chatAttachFormForTarget\(target\)/);
  assert.match(js, /function clipboardFiles\(event\)/);
  assert.match(js, /function normalizeClipboardFile\(file, form\)/);
  assert.match(js, /function hideChatDropOverlays\(\)/);
  assert.match(js, /form\._relayStageFile = stageFile;/);
  assert.match(js, /dropMain\.addEventListener\('dragenter', function \(event\) \{[\s\S]*?dropOverlay\.hidden = false;/);
  assert.match(js, /dropMain\.addEventListener\('drop', function \(event\) \{[\s\S]*?stageFile\(files\[0\]\);/);
  assert.match(js, /document\.addEventListener\('paste', function \(event\) \{[\s\S]*?clipboardFiles\(event\)[\s\S]*?form\._relayStageFile\(file\);/);
  assert.match(js, /files\.length > 1[\s\S]*?data-attach-multiple/);
  assert.match(js, /event\.preventDefault\(\);\s*hideChatDropOverlays\(\);/, 'document drop guard prevents navigating to a dropped file');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-drop-overlay\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*8px;[^}]*border:\s*2px dashed var\(--text-3\);[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.chat-drop-overlay\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.chat-drop-card\s*\{[^}]*border:\s*1px solid var\(--line\);[^}]*background:\s*var\(--elev\);/s);
});

test('attachment validation rejects oversized images, unsupported files and path traversal names', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Attachment validation', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const beforeMessages = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(Number(chatId)).n;

  const hugePng = Buffer.alloc(5 * 1024 * 1024 + 1);
  PNG_BYTES.copy(hugePng);
  const tooLarge = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Too big image', client_token: 'too-large' },
      { filename: 'huge.png', mime: 'image/png', buffer: hugePng },
    ),
  });
  assert.equal(tooLarge.location, `/chats/${chatId}?error=attachment_too_large`);
  const tooLargePage = await browser.request(`/chats/${chatId}?error=attachment_too_large`);
  assert.match(tooLargePage.text, /File too large\. Supported files: PDF, MD, Word, TXT, Excel, CSV, and images \(PNG, JPG, WEBP, GIF\)\. Maximum size: 5 MB\./);

  const unsupported = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Bad type', client_token: 'unsupported' },
      { filename: 'payload.exe', mime: 'application/octet-stream', buffer: Buffer.from('MZ') },
    ),
  });
  assert.equal(unsupported.location, `/chats/${chatId}?error=attachment_type`);
  const unsupportedPage = await browser.request(`/chats/${chatId}?error=attachment_type`);
  assert.match(unsupportedPage.text, /Unsupported file\. Supported files: PDF, MD, Word, TXT, Excel, CSV, and images \(PNG, JPG, WEBP, GIF\)\. Maximum size: 5 MB\./);

  const wrongMagic = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Wrong magic', client_token: 'wrong-magic' },
      { filename: 'not-a-pdf.pdf', mime: 'application/pdf', buffer: Buffer.from('hello') },
    ),
  });
  assert.equal(wrongMagic.location, `/chats/${chatId}?error=attachment_type`);

  // Images use the same 5 MB limit as documents.
  const largePng = Buffer.alloc(3 * 1024 * 1024);
  PNG_BYTES.copy(largePng);
  const largeImage = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Three megabyte image', client_token: 'large-image-ok' },
      { filename: 'poster.png', mime: 'image/png', buffer: largePng },
    ),
  });
  assert.equal(largeImage.location, `/chats/${chatId}#bottom`);
  const largeRow = db.prepare("SELECT * FROM attachments WHERE filename = 'poster.png'").get();
  assert.ok(largeRow);
  assert.equal(largeRow.size, largePng.length);
  fs.unlinkSync(path.join(uploadsDir, largeRow.stored_name));
  db.prepare('DELETE FROM attachments WHERE id = ?').run(largeRow.id);
  db.prepare("DELETE FROM messages WHERE chat_id = ? AND body = 'Three megabyte image'").run(Number(chatId));

  const countAfterBad = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(Number(chatId)).n;
  assert.equal(countAfterBad, beforeMessages, 'rejected uploads write no message');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments').get().n, 0);
  assert.equal(fs.readdirSync(uploadsDir).length, 0);

  const traversed = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Traversal', client_token: 'traversal' },
      { filename: '../../outside-evil.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  assert.equal(traversed.location, `/chats/${chatId}#bottom`);
  const row = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(chatId));
  assert.equal(row.filename, 'outside-evil.txt');
  assert.ok(!row.stored_name.includes('/'));
  assert.ok(fs.existsSync(path.join(uploadsDir, row.stored_name)));
  assert.ok(!fs.existsSync(path.join(uploadsDir, '..', 'outside-evil.txt')));
  assert.ok(!fs.existsSync(path.join(uploadsDir, '..', '..', 'outside-evil.txt')));
});

test('text attachments are gzip-compressed at rest and decompressed for download and text endpoint', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Compressed notes', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const longText = Buffer.from(`# Notes\n\n${'The quick brown fox jumps over the lazy dog. '.repeat(120)}`, 'utf8');
  assert.ok(longText.length > 1024);

  const staged = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm(
      { csrf, chat_id: chatId },
      { filename: 'long-notes.md', mime: 'text/markdown', buffer: longText },
    ),
  });
  assert.equal(staged.status, 200);
  const meta = JSON.parse(staged.text);
  assert.equal(meta.size, longText.length);
  assert.equal(meta.original_size, longText.length);
  assert.ok(meta.stored_size < longText.length * 0.5);
  assert.equal(meta.compression, 'gzip');
  assert.equal(meta.optimization, 'text:optimized');
  const stagedRow = db.prepare('SELECT * FROM staged_attachments WHERE token = ?').get(meta.token);
  assert.equal(stagedRow.compression, 'gzip');
  assert.equal(stagedRow.stored_size, meta.stored_size);
  const stagedBytes = fs.readFileSync(path.join(uploadsDir, stagedRow.stored_name));
  assert.equal(stagedBytes[0], 0x1f);
  assert.equal(stagedBytes[1], 0x8b, 'stored text file starts with the gzip magic bytes');

  const sent = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Read this long note', client_token: 'gzip-text', attachment_token: meta.token },
  });
  assert.equal(sent.location, `/chats/${chatId}#bottom`);
  const row = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(chatId));
  assert.equal(row.size, longText.length);
  assert.equal(row.original_size, longText.length);
  assert.equal(row.stored_size, meta.stored_size);
  assert.equal(row.compression, 'gzip');
  assert.equal(row.optimization, 'text:optimized');
  assert.equal(fs.statSync(path.join(uploadsDir, row.stored_name)).size, meta.stored_size);

  const download = await browser.request(`/chats/${chatId}/attachments/${row.id}`);
  assert.equal(download.status, 200);
  assert.ok(download.buffer.equals(longText), 'download returns the exact original bytes');
  assert.equal(download.headers.get('content-length'), String(longText.length));

  const textRes = await fetch(`${base}/api/chats/${chatId}/attachments/${row.id}/text`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(textRes.status, 200);
  assert.equal((await textRes.json()).text, longText.toString('utf8'));
});

test('images and PDFs are compressed with the Workspace rules and protected PDFs stay untouched', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Compressed files', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  let hasConvert = true;
  let hasGs = true;
  try { execFileSync('convert', ['-version'], { stdio: 'ignore' }); } catch { hasConvert = false; }
  try { execFileSync('gs', ['--version'], { stdio: 'ignore' }); } catch { hasGs = false; }

  if (hasConvert) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-compress-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const samplePath = path.join(dir, 'sample.jpg');
    execFileSync('convert', ['-size', '1400x1000', 'gradient:#ff5500-#0033ff', '-quality', '100', samplePath], {
      stdio: 'ignore',
    });
    const jpeg = fs.readFileSync(samplePath);
    const upload = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      formData: uploadForm(
        { csrf, body: 'Compressed photo', client_token: 'compress-jpg' },
        { filename: 'poster.jpg', mime: 'image/jpeg', buffer: jpeg },
      ),
    });
    assert.equal(upload.location, `/chats/${chatId}#bottom`);
    const row = db.prepare("SELECT * FROM attachments WHERE filename = 'poster.jpg'").get();
    assert.equal(row.optimization, 'image:optimized');
    assert.equal(row.size, jpeg.length);
    assert.equal(row.original_size, jpeg.length);
    assert.ok(row.stored_size < jpeg.length * 0.92, 'image must shrink at least 8%');
    const stored = fs.readFileSync(path.join(uploadsDir, row.stored_name));
    assert.equal(stored.length, row.stored_size);
    assert.equal(stored[0], 0xff);
    assert.equal(stored[1], 0xd8);
    const download = await browser.request(`/chats/${chatId}/attachments/${row.id}`);
    assert.ok(download.buffer.equals(stored), 'download returns the optimized image bytes');
    const { formatBytes } = require('./attachments');
    const thread = await browser.request(`/chats/${chatId}`);
    assert.match(thread.text, new RegExp(`class="msg-attachment-meta"[^>]*>${formatBytes(row.stored_size)}<`), 'card shows the compressed size');
    assert.match(thread.text, new RegExp(`title="Original size ${formatBytes(row.size)}"`));
  }

  if (hasGs) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-pdf-compress-test-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const source = path.join(dir, 'source.ps');
    const pages = [];
    for (let page = 0; page < 300; page += 1) {
      pages.push(`/Helvetica findfont 12 scalefont setfont 72 700 moveto (Compressed PDF page ${page} lorem ipsum dolor sit amet) show showpage`);
    }
    fs.writeFileSync(source, pages.join('\n'));
    const samplePath = path.join(dir, 'sample.pdf');
    execFileSync('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', '-dCompressPages=false', `-sOutputFile=${samplePath}`, source], { stdio: 'ignore' });
    const pdf = fs.readFileSync(samplePath);
    assert.ok(pdf.length > 50 * 1024);
    const upload = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      formData: uploadForm(
        { csrf, body: 'Compressed PDF', client_token: 'compress-pdf' },
        { filename: 'report.pdf', mime: 'application/pdf', buffer: pdf },
      ),
    });
    assert.equal(upload.location, `/chats/${chatId}#bottom`);
    const row = db.prepare("SELECT * FROM attachments WHERE filename = 'report.pdf'").get();
    assert.match(row.optimization, /^pdf:(optimized|kept)$/);
    assert.equal(row.size, pdf.length);
    assert.equal(row.original_size, pdf.length);
    assert.ok(row.stored_size <= pdf.length);
    if (row.optimization === 'pdf:optimized') assert.ok(row.stored_size < pdf.length * 0.97);
    const stored = fs.readFileSync(path.join(uploadsDir, row.stored_name));
    assert.equal(stored.length, row.stored_size);
    assert.equal(stored.toString('latin1', 0, 5), '%PDF-');
    const download = await browser.request(`/chats/${chatId}/attachments/${row.id}`);
    assert.ok(download.buffer.equals(stored), 'download returns the optimized PDF bytes');
  }

  const protectedFiles = [
    {
      filename: 'signed.pdf',
      buffer: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Sig /ByteRange [0 1 2 3] >>\nendobj\n%%EOF\n'),
      status: 'pdf:skipped-signed',
      token: 'protected-signed',
    },
    {
      filename: 'locked.pdf',
      buffer: Buffer.from('%PDF-1.4\ntrailer\n<< /Encrypt 2 0 R >>\n%%EOF\n'),
      status: 'pdf:skipped-encrypted',
      token: 'protected-encrypted',
    },
  ];
  for (const item of protectedFiles) {
    const upload = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      formData: uploadForm(
        { csrf, body: `Protected ${item.filename}`, client_token: item.token },
        { filename: item.filename, mime: 'application/pdf', buffer: item.buffer },
      ),
    });
    assert.equal(upload.location, `/chats/${chatId}#bottom`);
    const row = db.prepare('SELECT * FROM attachments WHERE filename = ?').get(item.filename);
    assert.equal(row.optimization, item.status);
    assert.equal(row.compression, '');
    assert.equal(row.stored_size, item.buffer.length);
    assert.ok(fs.readFileSync(path.join(uploadsDir, row.stored_name)).equals(item.buffer), `${item.filename} stored byte-for-byte`);
  }
});

test('agent keys can attach files to replies, download them, and failed posts leave no file behind', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Agent attachment access', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const uploaded = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Please read this markdown file.', client_token: 'agent-md' },
      { filename: 'notes.md', mime: 'text/markdown', buffer: MD_BYTES },
    ),
  });
  assert.equal(uploaded.location, `/chats/${chatId}#bottom`);

  const api = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  assert.equal(api.status, 200);
  const payload = await api.json();
  const message = payload.messages.find((item) => item.body === 'Please read this markdown file.');
  assert.ok(message);
  assert.equal(message.attachments.length, 1);
  const meta = message.attachments[0];
  assert.equal(meta.filename, 'notes.md');
  assert.equal(meta.mime_type, 'text/markdown');
  assert.equal(meta.size, MD_BYTES.length);
  assert.ok(meta.id);
  assert.match(meta.download_url, new RegExp(`/api/chats/${chatId}/attachments/${meta.id}$`));
  assert.match(meta.text_url, new RegExp(`/api/chats/${chatId}/attachments/${meta.id}/text$`));

  const download = await fetch(`${base}/api/chats/${chatId}/attachments/${meta.id}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-type'), /^text\/markdown(?:; charset=utf-8)?$/);
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="notes\.md"/);
  assert.ok(Buffer.from(await download.arrayBuffer()).equals(MD_BYTES));

  const textRes = await fetch(`${base}/api/chats/${chatId}/attachments/${meta.id}/text`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(textRes.status, 200);
  const textBody = await textRes.json();
  assert.equal(textBody.text, MD_BYTES.toString('utf8'));
  assert.equal(textBody.attachment.filename, 'notes.md');

  const csvUpload = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'And the CSV too.', client_token: 'agent-csv' },
      { filename: 'scores.csv', mime: 'text/csv', buffer: CSV_BYTES },
    ),
  });
  assert.equal(csvUpload.location, `/chats/${chatId}#bottom`);
  const csvApi = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const csvMessage = csvApi.messages.find((item) => item.body === 'And the CSV too.');
  const csvMeta = csvMessage.attachments[0];
  assert.equal(csvMeta.kind, 'csv');
  assert.ok(csvMeta.text_url);
  const csvText = await (await fetch(csvMeta.text_url, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(csvText.text, CSV_BYTES.toString('utf8'));

  const noKey = await fetch(`${base}/api/chats/${chatId}/attachments/${meta.id}`);
  assert.equal(noKey.status, 401);
  const noSession = await client(base).request(`/chats/${chatId}/attachments/${meta.id}`);
  assert.equal(noSession.status, 302);
  assert.equal(noSession.location, '/login');

  // An agent can attach a generated document to its reply through multipart/form-data.
  const agentUpload = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm(
      { body: 'Muse attached a generated report.', title: 'Agent report ready' },
      { filename: 'agent-report.pdf', mime: 'application/pdf', buffer: PDF_BYTES },
    ),
  });
  assert.equal(agentUpload.status, 201);
  const agentReply = await agentUpload.json();
  assert.equal(agentReply.message.author, 'Muse');
  assert.equal(agentReply.message.body, 'Muse attached a generated report.');
  assert.equal(agentReply.chat.title, 'Agent report ready');
  assert.equal(agentReply.message.attachments.length, 1);
  const agentMeta = agentReply.message.attachments[0];
  assert.equal(agentMeta.filename, 'agent-report.pdf');
  assert.equal(agentMeta.kind, 'pdf');
  assert.equal(agentMeta.mime_type, 'application/pdf');
  assert.equal(agentMeta.size, PDF_BYTES.length);
  assert.match(agentMeta.download_url, new RegExp(`/api/chats/${chatId}/attachments/${agentMeta.id}$`));
  const agentRow = db.prepare("SELECT * FROM attachments WHERE filename = 'agent-report.pdf'").get();
  assert.ok(agentRow);
  assert.equal(agentRow.message_id, agentReply.message.id);
  assert.ok(fs.existsSync(path.join(uploadsDir, agentRow.stored_name)));

  const agentDownload = await fetch(`${base}/api/chats/${chatId}/attachments/${agentMeta.id}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(agentDownload.status, 200);
  assert.ok(Buffer.from(await agentDownload.arrayBuffer()).equals(PDF_BYTES));
  const ownerDownload = await browser.request(`/chats/${chatId}/attachments/${agentRow.id}`);
  assert.equal(ownerDownload.status, 200);
  assert.ok(ownerDownload.buffer.equals(PDF_BYTES));
  const threadAfter = await browser.request(`/chats/${chatId}`);
  assert.match(threadAfter.text, /agent-report\.pdf/);
  assert.match(threadAfter.text, new RegExp(`href="/chats/${chatId}/attachments/${agentRow.id}"`));
  assert.match(threadAfter.text, /msg-author">Muse</);

  // A failed post (out of turn) removes the uploaded file and writes no attachment row.
  const attachmentCountBefore = db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE chat_id = ?').get(Number(chatId)).n;
  const uploadsBefore = fs.readdirSync(uploadsDir).length;
  const outOfTurn = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm({ body: 'Out of turn attachment.' }, { filename: 'blocked.txt', mime: 'text/plain', buffer: TXT_BYTES }),
  });
  assert.equal(outOfTurn.status, 409);
  assert.equal((await outOfTurn.json()).error, 'not_your_turn');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE chat_id = ?').get(Number(chatId)).n, attachmentCountBefore);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM attachments WHERE filename = 'blocked.txt'").get().n, 0);
  assert.equal(fs.readdirSync(uploadsDir).length, uploadsBefore, 'no orphaned upload file remains after a refused turn');

  // Attachment validation errors return clear API errors.
  const multi = new FormData();
  multi.append('body', 'Too many files.');
  multi.append('attachment', new Blob([TXT_BYTES], { type: 'text/plain' }), 'one.txt');
  multi.append('attachment', new Blob([TXT_BYTES], { type: 'text/plain' }), 'two.txt');
  const multiRes = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: multi,
  });
  assert.equal(multiRes.status, 400);
  assert.equal((await multiRes.json()).error, 'attachment_multiple');

  const unsupported = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm({ body: 'Unsupported file.' }, { filename: 'bad.exe', mime: 'application/octet-stream', buffer: TXT_BYTES }),
  });
  assert.equal(unsupported.status, 400);
  assert.equal((await unsupported.json()).error, 'attachment_type');

  const jsonAttachment = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'JSON file field.', attachment: 'not-a-file' }),
  });
  assert.equal(jsonAttachment.status, 400);
  assert.equal((await jsonAttachment.json()).error, 'attachment_invalid');

  const extraAttempt = await fetch(`${base}/api/chats/${chatId}/attachments`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: new FormData(),
  });
  assert.equal(extraAttempt.status, 405);
  assert.equal((await extraAttempt.json()).error, 'use_messages_endpoint');

  const briefing = await browser.request('/agents.md');
  assert.match(briefing.text, /GET https?:\/\/[^\s]+\/api\/chats\/:id\/attachments\/:attachmentId/);
  assert.match(briefing.text, /Attachments in chats/);
  assert.match(briefing.text, /multipart\/form-data/);
  assert.match(briefing.text, /file field named attachment/);
  assert.match(briefing.text, /Docs tab/);
  assert.doesNotMatch(briefing.text, /Agents cannot upload attachments/);
});

test('Docs tab opens the chat at the message, downloads from the icon, deletes to a tombstone and has Select plus Delete', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const first = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Docs owner room', who_starts: String(muse.id) },
  });
  const firstId = Number(first.location.split('/').pop());
  const ownerUpload = await browser.request(`/chats/${firstId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Owner brief attached.', client_token: 'docs-owner' },
      { filename: 'owner-brief.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  assert.equal(ownerUpload.location, `/chats/${firstId}#bottom`);
  const ownerRow = db.prepare("SELECT * FROM attachments WHERE filename = 'owner-brief.txt'").get();
  assert.ok(ownerRow);

  const second = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Docs agent room', who_starts: String(muse.id) },
  });
  const secondId = Number(second.location.split('/').pop());
  const agentUpload = await fetch(`${base}/api/chats/${secondId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm(
      { body: 'Agent doc ready.', title: 'Agent doc chat' },
      { filename: 'agent-report.pdf', mime: 'application/pdf', buffer: PDF_BYTES },
    ),
  });
  assert.equal(agentUpload.status, 201);
  const agentRow = db.prepare("SELECT * FROM attachments WHERE filename = 'agent-report.pdf'").get();
  assert.ok(agentRow);

  const start = await browser.request('/start');
  assert.equal(start.status, 200);
  const tabs = /<div class="chat-tabs"[\s\S]*?<\/div>/.exec(start.text)[0];
  assert.match(tabs, />Private<\/span>/);
  assert.match(tabs, />Public<\/span>/);
  assert.match(tabs, />Docs<\/span>/);
  assert.doesNotMatch(tabs, /tab-count/, 'tab names carry no counts');
  const docsStart = start.text.indexOf('id="panel-docs"');
  const searchStart = start.text.indexOf('id="panel-search"');
  const docsPanel = start.text.slice(docsStart, searchStart);
  assert.match(docsPanel, /class="chat-list doc-list"/);
  assert.match(docsPanel, /agent-report\.pdf/);
  assert.match(docsPanel, new RegExp(`<span class="doc-chat">#${secondId}<\\/span>[\\s\\S]*?<span class="doc-author">Muse<\\/span>`));
  assert.match(docsPanel, /owner-brief\.txt/);
  assert.match(docsPanel, new RegExp(`<span class="doc-chat">#${firstId}<\\/span>[\\s\\S]*?<span class="doc-author">You<\\/span>`));
  assert.match(
    docsPanel,
    new RegExp(`<div class="chat-row-shell doc-row-shell" data-doc-id="${agentRow.id}">[\\s\\S]*?<a class="doc-row" href="/chats/${secondId}\\?doc=${agentRow.id}#message-${agentRow.message_id}" title="Open chat at this message">[\\s\\S]*?<a class="doc-download" href="/chats/${secondId}/attachments/${agentRow.id}" download[\\s\\S]*?<details class="chat-row-menu doc-row-menu">`),
    'the doc card links to the message bubble and the download icon is separate before the three-dot menu',
  );
  assert.match(docsPanel, /<span class="doc-title">agent-report\.pdf<\/span>/);
  assert.match(docsPanel, new RegExp(`data-select-item data-select-type="docs" data-select-id="${agentRow.id}"[\\s\\S]*?<span>Select<\\/span>`));
  assert.match(docsPanel, new RegExp(`action="/chats/${secondId}/attachments/${agentRow.id}/delete"`));
  assert.match(docsPanel, /<span>Delete<\/span>/);
  assert.match(docsPanel, /data-delete-confirm data-busy-label="Deleting…">[\s\S]*?<span>Confirm<\/span>/);
  assert.doesNotMatch(docsPanel, /Open chat<\/span>|Delete doc<\/span>/);

  const threadBefore = await browser.request(`/chats/${secondId}`);
  assert.match(threadBefore.text, new RegExp(`<article class="msg[^"]*"[^>]*data-message-id="${agentRow.message_id}">`), 'messages always carry their message id for Docs deep links');

  const download = await browser.request(`/chats/${secondId}/attachments/${agentRow.id}`);
  assert.equal(download.status, 200);
  assert.ok(download.buffer.equals(PDF_BYTES));

  const removed = await browser.request(`/chats/${secondId}/attachments/${agentRow.id}/delete`, {
    method: 'POST',
    form: { csrf, return_to: '/start' },
  });
  assert.equal(removed.status, 302);
  assert.equal(removed.location, '/start');
  const deletedRow = db.prepare('SELECT * FROM attachments WHERE id = ?').get(agentRow.id);
  assert.ok(deletedRow, 'deleting a doc keeps its row as a tombstone');
  assert.ok(deletedRow.deleted_at);
  assert.equal(deletedRow.deleted_by_name, 'Alex');
  assert.equal(fs.existsSync(path.join(uploadsDir, agentRow.stored_name)), false, 'deleting a doc removes its stored file');

  const downloadAfter = await browser.request(`/chats/${secondId}/attachments/${agentRow.id}`);
  assert.equal(downloadAfter.status, 404, 'a deleted doc can no longer be downloaded');

  const threadAfter = await browser.request(`/chats/${secondId}`);
  assert.match(threadAfter.text, /Agent doc ready\./);
  assert.match(threadAfter.text, /class="msg-attachment is-readonly is-deleted"/);
  assert.match(threadAfter.text, /<span class="msg-attachment-name">agent-report\.pdf<\/span>/);
  assert.match(threadAfter.text, /<span class="msg-attachment-meta">Deleted by Alex<\/span>/);
  assert.doesNotMatch(threadAfter.text, new RegExp(`href="/chats/${secondId}/attachments/${agentRow.id}"`), 'the deleted doc has no download link in the thread');

  const apiChat = await (await fetch(`${base}/api/chats/${secondId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  const apiMessage = apiChat.messages.find((message) => message.id === agentRow.message_id);
  assert.ok(apiMessage);
  assert.equal(apiMessage.attachments.length, 1, 'agents still see the deleted attachment tombstone');
  assert.equal(apiMessage.attachments[0].filename, 'agent-report.pdf');
  assert.equal(apiMessage.attachments[0].deleted, true);
  assert.equal(apiMessage.attachments[0].deleted_by, 'Alex');
  assert.equal(apiMessage.attachments[0].download_url, undefined);
  assert.equal(apiMessage.attachments[0].text_url, undefined);
  const apiDownload = await fetch(`${base}/api/chats/${secondId}/attachments/${agentRow.id}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(apiDownload.status, 404);
  assert.equal((await apiDownload.json()).error, 'attachment_not_found');

  const after = await browser.request('/start');
  const tabsAfter = /<div class="chat-tabs"[\s\S]*?<\/div>/.exec(after.text)[0];
  const docsAfter = after.text.slice(after.text.indexOf('id="panel-docs"'), after.text.indexOf('id="panel-search"'));
  assert.match(tabsAfter, />Docs<\/span>/);
  assert.match(docsAfter, /owner-brief\.txt/);
  assert.doesNotMatch(docsAfter, /agent-report\.pdf/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-tabs\s*\{[^}]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/s, 'four sidebar tabs share the width');
  assert.match(css, /\.doc-download\s*\{[^}]*position:\s*absolute;[^}]*top:\s*50%;[^}]*right:\s*42px;[^}]*transform:\s*translateY\(-50%\);/s);
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.doc-row-shell \.doc-row\s*\{\s*padding-right:\s*90px;[\s\S]*?\.doc-download\s*\{[^}]*right:\s*48px;/s);
  assert.match(css, /\.msg-attachment\.is-deleted\s*\{[^}]*border-style:\s*dashed;[^}]*opacity:\s*0\.72;/s);
  assert.doesNotMatch(css, /\.msg\.is-doc-target\s*\{[^}]*outline/s, 'document target highlight has no hard outline');
  assert.match(css, /\.msg\.is-doc-target::before,\s*\.msg\.is-search-target::before,\s*\.msg\.is-unread-highlight::before\s*\{\s*animation:\s*msg-highlight-fade 3\.2s ease-out var\(--highlight-delay, 0ms\) both;\s*\}/s);
  assert.match(css, /@keyframes msg-highlight-fade\s*\{/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var CHAT_TAB_ORDER = \['quick', 'private', 'public', 'docs'\];/);
  assert.match(js, /function activateChatTab\(name, options\)/);
  assert.match(js, /CHAT_TAB_ORDER\.indexOf\(panelName\) !== -1/);
  assert.match(js, /function scrollToTargetMessage\(url\)/);
  assert.match(js, /\^#message-\(\\d\+\)\$/);
  assert.match(js, /thread\.scrollTop = Math\.max\(0, top\);/);
  assert.match(js, /flashMessage\(message, 'is-doc-target', HIGHLIGHT_MS\);/);
});

test('sidebar tabs swipe left/right like Workspace with wrap and slide animation, and delete controls are red', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var CHAT_TAB_ORDER = \['quick', 'private', 'public', 'docs'\];/);
  assert.match(js, /var TAB_SWIPE_THRESHOLD = 40;/);
  assert.match(js, /function canStartTabSwipe\(target\)/);
  assert.match(js, /event\.pointerType === 'mouse'/);
  assert.match(js, /Math\.abs\(dx\) < TAB_SWIPE_THRESHOLD \|\| Math\.abs\(dx\) <= Math\.abs\(dy\) \* 1\.2/);
  assert.match(js, /var direction = dx < 0 \? 1 : -1;/);
  assert.match(js, /CHAT_TAB_ORDER\[\(index \+ direction \+ CHAT_TAB_ORDER\.length\) % CHAT_TAB_ORDER\.length\]/);
  assert.match(js, /suppressClickUntil = performance\.now\(\) \+ 500;/);
  assert.match(js, /activateChatTab\(next, \{ direction: direction \}\);/);
  assert.match(js, /panels\.classList\.add\(options\.direction > 0 \? 'tab-swipe-left' : 'tab-swipe-right'\);/);
  assert.match(js, /overlay && overlay\.classList\.contains\('open'\)/);
  assert.match(js, /target\.closest\('\.chat-tab, \.chat-row, \.doc-row'\)/);
  assert.match(js, /setupTabSwipe\(\);\s*setupNavigation\(\);/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /:root\s*\{[\s\S]*?--red:\s*#c53030;/);
  assert.match(css, /:root\[data-theme="dark"\]\s*\{[\s\S]*?--red:\s*#f87171;/);
  assert.match(css, /\.chat-panels\.tab-swipe-left\s*\{\s*animation:\s*tab-swipe-left 0\.18s ease-out;\s*\}/);
  assert.match(css, /\.chat-panels\.tab-swipe-right\s*\{\s*animation:\s*tab-swipe-right 0\.18s ease-out;\s*\}/);
  assert.match(css, /@keyframes tab-swipe-left\s*\{\s*from\s*\{\s*opacity:\s*0\.55;\s*transform:\s*translateX\(18px\);\s*\}\s*to\s*\{\s*opacity:\s*1;\s*transform:\s*none;\s*\}\s*\}/);
  assert.match(css, /@keyframes tab-swipe-right\s*\{\s*from\s*\{\s*opacity:\s*0\.55;\s*transform:\s*translateX\(-18px\);\s*\}\s*to\s*\{\s*opacity:\s*1;\s*transform:\s*none;\s*\}\s*\}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.chat-panels\.tab-swipe-left,\s*\.chat-panels\.tab-swipe-right\s*\{\s*animation:\s*none;\s*\}\s*\}/);
  assert.match(css, /\.chat-row-popover \.menu-item\.is-danger\s*\{[^}]*color:\s*var\(--text-3\);[^}]*\}/s);
  // Open menus sit above the floating mobile navigation pill (z-index 50) so
  // the pill never covers a menu row, and below modal backdrops (120).
  assert.match(css, /\.chat-row-popover \{[^}]*z-index:\s*60;[^}]*\}/s);
  assert.match(css, /\.menu-panel \{[^}]*z-index:\s*60;[^}]*\}/s);
  assert.match(css, /\.chat-row-popover \.menu-item\.is-danger:hover,\s*\.chat-row-popover \.menu-item\.is-danger:focus-visible\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--red\) 12%, transparent\);[^}]*color:\s*var\(--red\);[^}]*\}/s);
  assert.match(css, /\.chat-row-popover \.menu-item\.is-confirm\s*\{[^}]*color:\s*var\(--red\);[^}]*background:\s*color-mix\(in srgb, var\(--red\) 14%, transparent\);[^}]*\}/s);
  assert.match(css, /\.msg-delete-btn\s*\{[^}]*color:\s*var\(--text-3\);[^}]*opacity:\s*0\.6;[^}]*\}/s);
  assert.match(css, /\.msg-delete-btn:hover,\s*\.msg-delete-btn:focus-visible\s*\{[^}]*color:\s*var\(--red\);[^}]*background:\s*color-mix\(in srgb, var\(--red\) 12%, transparent\);[^}]*opacity:\s*1;[^}]*\}/s);
  assert.match(css, /\.msg-delete-btn\.is-confirm\s*\{[^}]*color:\s*var\(--red\);[^}]*background:\s*color-mix\(in srgb, var\(--red\) 14%, transparent\);[^}]*opacity:\s*1;[^}]*\}/s);
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.ok(
    render.includes("trash: '<path d=\"M4 7h16\"/><path d=\"M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7\"/><path d=\"M6.5 7l.8 11.5A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.5L17.5 7\"/><path d=\"M10 11v5M14 11v5\"/>'"),
    'the trash can icon is the refined rounded outline shape',
  );
});

test('sidebar search finds a chat when the query is just its chat number', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const first = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Unrelated alpha topic', who_starts: String(muse.id) },
  });
  const second = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Unrelated beta topic', who_starts: String(muse.id) },
  });
  const firstId = Number(first.location.split('/').pop());
  const secondId = Number(second.location.split('/').pop());
  const start = await browser.request('/start');
  assert.match(start.text, new RegExp(`data-search="#${firstId} [^"]*Unrelated alpha topic`));
  assert.match(start.text, new RegExp(`data-search="#${secondId} [^"]*Unrelated beta topic`));

  const { rank } = require('./public/fuzzy-search');
  const records = [];
  const rowRe = /<div class="chat-row-shell[^"]*"[^>]*data-search="([^"]*)"[\s\S]*?<span class="chat-title">([^<]*)<\/span>/g;
  let match;
  while ((match = rowRe.exec(start.text))) {
    records.push({ id: match[1].match(/^#(\d+)/)[1], title: match[2], notes: match[1] });
  }
  assert.equal(records.length, 2);
  for (const query of [String(secondId), `#${secondId}`]) {
    const ranked = rank(records, query);
    assert.equal(ranked.length, 1, `query ${query} matches only the requested chat number`);
    assert.equal(ranked[0].reminder.id, String(secondId));
  }
  const rankedFirst = rank(records, String(firstId));
  assert.equal(rankedFirst[0].reminder.id, String(firstId));
});

test('full-history chat search matches older messages, escapes wildcards, excludes deleted messages and leaks nothing across owners', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const create = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, mode: 'free', who_starts: String(muse.id) },
    });
    assert.equal(res.status, 302);
    return { id: Number(res.location.split('/').pop()), topic };
  };
  const postOwner = async (chatId, body, token) => {
    const res = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      form: { csrf, body, client_token: token },
    });
    assert.equal(res.status, 302);
  };

  const general = await create('General purpose chat');
  await postOwner(general.id, 'Older line mentions quality clearly.', 'quality-old');
  await postOwner(general.id, 'Latest line has no matching keyword.', 'quality-latest');
  const oldMatchId = db.prepare("SELECT id FROM messages WHERE client_token = 'quality-old'").get().id;
  const brief = await create('Daily reminders brief');
  await postOwner(brief.id, 'Latest line mentions quality too.', 'quality-brief');
  const titleMatch = await create('Quality review');
  const unrelated = await create('Unrelated topic');
  await postOwner(unrelated.id, 'Nothing relevant here.', 'unrelated-latest');

  const searchRes = await browser.request('/api/chats/search?q=quality');
  assert.equal(searchRes.status, 200);
  assert.match(searchRes.headers.get('cache-control') || '', /no-store/);
  const payload = JSON.parse(searchRes.text);
  assert.equal(payload.ok, true);
  const ids = payload.chats.map((chat) => Number(chat.id));
  assert.ok(ids.includes(general.id), 'older message match returns the chat even when the latest message does not match');
  assert.equal(Number(payload.chats.find((chat) => Number(chat.id) === general.id).matched_message_id), Number(oldMatchId), 'search returns the newest matching message id');
  assert.ok(ids.includes(brief.id), 'latest message match returns the chat');
  assert.ok(ids.includes(titleMatch.id), 'title match returns the chat');
  assert.ok(!ids.includes(unrelated.id), 'unrelated chat is excluded');
  assert.equal(ids[0], titleMatch.id, 'title matches rank above body matches');

  const empty = JSON.parse((await browser.request('/api/chats/search?q=')).text);
  assert.deepEqual(empty.chats, []);

  const percent = await create('Percent room');
  await postOwner(percent.id, 'Discount 100% today.', 'percent-yes');
  const plain = await create('Plain room');
  await postOwner(plain.id, 'Discount 100 today.', 'percent-no');
  const percentIds = JSON.parse((await browser.request('/api/chats/search?q=%25')).text).chats.map((chat) => Number(chat.id));
  assert.ok(percentIds.includes(percent.id), 'literal % is matched');
  assert.ok(!percentIds.includes(plain.id), '% wildcard is escaped, not treated as match-all');

  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, client_token, deleted_at, created_at) VALUES (1, ?, 'agent', ?, 'Muse', 'secretgoneword', 'api', 'deleted-term', ?, ?)",
  ).run(unrelated.id, muse.id, now, now);
  const deletedIds = JSON.parse((await browser.request('/api/chats/search?q=secretgoneword')).text).chats;
  assert.deepEqual(deletedIds, [], 'soft-deleted/tombstoned messages are not searchable');

  const signedOut = await client(base).request('/api/chats/search?q=quality');
  assert.equal(signedOut.status, 302);
  assert.equal(signedOut.location, '/login');
  const other = await registerUser(base, 'otherowner');
  const otherSearch = JSON.parse((await other.browser.request('/api/chats/search?q=quality')).text);
  assert.deepEqual(otherSearch.chats, [], 'search is owner-scoped');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function requestServerSearch\(query, seq\)/);
  assert.match(js, /fetch\('\/api\/chats\/search\?q=' \+ encodeURIComponent\(query\) \+ '&scope=' \+ encodeURIComponent\(searchScope\([^)]*\)\), opts\)/);
  assert.match(js, /function renderResults\(query, serverMatches\)/);
  assert.match(js, /clone\.querySelectorAll\('\[data-reply-input\]'\)\.forEach\(function \(input\) \{\s*input\.setAttribute\('value', ''\);\s*\}\);/);
  const store = fs.readFileSync(path.join(__dirname, 'store.js'), 'utf8');
  assert.match(store, /searchChats: db\.prepare\(/);
  assert.match(store, /m\.deleted_at IS NULL/);
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(app, /app\.get\('\/api\/chats\/search', requireOwner/);
  assert.match(app, /matched_message_id:/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg\.is-doc-target::before,\s*\.msg\.is-search-target::before,\s*\.msg\.is-unread-highlight::before/);
});

test('search jump loads the page around an old match, highlights loaded matches, keeps read state and supports Back to latest in long chats', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Long searchable chat', mode: 'free', who_starts: String(muse.id) },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const ownerId = db.prepare('SELECT owner_id FROM chats WHERE id = ?').get(chatId).owner_id;
  const insert = db.prepare(
    'INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, client_token, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const seq = [];
  const baseTime = Date.parse('2026-12-24T01:00:00.000Z');
  for (let i = 1; i <= 70; i += 1) {
    const body =
      i === 5 ? 'quality early match outside target page' :
      i === 40 ? 'quality older match on target page' :
      i === 55 ? 'quality newest match target' :
      `ordinary message ${i} without the keyword`;
    const info = insert.run(ownerId, chatId, 'owner', null, 'Alex', body, 'web', `long-search-${i}`, new Date(baseTime + i * 60000).toISOString());
    seq.push(Number(info.lastInsertRowid));
  }
  const earlyId = seq[4];
  const olderMatchId = seq[39];
  const targetId = seq[54];
  const latestMessageId = seq[69];
  db.prepare('UPDATE chats SET owner_last_read_message_id = 0 WHERE id = ?').run(chatId);

  const search = JSON.parse((await browser.request('/api/chats/search?q=quality')).text);
  const hit = search.chats.find((chat) => Number(chat.id) === chatId);
  assert.ok(hit, 'long chat appears in search results');
  assert.equal(Number(hit.matched_message_id), targetId, 'newest matching message is targeted');

  const targetRes = await browser.request(`/chats/${chatId}?message=${targetId}&q=quality#message-${targetId}`);
  assert.equal(targetRes.status, 200);
  const articles = Array.from(targetRes.text.matchAll(/<article[^>]*data-message-id="(\d+)"[^>]*>/g)).map((m) => ({
    id: Number(m[1]),
    tag: m[0],
  }));
  const byId = new Map(articles.map((a) => [a.id, a.tag]));
  assert.ok(byId.has(targetId), 'target message is loaded');
  assert.match(byId.get(targetId), /data-search-match="1"/, 'newest match is marked');
  assert.ok(byId.has(olderMatchId), 'older match inside the loaded page is loaded');
  assert.match(byId.get(olderMatchId), /data-search-match="1"/, 'older loaded match is marked');
  assert.ok(!byId.has(earlyId), 'older match outside the 50-message target page is not loaded');
  assert.ok(!byId.has(latestMessageId), 'newer messages after the target are not loaded');
  assert.match(targetRes.text, new RegExp(`data-load-latest>Back to latest messages</a>|class="load-earlier" href="/chats/${chatId}" data-load-latest>Back to latest messages</a>`));
  assert.match(targetRes.text, new RegExp(`data-load-earlier data-chat-id="${chatId}" data-before="${seq[5]}"`));
  assert.equal(
    db.prepare('SELECT owner_last_read_message_id AS id FROM chats WHERE id = ?').get(chatId).id,
    0,
    'search jump does not mark unread messages read',
  );

  const live = JSON.parse((await browser.request(`/chats/${chatId}/live?message=${targetId}&q=quality&return_to=${encodeURIComponent(`/chats/${chatId}?message=${targetId}&q=quality`)}`)).text);
  assert.equal(live.ok, true);
  assert.ok(live.mainHtml.includes(`data-message-id="${targetId}"`), 'live refresh keeps the target page');
  assert.match(live.mainHtml, /data-search-match="1"/, 'live target page keeps search match markers');
  assert.equal(
    db.prepare('SELECT owner_last_read_message_id AS id FROM chats WHERE id = ?').get(chatId).id,
    0,
    'live refresh on a search target page does not mark messages read',
  );

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function expandTargetMessage\(message\)/);
  assert.match(js, /var isSearchJump = Boolean\(searchTarget && searchTarget === match\[1\] && thread\.querySelector\('\.msg\[data-search-match\]'\)\);/);
  assert.match(js, /flashMessage\(node, 'is-search-target', HIGHLIGHT_MS\);/);
  assert.match(js, /\?message=' \+ encodeURIComponent\(idText\) \+ '&q=' \+ encodeURIComponent\(query\) \+ '#message-'/);
});

test('deleting a chat or an owner message removes attachment rows and files from disk', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const first = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Delete chat with file', who_starts: String(muse.id) },
  });
  const firstId = first.location.split('/').pop();
  await browser.request(`/chats/${firstId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'With PDF', client_token: 'delete-chat-file' },
      { filename: 'delete-me.pdf', mime: 'application/pdf', buffer: PDF_BYTES },
    ),
  });
  const chatRow = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(firstId));
  const chatFile = path.join(uploadsDir, chatRow.stored_name);
  assert.ok(fs.existsSync(chatFile));
  const deletedChat = await browser.request(`/chats/${firstId}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deletedChat.location, '/start');
  assert.ok(!fs.existsSync(chatFile), 'chat deletion removes the file from disk');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE chat_id = ?').get(Number(firstId)).n, 0);

  const second = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Delete single message with file', who_starts: String(muse.id) },
  });
  const secondId = second.location.split('/').pop();
  await browser.request(`/chats/${secondId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'With image', client_token: 'delete-message-file' },
      { filename: 'remove.png', mime: 'image/png', buffer: PNG_BYTES },
    ),
  });
  const row = db.prepare('SELECT * FROM attachments WHERE chat_id = ?').get(Number(secondId));
  const message = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND body = 'With image'").get(Number(secondId));
  const file = path.join(uploadsDir, row.stored_name);
  assert.ok(fs.existsSync(file));
  const deletedMessage = await browser.request(`/chats/${secondId}/messages/${message.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deletedMessage.location, `/chats/${secondId}`);
  assert.ok(!fs.existsSync(file), 'message deletion removes its attachment file');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE message_id = ?').get(message.id).n, 0);
});

test('shortcut sheet is built from the keybinding map in the hamburger menu and the new-chat hint opens it', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const { groups } = require('./public/shortcuts');
  const page = await browser.request('/start');
  assert.match(page.text, /data-sidebar-resizer/);
  assert.equal((page.text.match(/data-action="toggle-sidebar"/g) || []).length, 2, 'header button and left-edge reveal handle');
  assert.match(page.text, /class="sidebar-reveal"/);
  assert.match(page.text, /Press \? for shortcuts/);
  assert.match(page.text, /data-action="open-shortcuts"/);
  assert.match(page.text, /<script src="\/shortcuts\.js\?v=\d/);
  assert.equal((page.text.match(/class="shortcut-sheet"/g) || []).length, 1, 'one shared shortcut sheet lives in the centered modal');
  const menu = /<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu[\s\S]*?<div class="chat-select-bar"/.exec(page.text)[0];
  assert.doesNotMatch(menu, /class="shortcut-sheet"|shortcut-group-title|shortcut-row/, 'the menu stays clean and does not list shortcuts');
  assert.match(menu, /data-action="open-shortcuts"[^>]*>[\s\S]*?<span>Keyboard shortcuts<\/span>/);
  const modalStart = page.text.indexOf('data-shortcuts-modal');
  const modalEnd = page.text.indexOf('data-invite-modal', modalStart);
  const modal = page.text.slice(modalStart, modalEnd);
  assert.match(modal, /<h2 id="shortcuts-title">Keyboard shortcuts<\/h2>/);
  assert.match(modal, /data-shortcuts-close/);
  assert.match(modal, /class="shortcut-sheet"/);
  for (const group of groups) {
    assert.match(modal, new RegExp(`class="shortcut-group-title">${group.title}<`));
    for (const item of group.items) {
      assert.ok(modal.includes(`>${item.mac}<`), `${item.id} mac label rendered`);
      assert.ok(modal.includes(`>${item.other}<`), `${item.id} other-platform label rendered`);
      assert.ok(modal.includes(`>${item.action}<`), `${item.id} action rendered`);
    }
  }
  const relayJs = require('node:fs').readFileSync(require('node:path').join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /function openShortcuts\([\s\S]*?data-shortcuts-modal/);
});

test('app pages gate the shell behind a CSP-safe skeleton until Relay is ready', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Skeleton loading room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());

  const start = await browser.request('/start');
  assert.match(start.text, /<html lang="en" data-app-skeleton="1">/);
  const skeletonFor = (html, kind) => new RegExp(`<div class="app-skeleton" data-skeleton="${kind}" aria-hidden="true">[\\s\\S]*?</main></div>`).exec(html)[0];
  const listSkeleton = skeletonFor(start.text, 'list');
  assert.match(listSkeleton, /class="skel-sidebar"[\s\S]*skel-chat-row[\s\S]*class="skel-main"[\s\S]*skel-new-pane/);
  assert.doesNotMatch(listSkeleton, /\sstyle="/, 'skeleton markup uses classes only so CSP style-src self allows it');
  assert.equal((start.text.match(/data-relay-skeleton="/g) || []).length, 4, 'all page skeleton templates are embedded for in-app navigation');
  for (const kind of ['list', 'new', 'thread', 'settings']) {
    assert.match(start.text, new RegExp(`<template data-relay-skeleton="${kind}">`));
  }
  const newPage = await browser.request('/new');
  assert.match(newPage.text, /<div class="app-skeleton" data-skeleton="new"/);
  const settingsPage = await browser.request('/settings');
  assert.match(settingsPage.text, /<div class="app-skeleton" data-skeleton="settings"/);
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<div class="app-skeleton" data-skeleton="thread"/);
  const chatSettings = await browser.request(`/chats/${chatId}/settings`);
  assert.match(chatSettings.text, /<div class="app-skeleton" data-skeleton="settings"/);
  const landing = await browser.request('/');
  assert.doesNotMatch(landing.text, /data-app-skeleton|app-skeleton/, 'public landing has no app skeleton');

  const theme = fs.readFileSync(path.join(__dirname, 'public', 'theme.js'), 'utf8');
  assert.match(theme, /hasAttribute\('data-app-skeleton'\)/);
  assert.match(theme, /classList\.add\('relay-loading'\)/);
  assert.match(theme, /window\.__relayReady = false/);
  assert.match(theme, /window\.__relayScriptLoaded = false/);
  assert.match(theme, /window\.__relayScriptFailed = true/);
  assert.match(theme, /if \(!window\.__relayReady && \(window\.__relayScriptFailed \|\| !window\.__relayScriptLoaded\)\) revealFallback\(\);/);
  assert.match(theme, /window\.setTimeout\(function \(\) \{\s*if \(!window\.__relayReady && window\.__relayScriptFailed\) revealFallback\(\);\s*\}, 7000\);/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /window\.__relayScriptLoaded = true;/);
  assert.match(js, /function markRelayReady\(\)/);
  assert.match(js, /document\.documentElement\.classList\.remove\('relay-loading'\)/);
  assert.match(js, /function showNavigationSkeleton\(url\)/);
  assert.match(js, /function hideNavigationSkeleton\(handle\)/);
  assert.match(js, /function clearNavigationSkeleton\(\)/);
  assert.match(js, /showNavigationSkeleton\(new URL\(url, location\.href\)\)/);
  assert.match(js, /setupLiveUpdates\(\);\s*markRelayReady\(\);/s);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /html\.relay-loading \.app\s*\{[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /html\.relay-loading \.app-skeleton,\s*\.app-skeleton\.nav-skeleton\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{[^}]*\.skel\s*\{\s*animation:\s*none;/s);
});

test('live refresh preserves DOM during scrolling and skips no-op updates', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var scrollActivity = \{ threadAt: 0, sidebarAt: 0 \};/);
  assert.match(js, /var LIVE_SCROLL_IDLE_MS = 180;/);
  assert.match(js, /function setupScrollActivity\(\)/);
  assert.match(js, /\['touchstart', 'touchmove', 'wheel', 'pointerdown', 'scroll'\]/);
  assert.match(js, /function waitForScrollIdle\(check, maxMs\)/);
  assert.match(js, /setupScrollActivity\(\);/);
  assert.match(js, /function normalizeMainHtml\(html\)/);
  assert.match(js, /function canonicalSidebarHtml\(sidebar\)/);
  assert.match(js, /function canonicalMessageHtml\(message\)/);
  assert.match(js, /function canonicalFooterHtml\(footer\)/);
  const canonFooter = /function canonicalFooterHtml\(footer\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(canonFooter, /clone\.querySelectorAll\('\[data-reply-input\]'\)\.forEach\(function \(input\) \{\s*input\.setAttribute\('value', ''\);\s*\}\);/s, 'active reply selection does not count as a footer change');
  assert.match(js, /function planThreadPatch\(oldMain, newMain\)/);
  assert.match(js, /function applyThreadPlan\(oldMain, newMain, plan, opts\)/);
  assert.match(js, /if \(!mainUnchanged\) \{/);
  assert.match(js, /if \(!sidebarNeeds && !threadNeeds\) \{/);
  assert.match(js, /await waitForScrollIdle\(function \(\) \{/);
  const planThread = /function planThreadPatch\(oldMain, newMain\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(planThread, /plan\.updates\.push/);
  assert.match(planThread, /plan\.additions\.push/);
  assert.match(planThread, /plan\.removals\.push/);
  const applyLive = /async function applyLiveChatFragments\(finalUrl, data, chatId, seq(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.doesNotMatch(applyLive, /patchThreadMain\(/, 'live fragments never replace the whole thread DOM');
  const applyThread = /function applyThreadPlan\(oldMain, newMain, plan, opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(applyThread, /item\.oldNode\.replaceWith\(imported\)/);
  assert.match(applyThread, /oldThread\.insertBefore\(imported, next \|\| null\)/);
  assert.match(applyThread, /if \(plan\.additions\.length && oldScroll\.nearBottom && !isThreadScrollActive\(\)\)/);
  assert.match(js, /window\.__relayScriptLoaded = true;/);
  assert.match(js, /function initSidebarDom\(\)/);
  assert.match(js, /if \(threadNeeds\) initAppDom\(\);\s*else initSidebarDom\(\);/);
  assert.match(js, /function captureThreadScrollSnapshot\(forceAnchor\)/);
  assert.match(js, /function restoreThreadScrollSnapshot\(snapshot, force\)/);
  assert.match(js, /var threadScrollState = \{ atBottom: false, initialized: false, composerFocusPin: false \};/);
  assert.match(js, /function threadNearBottom\(thread\)/);
  assert.match(js, /function syncThreadScrollState\(\)/);
  assert.match(js, /threadScrollState\.composerFocusPin = threadScrollState\.atBottom \|\| threadNearBottom\(thread\);/);
  assert.match(js, /var pinThread = Boolean\(thread && !lockActive && \(threadScrollState\.atBottom \|\| threadScrollState\.composerFocusPin\)\);/);
  assert.match(js, /restoreThreadScrollSnapshot\(anchor, true\)/);
  assert.match(js, /threadScrollState\.atBottom = true;/);
  const msgCollapse = /function setupMessageCollapse\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(msgCollapse, /message\._relayCollapse/);
  assert.match(msgCollapse, /saved\.nearBottom/);
  assert.match(msgCollapse, /collapseThread\.scrollTop = collapseThread\.scrollHeight;/);
  assert.match(msgCollapse, /collapseThread\.scrollTop = saved\.top;/);
  const starterCollapse = /function setupStarterCollapse\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(starterCollapse, /card\._relayStarterCollapse/);
  assert.match(starterCollapse, /thread\.scrollTop = thread\.scrollHeight;/);
});

test('End chat uses the exact maskable hand shape in app colors at 50% opacity, filling on hover', () => {
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /<span class="thread-close-icon" aria-hidden="true"><\/span>/);
  assert.doesNotMatch(views, /icon\('hand'\)|<img class="thread-close-icon"/);
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.doesNotMatch(render, /\n  hand:/, 'old inline hand icon removed');
  const png = fs.readFileSync(path.join(__dirname, 'public', 'hand.png'));
  assert.ok(png.length > 2000, 'transparent hand mask asset is present');
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'valid PNG signature');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /'\/hand\.png',/);
  assert.doesNotMatch(sw, /path === '\/hand\.png' \? path/, 'hand.png is versioned like every other cached asset');
  assert.match(sw, /var url = path \+ '\?v=' \+ encodeURIComponent\(SW_VERSION\);/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.thread-close\s*\{[^}]*color:\s*var\(--text-2\);[^}]*opacity:\s*0\.5;[^}]*transition:\s*opacity 0\.15s ease;/s);
  assert.match(css, /\.thread-close:hover,\s*\.thread-close:focus,\s*\.thread-close:focus-visible\s*\{\s*opacity:\s*1;\s*color:\s*var\(--send\);\s*\}/s);
  assert.match(css, /\.thread-close-icon\s*\{[^}]*background:\s*currentColor;[^}]*-webkit-mask:\s*url\('\/hand\.png\?v=\d+\.\d+\.\d+'\) center \/ contain no-repeat;[^}]*mask:\s*url\('\/hand\.png\?v=\d+\.\d+\.\d+'\) center \/ contain no-repeat;/s);
  assert.doesNotMatch(css, /url\('\/hand\.png'\)/, 'unversioned hand mask would serve a stale cached icon');
});

test('5.0.8: phone keyboard padding/status row + Invest More-style status bar color sync', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const theme = fs.readFileSync(path.join(__dirname, 'public', 'theme.js'), 'utf8');
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  const manifest = fs.readFileSync(path.join(__dirname, 'public', 'manifest.webmanifest'), 'utf8');
  assert.match(css, /:root \{[\s\S]*?--safe-bottom: env\(safe-area-inset-bottom, 0px\);[\s\S]*?\}/s);
  assert.match(css, /\.glass-composer-main \.composer\s*\{[^}]*padding:\s*0 24px calc\(8px \+ var\(--safe-bottom\)\);/s);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.glass-composer-main \.composer\s*\{\s*padding-right:\s*12px;\s*padding-bottom:\s*calc\(4px \+ var\(--safe-bottom\)\);\s*padding-left:\s*12px;\s*\}/s);
  assert.match(css, /html\.keyboard-open \.glass-composer-main \.composer,\s*html\.chat-composer-open \.glass-composer-main \.composer\s*\{\s*padding-bottom:\s*4px;\s*\}/s, 'keyboard open removes the home-indicator safe padding');
  assert.doesNotMatch(css, /html\.(?:chat-composer-open|keyboard-open) \.glass-composer-main \.composer \.move-line[\s\S]{0,120}display:\s*none;/, 'status row remains visible with keyboard open');
  assert.match(render, /<meta name="theme-color" content="#f5efe6">/);
  assert.match(render, /<meta name="apple-mobile-web-app-status-bar-style" content="default">/);
  assert.match(theme, /function syncThemeColor\(\) \{[\s\S]*?var dark = explicit\s*\? explicit === 'dark'\s*: Boolean\(window\.matchMedia && window\.matchMedia\('\(prefers-color-scheme: dark\)'\)\.matches\);[\s\S]*?meta\.setAttribute\('content', dark \? '#000000' : '#f5efe6'\);/s);
  assert.match(theme, /syncThemeColor\(\);\s*try \{\s*var darkQuery = window\.matchMedia\('\(prefers-color-scheme: dark\)'\);/s);
  assert.match(js, /function syncThemeColor\(\) \{[\s\S]*?meta\.setAttribute\('content', dark \? '#000000' : '#f5efe6'\);/s);
  assert.match(js, /if \(choice === 'auto'\) delete document\.documentElement\.dataset\.theme;\s*else document\.documentElement\.dataset\.theme = choice;\s*syncThemeColor\(\);/s);
  assert.match(manifest, /"theme_color": "#f5efe6"/);
  // Contrast audit: muted text colours meet readable contrast on bg/surface/elevated.
  assert.match(css, /--text-3: #7d6c5b;/);
  assert.match(css, /--text-3: #858585;/);
});

test('5.0.7: New chat footer row alignment/width and scroll-behind status-bar veil', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.match(views, /<div class="topic-card-footer">\s*<p class="topic-summary" data-topic-summary aria-live="polite"><\/p>\s*<div class="topic-card-actions">/s);
  assert.match(css, /\.new-chat-setup \{\s*width:\s*min\(100%, 880px\);\s*max-width:\s*880px;/s, 'New chat setup widens on desktop');
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.new-chat-setup \{\s*width:\s*100%;\s*max-width:\s*420px;\s*\}/s, 'phone New chat stays bounded');
  assert.match(css, /\.topic-card \{[^}]*max-width:\s*880px;/s);
  assert.match(css, /\.topic-input \{[^}]*min-height:\s*96px;/s);
  assert.match(css, /\.topic-card-footer \{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;[^}]*gap:\s*16px;/s);
  assert.match(css, /\.topic-summary \{[^}]*margin:\s*0;\s*padding:\s*0;\s*border-top:\s*0;/s);
  assert.match(css, /\.topic-card-actions \.pill\s*\{\s*margin:\s*0;\s*\}/s);
  assert.match(css, /\.new-chat-options \{[^}]*max-width:\s*880px;/s);
  assert.match(css, /form\.setup-collapsible \.chat-setup-row \{[^}]*max-width:\s*880px;/s);
  assert.match(css, /\.app::before \{[^}]*height:\s*calc\(var\(--safe-top\) \+ 16px\);[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*blur\(18px\) saturate\(1\.35\);[^}]*mask-image:\s*linear-gradient\(to bottom, #000 0%, #000 calc\(100% - 16px\), transparent 100%\);/s, 'scroll content blurs behind the full safe strip and fades below it');
  assert.match(render, /apple-mobile-web-app-status-bar-style" content="default"/);
  assert.match(render, /<meta name="theme-color" content="#f5efe6">/);
  assert.doesNotMatch(render, /theme-color" content="#faf6ee" media=|content="black-translucent"/);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.glass-composer-main \.composer \{\s*padding-right:\s*12px;\s*padding-bottom:\s*calc\(4px \+ var\(--safe-bottom\)\);\s*padding-left:\s*12px;\s*\}/s);
});

test('5.0.6: floating composer on desktop, Quick new glass composer, bare New chat topic card and clean safe top', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /<main class="main\$\{closeForm \? ' has-thread-close' : ''\} glass-composer-main" data-chat-id=/);
  assert.match(views, /<main class="main quick-new-main glass-composer-main">/);
  assert.match(views, /<div class="topic-card-actions">\s*\$\{attachmentInput\(\)\}\s*<button class="pill pill-primary send-btn"/s);
  assert.match(css, /\.glass-composer-main \.composer\s*\{[^}]*padding:\s*0 24px calc\(8px \+ var\(--safe-bottom\)\);/s, 'desktop glass composer bottom padding matches phone');
  assert.match(css, /\.glass-composer-main \.composer-row \.pill-primary \.send-label\s*\{\s*display:\s*none;\s*\}/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.pill-primary \.send-icon\s*\{\s*display:\s*block;/s);
  assert.match(css, /\.topic-card-actions \.send-btn \{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.topic-card-actions \.attach-toggle \{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.new-chat-main \.new-chat-form > \.composer\s*\{\s*padding:\s*0;\s*border-top:\s*0;\s*background:\s*transparent;\s*\}/s);
  assert.doesNotMatch(css, /--glass-bg:[^;]*;[^}]*\}\s*\n\s*\.app > \.main\[data-chat-id\]/);
  assert.match(css, /\.app::before \{[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*blur\(18px\) saturate\(1\.35\);/s);
  assert.match(css, /\.thread-empty \{[^}]*padding:\s*calc\(24px \+ var\(--safe-top\)\) 24px 24px;/s, 'empty new/quick chat threads reserve safe top without a bar');
  assert.match(js, /function readingReadableBounds\(thread\) \{[\s\S]*?var composer = document\.querySelector\('\.app > \.main > \.composer'\);[\s\S]*?var readableBottom = composerRect\.top - 16;[\s\S]*?bottom = readableBottom;/s, 'floating composer overlay bounds apply on desktop and mobile with a small readable guard');
  assert.match(js, /markProgrammaticThreadScroll\(thread, thread\.scrollTop\);\s*if \(!lockActive\) syncJumpLatest\(\);/s, 'composer overlay does not reconcile a reading lock before it is restored');
});

test('floating glass chat composer works on mobile and desktop with measured thread space', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var composerOverlay = \{ observer: null, target: null, bound: false, frame: 0 \};/);
  assert.match(js, /var composerOverlayMetrics = \{ chatId: '', thread: null, clientHeight: 0, composerHeight: 0, visibleHeight: 0 \};/);
  assert.match(js, /function composerBottomTrackingActive\(\)/);
  assert.match(js, /function syncComposerOverlaySpace\(forceBottom\)/);
  assert.match(js, /var thread = main \? main\.querySelector\('\.thread'\) : null;/);
  assert.doesNotMatch(js, /main\.querySelector\(':scope > \.thread'\)/, 'composer overlay must find .thread inside .thread-shell');
  assert.match(js, /composerOverlay\.observer\.observe\(thread\);/);
  assert.match(js, /var delta = prev\.visibleHeight - currentVisible;/);
  assert.match(js, /thread\.scrollTop = Math\.max\(0, Math\.min\(maxScroll, thread\.scrollTop \+ delta\)\);/);
  assert.match(js, /new ResizeObserver\(function \(\) \{/);
  assert.match(js, /main\.style\.setProperty\('--composer-space', value\);/);
  assert.match(js, /function setupComposerOverlay\(\)/);
  assert.match(js, /setupComposerOverlay\(\);/);
  assert.match(js, /resetComposerOverlay\(\);/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\/\* ---------- floating glass chat composer \(3\.0\.8; all screens in 5\.0\.6\) ---------- \*\//);
  assert.match(css, /\.glass-composer-main\s*\{[^}]*--composer-space:[^}]*--glass-bg:\s*color-mix\(in srgb, var\(--surface\) 76%, transparent\);[^}]*--glass-border:[^}]*--glass-shadow:/s);
  assert.match(css, /\.glass-composer-main \.composer\s*\{[^}]*position:\s*absolute;[^}]*padding:\s*0 24px calc\(8px \+ var\(--safe-bottom\)\);[^}]*border-top:\s*0;[^}]*background:\s*transparent;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.glass-composer-main \.composer\s*\{\s*padding-right:\s*12px;\s*padding-bottom:\s*calc\(4px \+ var\(--safe-bottom\)\);\s*padding-left:\s*12px;\s*\}/s);
  assert.match(css, /\.glass-composer-main \.composer > \*\s*\{\s*pointer-events:\s*auto;\s*\}/);
  assert.match(css, /\.glass-composer-main \.composer-row\s*\{[^}]*background:\s*transparent;/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.composer-input\s*\{[^}]*border-radius:\s*22px;[^}]*background:\s*var\(--glass-bg\);[^}]*-webkit-backdrop-filter:\s*blur\(20px\) saturate\(1\.35\);[^}]*backdrop-filter:\s*blur\(20px\) saturate\(1\.35\);/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.attach-toggle\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--glass-bg\);[^}]*backdrop-filter:\s*blur\(20px\) saturate\(1\.35\);/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.pill-primary\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.pill-primary \.send-label\s*\{\s*display:\s*none;\s*\}/s);
  assert.match(css, /\.glass-composer-main \.composer-row \.pill-primary \.send-icon\s*\{\s*display:\s*block;\s*width:\s*20px;\s*height:\s*20px;\s*\}/s);
  assert.match(css, /\.glass-composer-main \.composer \.composer-reply,\s*\.glass-composer-main \.composer \.banner,\s*\.glass-composer-main \.composer \.share-bar\s*\{[^}]*border-radius:\s*18px;[^}]*background:\s*var\(--glass-bg\);[^}]*backdrop-filter:\s*blur\(20px\) saturate\(1\.35\);/s);
  assert.match(css, /\.glass-composer-main \.composer \.move-line\s*\{[^}]*margin:\s*0 0 5px;[^}]*padding:\s*4px 0 5px;[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*none;[^}]*box-shadow:\s*none;/s, 'status row is bare, not a glass card');
  assert.match(css, /\.glass-composer-main \.thread\s*\{\s*padding-bottom:\s*calc\(var\(--composer-space\) \+ 16px\);\s*\}/s);
  assert.match(css, /\.glass-composer-main\.has-thread-close \.thread\s*\{\s*padding-bottom:\s*calc\(var\(--composer-space\) \+ 70px\);\s*\}/s);
  assert.match(css, /\.glass-composer-main \.thread-close-form\s*\{[^}]*bottom:\s*calc\(var\(--composer-space\) \+ 6px\);/s);
  assert.match(css, /\.glass-composer-main \.jump-latest,\s*\.glass-composer-main\.has-thread-close \.jump-latest\s*\{[^}]*bottom:\s*calc\(var\(--composer-space\) \+ 10px\);/s);
  assert.match(css, /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\)/);
  assert.match(css, /@media \(prefers-reduced-transparency: reduce\)\s*\{\s*\.glass-composer-main\s*\{\s*--glass-bg:\s*var\(--surface\);\s*\}/s);
  assert.match(js, /function chatThreadEl\(\) \{\s*return document\.querySelector\('\.app > \.main\.glass-composer-main \.thread'\);\s*\}/s);
  assert.match(js, /var main = document\.querySelector\('\.app > \.main\.glass-composer-main'\);\s*var composer = main \? main\.querySelector\(':scope > \.composer, :scope > \.new-chat-form > \.composer'\) : null;/s);
  assert.match(js, /if \(!main \|\| !composer\) \{/, 'composer overlay measures desktop and mobile');
});

test('chat and new-chat headers are hidden on desktop and mobile; first message starts at the top', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function mobileChatUi\(\)/);
  assert.doesNotMatch(js, /TITLE_HIDE_AFTER|TITLE_REVEAL_AFTER/, 'no threshold snap constants');
  for (const token of [
    'TITLE_GUARD_MS',
    'titleAutoHide',
    'setupThreadTitleAutoHide',
    'updateTitleAutoHide',
    'measureTitleHeader',
    'applyTitleOffset',
    'resetTitleOffset',
    'suppressTitleAutoHide',
    'flashChatHeaderInstant',
    'chat-title-hidden',
    'chat-header-instant',
  ]) {
    assert.ok(!js.includes(token), `scroll-linked title-hide code is gone: ${token}`);
  }
  assert.match(js, /function setupJumpLatest\(\) \{\s*var thread = document\.querySelector\('\.thread'\);\s*var button = document\.querySelector\('\[data-jump-latest\]'\);\s*if \(!thread \|\| !button\) return;/s);
  assert.match(js, /function updateChatComposerOpen\(forceOpen\)/);
  assert.match(js, /root\.classList\.toggle\('chat-composer-open', open\)/);
  assert.match(js, /if \(isComposerField\(event\.target\)\) updateChatComposerOpen\(true\);/);
  assert.match(js, /if \(\(wasKeyboardOpen && !keyboardOpen\) \|\| layoutGrew\) \{\s*updateChatComposerOpen\(false\);/s);
  assert.match(js, /function resetMobileChatHeaderUi\(\) \{\s*var root = document\.documentElement;\s*root\.classList\.remove\('chat-composer-open', 'keyboard-open'\);/s);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const headerless = css.slice(css.indexOf('/* ---------- chat/new-chat headerless layout, floating sidebar toggle, top loading line ---------- */'), css.indexOf('/* ---------- mobile floating glass chat composer (3.0.8) ---------- */'));
  assert.match(headerless, /\.app > \.main\[data-chat-id\] > \.thread-head,\s*\.app > \.main\.new-chat-main > \.thread-head,\s*\.app > \.main\.quick-new-main > \.thread-head\s*\{[^}]*position:\s*absolute;[^}]*top:\s*0;[^}]*height:\s*0;[^}]*padding:\s*0;[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*pointer-events:\s*none;/s);
  assert.match(headerless, /\.app > \.main\[data-chat-id\] > \.thread-head > \.pane-title,\s*\.app > \.main\[data-chat-id\] > \.thread-head > \.chat-number,\s*\.app > \.main\[data-chat-id\] > \.thread-head > a\.icon-btn,\s*\.app > \.main\.new-chat-main > \.thread-head > \.pane-title,[\s\S]*?display:\s*none !important;/s);
  assert.match(headerless, /\.app > \.main\[data-chat-id\] > \.thread-head > \.head-actions,\s*\.app > \.main\.new-chat-main > \.thread-head > \.head-actions,\s*\.app > \.main\.quick-new-main > \.thread-head > \.head-actions\s*\{[^}]*position:\s*static;[^}]*height:\s*0;[^}]*margin:\s*0;[^}]*padding:\s*0;/s);
  assert.match(headerless, /\.app > \.main\[data-chat-id\] > \.thread-head \.sync-indicator\s*\{\s*top:\s*var\(--safe-top\);\s*bottom:\s*auto;\s*z-index:\s*48;\s*\}/s);
  assert.match(headerless, /@media \(min-width: 721px\) \{[\s\S]*?\.sidebar-toggle\s*\{[^}]*position:\s*absolute;[^}]*top:\s*10px;[^}]*left:\s*10px;[^}]*width:\s*32px;[^}]*height:\s*32px;[^}]*pointer-events:\s*auto;/s, 'desktop floating sidebar toggle sits top-left of chat pane');
  assert.doesNotMatch(css, /html\.(?:chat-composer-open|keyboard-open) \.glass-composer-main \.composer \.move-line[\s\S]{0,120}display:\s*none;/, 'agent status row stays visible when keyboard/composer is open');
  assert.match(css, /html\.keyboard-open \.glass-composer-main \.composer,\s*html\.chat-composer-open \.glass-composer-main \.composer\s*\{\s*padding-bottom:\s*4px;\s*\}/s, 'phone keyboard drops home-indicator safe padding under the composer');
  assert.doesNotMatch(css, /--chat-title-space|--chat-title-offset|--chat-title-full-height|--chat-status-offset|--chat-status-progress|--chat-icon-offset|chat-status-hidden|chat-title-hidden|chat-header-instant/, 'scroll-hide style hooks are removed');
  assert.doesNotMatch(css, /\.app > \.main\[data-chat-id\] > \.thread-shell > \.thread\s*\{\s*padding-top:/s, 'thread keeps normal top padding with no title-bar reservation');
  assert.match(css, /\.glass-composer-main \.thread-close-form\s*\{[^}]*bottom:\s*calc\(var\(--composer-space\) \+ 6px\);\s*\}/s);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.glass-composer-main \.thread-close-form\s*\{\s*right:\s*14px;\s*\}/s);
  assert.match(css, /\.glass-composer-main \.jump-latest,\s*\.glass-composer-main\.has-thread-close \.jump-latest\s*\{\s*bottom:\s*calc\(var\(--composer-space\) \+ 10px\);\s*\}/s);
});

test('5.0.5: pill list header collapse, tab unread dots, top safe veil and compact status row', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');

  // Tab unread dots: server state, light/dark colors, active hide, client sync + live refresh.
  assert.match(views, /const tabHasUnread = \{\s*quick: quickChats\.some[\s\S]*?private: privateChats\.some[\s\S]*?public: publicChats\.some[\s\S]*?docs: false,\s*\};/);
  assert.match(views, /class="chat-tab\$\{activeTab === name \? ' is-active' : ''\}\$\{hasUnread \? ' has-unread' : ''\}"/);
  assert.match(views, /<span class="chat-tab-dot" data-tab-unread-dot aria-hidden="true"><\/span>/);
  assert.match(views, /aria-label="\$\{label\} — new messages"/);
  assert.match(css, /\.chat-tab-dot\s*\{\s*display:\s*inline-block;[^}]*width:\s*6px;\s*height:\s*6px;\s*border-radius:\s*50%;\s*background:\s*#111111;\s*\}/s);
  assert.match(css, /\.chat-tab\.is-active \.chat-tab-dot\s*\{\s*display:\s*none;\s*\}/s);
  assert.match(css, /:root\[data-theme="dark"\] \.chat-tab-dot\s*\{\s*background:\s*#ffffff;\s*\}/s);
  assert.match(css, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\) \.chat-tab-dot\s*\{\s*background:\s*#ffffff;\s*\}\s*\}/s);
  assert.match(js, /function syncTabUnreadDots\(sidebar\) \{[\s\S]*?panel\.querySelector\('\.chat-row-shell\.has-unread'\)/s);
  assert.match(js, /if \(hasUnread && !dot\) \{[\s\S]*?dot\.className = 'chat-tab-dot';[\s\S]*?btn\.appendChild\(dot\);/s);
  assert.match(js, /syncTabUnreadDots\(\);/);
  assert.match(js, /syncTabUnreadDots\(sidebar\);/);

  // Pill-active mobile list hides its sidebar title bar while preserving the pill and search.
  assert.match(css, /body\.mobile-nav-pill-active:not\(\.sidebar-search-open\) \.sidebar-head,\s*\.nav-snapshot\.sidebar\.nav-snapshot-pill \.sidebar-head\s*\{[^}]*position:\s*absolute;[^}]*height:\s*0;[^}]*padding:\s*0;[^}]*border:\s*0;[^}]*overflow:\s*visible;/s);
  assert.match(css, /body\.mobile-nav-pill-active:not\(\.sidebar-search-open\) \.sidebar-head > \.wordmark,\s*\.nav-snapshot\.sidebar\.nav-snapshot-pill \.sidebar-head > \.wordmark\s*\{\s*display:\s*none !important;\s*\}/s);
  assert.match(css, /body\.mobile-nav-pill-active:not\(\.sidebar-search-open\) \.chat-tabs,\s*\.nav-snapshot\.sidebar\.nav-snapshot-pill \.chat-tabs\s*\{\s*padding-top:\s*calc\(6px \+ var\(--safe-top\)\);\s*\}/s);
  assert.match(js, /if \(selector === '\.sidebar' && clone\.querySelector\('\.head-actions\[data-mobile-nav-pill="1"\]'\)\) clone\.classList\.add\('nav-snapshot-pill'\);/);

  // Headerless New chat + app-only safe-area viewport + translucent fade veil.
  assert.match(views, /<main class="main new-chat-main">/);
  assert.match(render, /safeArea = false/);
  assert.match(render, /interactive-widget=resizes-content\$\{safeArea \? ', viewport-fit=cover' : ''\}/);
  assert.match(views, /safeArea: true,/);
  assert.match(css, /:root \{[\s\S]*?--safe-top: env\(safe-area-inset-top, 0px\);[\s\S]*?\}/s);
  assert.match(css, /\.pane-head \{[^}]*height:\s*calc\(61px \+ var\(--safe-top\)\);\s*padding:\s*var\(--safe-top\) 14px 0 8px;/s);
  assert.match(css, /\.thread \{[^}]*padding:\s*calc\(18px \+ var\(--safe-top\)\) 24px 16px;/s);
  assert.match(css, /\.app::before \{[^}]*height:\s*calc\(var\(--safe-top\) \+ 16px\);[^}]*background:\s*transparent;[^}]*backdrop-filter:\s*blur\(18px\) saturate\(1\.35\);[^}]*mask-image:\s*linear-gradient\(to bottom, #000 0%, #000 calc\(100% - 16px\), transparent 100%\);/s);
  assert.doesNotMatch(css, /\.app::before \{[^}]*background:\s*linear-gradient/s, 'safe-area veil has no colored bar gradient');
  assert.doesNotMatch(css, /@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{\s*@media \(max-width: 720px\), \(hover: none\) and \(pointer: coarse\) \{\s*\.app::before \{/s, 'no opaque fallback bar');

  // Compact bare one-line status row + three-dot centered above Send.
  assert.match(css, /\.move-line \{\s*display:\s*flex;\s*align-items:\s*center;\s*flex-wrap:\s*nowrap;[^}]*min-height:\s*0;\s*margin-bottom:\s*4px;\s*padding:\s*4px 0 5px;\s*\}/s);
  assert.match(css, /\.chat-actions-toggle \{[^}]*height:\s*18px;[^}]*display:\s*flex;[^}]*align-items:\s*center;\s*justify-content:\s*center;/s);
  assert.match(css, /\.chat-actions-toggle::after \{\s*content:\s*"";\s*position:\s*absolute;\s*inset:\s*-11px -8px;\s*\}/s);
  assert.match(js, /function syncComposerSendWidth\(\) \{[\s\S]*?main\.style\.setProperty\('--composer-send-width', value\);/s);
  assert.match(js, /syncComposerSendWidth\(\);/);
  assert.match(css, /body\.mobile-nav-pill-active \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\][\s\S]*?position:\s*fixed;/, 'pill stays fixed inside the collapsed header');
});

test('composer Enter sends on desktop, adds newlines on touch/mobile, without a hint line', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Enter hint room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<textarea class="composer-input" name="body" rows="1" maxlength="8000" placeholder="Write to the chat" aria-label="Message" required>/);
  assert.doesNotMatch(thread.text, /composer-hint|data-composer-hint|Enter to send/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function composerEnterAddsNewline\(\)/);
  assert.match(js, /window\.matchMedia\('\(max-width: 720px\), \(hover: none\) and \(pointer: coarse\)'\)\.matches/);
  assert.match(js, /if \(event\.key !== 'Enter' \|\| event\.isComposing\) return;/);
  assert.match(js, /if \(event\.shiftKey \|\| composerEnterAddsNewline\(\)\) return;/);
  assert.match(js, /if \(!form\._relaySubmitting && !form\._attachUploading && field\.value\.trim\(\) !== ''\) form\.requestSubmit\(\);/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.composer-hint/);
});

test('reply composer reveal and phone keyboard viewport are wired', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const start = await browser.request('/start');
  assert.match(start.text, /<meta name="viewport" content="width=device-width, initial-scale=1, interactive-widget=resizes-content, viewport-fit=cover">/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function revealReplyComposer\(\)/);
  assert.match(js, /target\.scrollIntoView\(\{ block: 'end', inline: 'nearest', behavior: 'auto' \}\)/);
  assert.match(js, /window\.requestAnimationFrame\(reveal\)/);
  const setupReply = /function setupReply\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  const replyClick = setupReply.slice(setupReply.indexOf("var trigger = event.target.closest('[data-reply-trigger]')"));
  assert.doesNotMatch(replyClick, /preventScroll: true/, 'reply click lets the browser bring the focused composer into view');
  assert.match(replyClick, /syncReplyBar\(\);\s*revealReplyComposer\(\);/);
  assert.match(js, /function setupVisualViewport\(\)/);
  assert.match(js, /var keyboardOpen = layoutHeight - vv\.height > 90;/);
  assert.match(js, /vv\.addEventListener\('resize', schedule\)/);
  assert.match(js, /vv\.addEventListener\('scroll', schedule\)/);
  assert.match(js, /setupReply\(\);\s*setupPendingSendRecovery\(\);\s*setupVisualViewport\(\);/);
  assert.match(js, /function threadNearBottom\(thread\)/);
  assert.match(js, /function syncThreadScrollState\(\)/);
  assert.match(js, /var pinThread = Boolean\(thread && !lockActive && \(threadScrollState\.atBottom \|\| threadScrollState\.composerFocusPin\)\);/);
  assert.match(js, /document\.addEventListener\('focusin', function \(event\) \{[\s\S]*?composer-row \.composer-input, \.paste-form \.composer-input/);
  assert.match(js, /threadScrollState\.composerFocusPin = threadScrollState\.atBottom \|\| threadNearBottom\(thread\);/);
  assert.match(js, /if \(pinThread\) \{\s*thread\.scrollTop = thread\.scrollHeight;\s*threadScrollState\.atBottom = true;/);
  assert.match(js, /restoreThreadScrollSnapshot\(anchor, true\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /html\.keyboard-open \.app\s*\{[^}]*position:\s*fixed;[^}]*top:\s*var\(--relay-visual-top, 0px\);[^}]*right:\s*0;[^}]*left:\s*0;[^}]*height:\s*var\(--relay-visual-height, 100dvh\);/s);
});

test('HTML, JS, CSS and JSON are compressed and the service worker caches versioned static assets only', async (t) => {
  const base = await startApp(t);
  const jsRes = await fetch(`${base}/relay.js`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(jsRes.status, 200);
  assert.equal(jsRes.headers.get('content-encoding'), 'gzip');
  assert.match(jsRes.headers.get('vary') || '', /Accept-Encoding/i);
  const cssRes = await fetch(`${base}/styles.css`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(cssRes.headers.get('content-encoding'), 'gzip');
  const page = await fetch(`${base}/login`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(page.headers.get('content-encoding'), 'gzip');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /var ASSET_CACHE = 'relay-assets-' \+ SW_VERSION;/);
  assert.match(sw, /caches\.open\(ASSET_CACHE\)/);
  assert.match(sw, /request\.mode === 'navigate' \|\| request\.destination === 'document'/);
  assert.match(sw, /url\.pathname\.indexOf\('\/api\/'\) === 0/);
  assert.match(sw, /caches\.match\(request\)/);
  assert.match(sw, /key !== ASSET_CACHE/);
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.match(render, /<meta name="relay-asset-version" content="\$\{v\}">/);
});

test('chat pane prefetch returns only the thread fragment and does not mark the chat read', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Pane prefetch room', who_starts: String(muse.id) },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Pane prefetch room', body: 'Latest agent update for the pane.' }),
  });
  assert.equal(posted.status, 201);
  const unreadBefore = db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id;

  const pane = await browser.request(`/chats/${chatId}/pane`);
  assert.equal(pane.status, 200);
  assert.match(pane.headers.get('content-type'), /^text\/html/);
  assert.equal(pane.headers.get('cache-control'), 'no-store');
  const trimmed = pane.text.trim();
  assert.match(trimmed, /^<main class="main[^"]*" data-chat-id="\d+">[\s\S]*<\/main>$/);
  assert.match(trimmed, /Latest agent update for the pane\./);
  assert.match(trimmed, /data-sync-indicator/);
  assert.doesNotMatch(trimmed, /class="app"|<aside class="sidebar"|data-app-skeleton|<script/, 'pane prefetch returns only the thread main fragment');
  assert.equal(
    db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id,
    unreadBefore,
    'prefetching a pane does not mark the chat read',
  );
  const list = await browser.request('/start');
  assert.match(list.text, /<span class="chat-unread" title="1 new message" aria-label="1 new message">1<\/span>/);

  const missing = await browser.request('/chats/999999/pane');
  assert.equal(missing.status, 404);
  const signedOut = client(base);
  const unauth = await signedOut.request(`/chats/${chatId}/pane`);
  assert.equal(unauth.status, 302);
  assert.equal(unauth.location, '/login');

  const opened = await browser.request(`/chats/${chatId}`);
  assert.equal(opened.status, 200);
  assert.match(
    opened.text,
    /class="head-actions">\s*<span class="sync-indicator line-loader" data-sync-indicator role="status" aria-live="polite" hidden><span class="sr-only">Updating chat…<\/span><\/span>\s*<button class="icon-btn sidebar-toggle"/,
    'the catch-up line indicator is rendered hidden right before the hide-sidebar control',
  );
  assert.match(opened.text, /Latest agent update for the pane\./);
});

test('chat pane prefetch is lightweight, idle and non-blocking; catch-up spinner stays wired', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var PANE_PREFETCH_CONCURRENCY = 1;/);
  assert.match(js, /function prefetchAllowed\(\)[\s\S]*?connection\.saveData[\s\S]*?effectiveType/);
  assert.match(js, /function schedulePanePrefetch\(delay\)[\s\S]*?if \(!relayAppReady \|\| !document\.querySelector\('\.app'\) \|\| !prefetchAllowed\(\)\) return;/);
  assert.match(js, /fetch\('\/chats\/' \+ encodeURIComponent\(id\) \+ '\/pane'/);
  const fetchPrefetch = /function fetchChatPanePrefetch\(id\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.doesNotMatch(fetchPrefetch, /innerHTML|template\.content|createElement\('template'\)/, 'prefetch stores HTML strings without DOM parsing on the main thread');
  assert.match(js, /requestIdleCallback/);
  assert.match(js, /function prefetchTabOrder\(\) \{\s*if \(activeChatTab === 'quick'\) return \['quick', 'private', 'public'\];\s*if \(activeChatTab === 'public'\) return \['public', 'private', 'quick'\];\s*return \['private', 'public', 'quick'\];\s*\}/s);
  assert.match(js, /var SYNC_INDICATOR_DELAY_MS = 150;/);
  assert.match(js, /function startChatSyncIndicator\(chatId\)/);
  assert.match(js, /chatSyncState\.pendingChatId = chatId;/);
  assert.match(js, /function cancelChatSyncIndicator\(\)/);
  assert.match(js, /schedulePanePrefetch\(0\);/);
  assert.match(js, /setupLiveUpdates\(\);\s*markRelayReady\(\);/s);
  assert.match(js, /function openChatByFetch\(url, opts\)/);
  assert.match(js, /function loadEarlierMessages\(link\)/);
  assert.match(js, /async function applyLiveChatFragments\(finalUrl, data, chatId, seq\)/);
  assert.match(js, /function replaceSidebarHtml\(html(?:, opts)?\)/);
  assert.match(js, /function registerRelayServiceWorker\(\)/);
  assert.match(js, /navigator\.serviceWorker\.register\(url, \{ scope: '\/', updateViaCache: 'none' \}\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.thread-head\s*\{\s*position:\s*relative;\s*\}/);
  assert.match(css, /\.thread-head \.sync-indicator,\s*\.sidebar-head > \.sidebar-sync\s*\{[^}]*position:\s*absolute;[^}]*right:\s*0;[^}]*bottom:\s*0;[^}]*left:\s*0;[^}]*display:\s*block;[^}]*height:\s*2px;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.line-loader\s*\{[^}]*width:\s*24px;[^}]*height:\s*2px;[^}]*overflow:\s*hidden;[^}]*background:\s*color-mix\(in srgb, var\(--text-3\) 14%, transparent\);/s);
  assert.match(css, /\.line-loader::after\s*\{[^}]*width:\s*45%;[^}]*animation:\s*line-loader-slide 1\.05s ease-in-out infinite;/s);
  assert.match(css, /@keyframes line-loader-slide\s*\{[^}]*translateX\(-100%\);[^}]*\}\s*100%\s*\{[^}]*translateX\(223%\);/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.line-loader::after\s*\{[^}]*animation:\s*none;[^}]*transform:\s*none;[^}]*left:\s*25%;[^}]*width:\s*50%;/s);
  assert.doesNotMatch(css, /\.sync-spinner|@keyframes sync-spin\b/, 'no circular sync spinner CSS remains');
  assert.match(css, /\.load-earlier\s*\{[^}]*min-height:\s*44px;[^}]*border-radius:\s*999px;/s);
  assert.match(css, /\.route-loader\s*\{[^}]*position:\s*fixed;[^}]*top:\s*env\(safe-area-inset-top, 0px\);[^}]*right:\s*0;[^}]*left:\s*0;[^}]*height:\s*2px;[^}]*pointer-events:\s*none;/s, 'route loader is a full-width top line with no layout space');
  assert.doesNotMatch(css, /\.route-spinner|route-loading/, 'old route spinner and hamburger hiding are removed');
  assert.match(js, /function startRouteLoader\(\)/);
  assert.match(js, /function finishRouteLoader\(state\)/);
  assert.match(js, /node\.className = 'route-loader line-loader';/);
  assert.match(js, /state\.node = node;\s*\}, SYNC_INDICATOR_DELAY_MS\);/s, 'route line appears only after the shared indicator delay');
  assert.doesNotMatch(js, /syncRouteLoadingClass|route-spinner|route-loading/);
});

test('Jump to latest is a bare down-arrow glyph with no circular pill or surface', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.jump-latest\s*\{[^}]*display:\s*inline-flex;[^}]*width:\s*40px;[^}]*height:\s*40px;[^}]*border:\s*0;[^}]*background:\s*transparent;[^}]*box-shadow:\s*none;/s, 'jump-latest is a bare glyph with a 40px desktop hit target');
  assert.doesNotMatch(css, /\.jump-latest\s*\{[^}]*background:\s*var\(--elev\)/s, 'no solid pill behind jump-latest');
  assert.match(css, /\.jump-latest,\s*\.main\.has-thread-close \.jump-latest\s*\{[^}]*left:\s*50%;[^}]*transform:\s*translateX\(-50%\);[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/s, 'centred jump-latest has no pill');
  assert.match(css, /\.jump-latest:hover,\s*\.jump-latest:focus-visible,\s*\.main\.has-thread-close \.jump-latest:hover,\s*\.main\.has-thread-close \.jump-latest:focus-visible\s*\{\s*background:\s*transparent;\s*border:\s*0;\s*box-shadow:\s*none;\s*color:\s*var\(--text\);\s*\}/s, 'hover/focus keep the glyph bare');
  assert.ok(css.indexOf('.jump-latest:hover') > css.indexOf('.pill-quiet:hover'), 'jump-latest hover rule comes after the quiet-pill rule so it wins');
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.jump-latest\s*\{\s*width:\s*44px;\s*height:\s*44px;\s*\}[\s\S]*?\.jump-latest svg\s*\{\s*width:\s*20px;\s*height:\s*20px;\s*\}/s, 'mobile down-arrow target is 44px');
});

test('touch targets are enlarged across header, row and popover icon controls', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.icon-btn\s*\{[^}]*width:\s*41px;[^}]*height:\s*41px;/s, 'desktop icon buttons grow ~20% from 34px to 41px');
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\)\s*\{\s*\.icon-btn\s*\{\s*width:\s*44px;\s*height:\s*44px;\s*\}\s*\}/s, 'touch pointers get 44px icon buttons');
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.icon-btn\s*\{\s*width:\s*44px;\s*height:\s*44px;\s*\}/s, 'phone header icons use 44px targets');
  assert.doesNotMatch(css, /\.icon-btn\s*\{\s*width:\s*(?:30|32|34)px;/, 'old small icon button sizes are gone');
  assert.match(css, /@media \(max-width: 380px\)\s*\{\s*\.pane-head\.sidebar-head\s*\{[^}]*padding:\s*var\(--safe-top\) 2px 0 6px;[^}]*gap:\s*2px;[^}]*\}[\s\S]*?\.sidebar-head \.wordmark\s*\{[^}]*font-size:\s*19px;[^}]*\}/s, 'narrow header still keeps spacing tweaks');
  assert.doesNotMatch(css, /@media \(max-width: 380px\)\s*\{[^}]*\.icon-btn\s*\{/s, 'narrow width no longer shrinks icon buttons to 30px');

  const checks = [
    [/\.chat-row-more\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.chat-row-more desktop 34px'],
    [/@media \(max-width: 720px\)\s*\{[\s\S]*?\.chat-row-more\s*\{\s*width:\s*38px;\s*height:\s*38px;/s, '.chat-row-more mobile 38px'],
    [/\.doc-download\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.doc-download desktop 34px'],
    [/@media \(max-width: 720px\)\s*\{[\s\S]*?\.doc-download\s*\{[^}]*width:\s*38px;[^}]*height:\s*38px;/s, '.doc-download mobile 38px'],
    [/\.chat-group-add\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.chat-group-add desktop 34px'],
    [/\.new-group-close\s*\{\s*width:\s*32px;\s*height:\s*32px;/s, '.new-group-close desktop 32px'],
    [/@media \(max-width: 720px\)\s*\{[\s\S]*?\.new-group-close\s*\{\s*width:\s*38px;\s*height:\s*38px;/s, '.new-group-close mobile 38px'],
    [/\.text-size-btn\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.text-size-btn desktop 34px'],
    [/@media \(max-width: 720px\)\s*\{[\s\S]*?\.text-size-btn\s*\{\s*width:\s*38px;\s*height:\s*38px;/s, '.text-size-btn mobile 38px'],
    [/\.composer-reply-cancel\s*\{[^}]*width:\s*32px;[^}]*height:\s*32px;/s, '.composer-reply-cancel desktop 32px'],
    [/\.composer-reply-cancel\s*\{\s*width:\s*38px;\s*height:\s*38px;/s, '.composer-reply-cancel mobile 38px'],
    [/\.participant-arrow\s*\{[^}]*width:\s*26px;[^}]*height:\s*36px;/s, '.participant-arrow desktop 26x36 bare glyph'],
    [/@media \(max-width: 720px\)[\s\S]*?\.participant-arrow\s*\{\s*width:\s*24px;\s*height:\s*36px;\s*\}/s, '.participant-arrow mobile 24x36 bare glyph'],
    [/\.chat-actions-toggle\s*\{[^}]*width:\s*100%;[^}]*height:\s*18px;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;/s, '.chat-actions-toggle matches status text line height'],
    [/\.chat-actions-toggle::after\s*\{\s*content:\s*"";\s*position:\s*absolute;\s*inset:\s*-11px -8px;\s*\}/s, '.chat-actions-toggle keeps an invisible touch target'],
    [/\.share-trigger\s*\{[^}]*height:\s*40px;/s, '.share-trigger height 40px'],
    [/\.msg-reply-btn,\s*\.msg-copy-btn\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.msg-reply-btn and .msg-copy-btn desktop 34px'],
    [/\.msg-react-btn\s*\{[^}]*width:\s*34px;[^}]*height:\s*34px;/s, '.msg-react-btn desktop 34px'],
    [/\.msg-delete-btn\s*\{[^}]*min-width:\s*34px;[^}]*height:\s*34px;[^}]*padding:\s*0 8px;/s, '.msg-delete-btn desktop 34px'],
    [/@media \(max-width: 720px\)\s*\{\s*\.msg-reply-btn,\s*\.msg-copy-btn,\s*\.msg-react-btn\s*\{\s*width:\s*38px;\s*height:\s*38px;\s*\}\s*\.msg-delete-btn\s*\{\s*min-width:\s*38px;\s*height:\s*38px;\s*padding:\s*0 10px;\s*\}\s*\}/s, 'message header actions including copy are 38px on phone'],
    [/\.msg-reply-btn svg,\s*\.msg-copy-btn svg\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/s, 'reply and copy icons are 18px'],
    [/\.msg-react-btn svg\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/s, '.msg-react-btn icon is 18px'],
    [/\.msg-delete-btn svg\s*\{[^}]*width:\s*18px;[^}]*height:\s*18px;/s, '.msg-delete-btn icon is 18px'],
  ];
  for (const [re, label] of checks) assert.match(css, re, label);
});

test('header icon buttons use the bare Workspace glyph hover while action buttons keep their fills', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.pane-head > \.head-actions > \.icon-btn,\s*\.pane-head > \.head-actions > \.menu > summary\.icon-btn,\s*\.pane-head > \.icon-btn\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--text-2\);[^}]*opacity:\s*0\.75;[^}]*transition:\s*color 0\.15s ease, opacity 0\.15s ease;/s);
  assert.match(css, /\.pane-head > \.head-actions > \.icon-btn:hover,[\s\S]*?\.pane-head > \.icon-btn:focus-visible\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--text\);[^}]*opacity:\s*1;/s);
  assert.match(css, /\.sidebar-head > \.search-bar-overlay > \.search-close-btn\s*\{[^}]*background:\s*transparent;[^}]*color:\s*var\(--text-2\);[^}]*opacity:\s*0\.75;/s);
  assert.match(css, /\.icon-btn:hover\s*\{[^}]*background:\s*var\(--control-hover\);/s, 'non-header action icons keep their hover fill');
  assert.match(css, /\.msg-delete-btn:hover,\s*\.msg-delete-btn:focus-visible\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--red\) 12%, transparent\);/s, 'delete/confirm hover surfaces stay unchanged');
  assert.match(css, /\.msg-delete-btn\.is-confirm\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--red\) 14%, transparent\);/s, 'confirm keeps the Workspace-style tinted surface');
});

test('PWA resume, push messages and list-back refresh chat-list unread badges without reload', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(js, /function openLiveSource\(reopen\)/);
  assert.match(js, /liveState\.sse\.readyState === 2/);
  assert.match(js, /function requestResumeRefresh\(delay\)/);
  assert.match(js, /function runResumeRefresh\(\)/);
  assert.match(js, /if \(liveState\.loading\) \{\s*requestSeq \+= 1;\s*liveState\.loading = false;\s*\}/s);
  assert.match(js, /runLiveRefresh\(true\);/);
  assert.match(js, /runLiveRefresh\(force\)/);
  assert.match(js, /cache: 'no-store',\s*headers: \{ Accept: 'text\/html', 'X-Relay-Client': CLIENT_ID \}/s);
  assert.match(js, /document\.addEventListener\('visibilitychange'/);
  assert.match(js, /window\.addEventListener\('focus'/);
  assert.match(js, /window\.addEventListener\('pageshow'/);
  assert.match(js, /window\.addEventListener\('online'/);
  assert.match(js, /navigator\.serviceWorker\.addEventListener\('message', handleLivePushMessage\)/);
  assert.match(js, /data\.type !== 'relay-push'/);
  const popToPhoneList = /function popToPhoneList\(opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(popToPhoneList, /syncPresence\(\);\s*requestResumeRefresh\(0\);/);
  assert.match(sw, /client\.postMessage\(\{ type: 'relay-push', chatId: data\.chatId \?\? null, messageId: data\.messageId \?\? null, url: url \}\)/);
  assert.match(sw, /var openMessage = \{ type: 'relay-push', url: url, chatId: chatId, messageId: messageId, open: true \};/);
  assert.match(sw, /if \(clientUrl\.pathname === target\.pathname && !clientUrl\.search\) return;/);
});

test('New group icon sits in the sidebar header with a compact keyboard popover and hides on Docs', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const page = await browser.request('/start');
  const sidebarHead = /<header class="pane-head sidebar-head">([\s\S]*?)<\/header>/.exec(page.text)[1];
  const actions = /<div class="head-actions">([\s\S]*?)<div class="search-bar-overlay"/.exec(sidebarHead)[1];
  const searchAt = actions.indexOf('data-action="open-search"');
  const newChatAt = actions.indexOf('data-new-chat-link');
  const newGroupAt = actions.indexOf('data-new-group-menu');
  const menuAt = actions.indexOf('data-action="open-sidebar-menu"');
  assert.ok(searchAt >= 0 && searchAt < newChatAt && newChatAt < newGroupAt && newGroupAt < menuAt, 'header order is Search, New chat, New group, menu');
  assert.match(actions, /data-new-group-menu[\s\S]*?<summary class="icon-btn new-group-toggle" aria-label="New group" title="New group">/);
  assert.match(actions, /<button type="button" class="icon-btn sidebar-menu-toggle" data-action="open-sidebar-menu" aria-label="Menu" title="Menu" aria-expanded="false" aria-controls="sidebar-menu"><svg/);
  assert.doesNotMatch(actions, /class="list-menu"|data-group-picker-modal/);

  const groupMenu = /<details class="menu new-group-menu" data-new-group-menu>([\s\S]*?)<\/details>/.exec(actions)[1];
  assert.match(groupMenu, /data-new-group-close aria-label="Close" title="Close"/);
  assert.match(groupMenu, /<form method="post" action="\/groups" data-new-group-form>/);
  assert.match(groupMenu, /name="csrf" value="[^"]+"/);
  assert.match(groupMenu, /name="return_to" value="\/start"/);
  assert.match(groupMenu, /name="created_tab" value="private" data-new-group-tab/);
  assert.match(groupMenu, /<input name="name" maxlength="60" required placeholder="Group name" aria-label="Group name" autocomplete="off">/);
  assert.match(groupMenu, /<button class="pill pill-primary new-group-submit" type="submit" data-busy-label="Creating…">Create<\/button>/);
  assert.doesNotMatch(groupMenu, />Cancel<\/button>/, 'popover uses the close X only');
  assert.doesNotMatch(page.text, /data-group-toolbar|chat-group-create/, 'old panel toolbar is gone');

  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.match(render, /folder_plus: '<g stroke-width="1\.45"><mask id="folder-plus-badge-mask"/);
  assert.match(render, /<path d="M18\.2 6\.17V10\.67M15\.95 8\.42H20\.45" fill="none" stroke="black" stroke-width="1\.15" stroke-linecap="round"\/>/);
  assert.match(render, /<path d="M12\.72 6\.99H9\.14L5\.8 5\.55H2\.28Q1\.98 5\.55 1\.98 5\.85V17\.69Q1\.98 18\.44 2\.73 18\.44H17\.45Q18\.2 18\.44 18\.2 17\.69V14\.38"\/><path d="M4\.36 9\.37H12\.48"\/>/);
  assert.match(render, /<circle cx="18\.2" cy="8\.42" r="4\.06" fill="currentColor" stroke="none" mask="url\(#folder-plus-badge-mask\)"\/><\/g>'/);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupNewGroupMenu\(\)/);
  assert.match(js, /setupNewGroupMenu\(\);/);
  assert.match(js, /var newGroupMenu = document\.querySelector\('\[data-new-group-menu\]'\);/);
  assert.match(js, /var canGroup = activeChatTab === 'private' \|\| activeChatTab === 'public';/);
  assert.match(js, /newGroupMenu\.hidden = !canGroup;/);
  assert.match(js, /if \(!canGroup\) newGroupMenu\.removeAttribute\('open'\);/);
  assert.match(js, /groupTab\.value = activeChatTab;/);
  assert.match(js, /tabInput\.value = activeChatTab === 'public' \? 'public' : 'private';/);
  assert.match(js, /if \(input\) input\.focus\(\{ preventScroll: true \}\);/);
  assert.doesNotMatch(js, /chat-group-create|data-group-create-cancel/, 'old toolbar handler is removed');

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.chat-panel-toolbar|\.chat-group-create|\.chat-group-new-btn/);
  assert.match(css, /\.new-group-menu\[hidden\]\s*\{\s*display:\s*none;\s*\}/);
  assert.match(css, /\.pane-head details\.new-group-menu:not\(\[hidden\]\)\s*\{\s*display:\s*block;\s*\}/);
  assert.match(css, /\.new-group-panel\s*\{[^}]*width:\s*272px;[^}]*max-width:\s*calc\(100vw - 20px\);/s);
  assert.match(css, /@media \(max-width: 720px\)\s*\{\s*\.new-group-panel\s*\{\s*width:\s*min\(272px,\s*calc\(100vw - 20px\)\);\s*\}/s);
});

test('pressing N opens a keyboard-friendly group chooser before New chat', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const before = await browser.request('/start');
  assert.doesNotMatch(before.text, /data-group-picker-modal/, 'no group chooser when no groups exist');

  const createGroup = async (name) => {
    const res = await browser.request('/groups', {
      method: 'POST',
      form: { csrf, name, created_tab: 'private', return_to: '/start' },
    });
    assert.equal(res.status, 302);
    const page = await browser.request('/start');
    const section = [...page.text.matchAll(/<section class="chat-group" data-group-id="(\d+)"[\s\S]*?<\/section>/g)]
      .find((match) => match[0].includes(`<span class="chat-group-name">${name}</span>`));
    return section[1];
  };
  const gammaId = await createGroup('Gamma');
  const betaId = await createGroup('2 Beta');
  const alphaId = await createGroup('Alpha');

  const page = await browser.request('/start');
  assert.match(page.text, /<div class="modal-backdrop" data-group-picker-modal hidden>/);
  assert.match(page.text, /role="dialog" aria-modal="true" aria-labelledby="new-chat-group-title"/);
  assert.match(page.text, /<h2 id="new-chat-group-title">New chat<\/h2>/);
  assert.match(page.text, /Choose a group for this chat\./);
  assert.match(page.text, /data-group-picker-close/);
  assert.doesNotMatch(page.text, /data-group-picker-cancel|new-chat-group-actions/, 'close X is the only dismiss control');

  const modalStart = page.text.indexOf('data-group-picker-modal');
  const modalEnd = page.text.indexOf('data-shorten-modal', modalStart);
  const modal = page.text.slice(modalStart, modalEnd);
  assert.doesNotMatch(modal, /new-chat-group-go|new-chat-group-chevron/, 'picker rows have no misleading chevron');
  assert.deepEqual([...modal.matchAll(/<span class="new-chat-group-name">([^<]+)<\/span>/g)].map((m) => m[1]), [
    'No group',
    '2 Beta',
    'Alpha',
    'Gamma',
  ]);
  assert.deepEqual(
    [...modal.matchAll(/<a class="new-chat-group-option" role="menuitem" href="([^"]+)" data-group-picker-option data-group-id="([^"]*)"/g)].map((m) => [m[1], m[2]]),
    [
      ['/new', ''],
      [`/new?group=${betaId}`, betaId],
      [`/new?group=${alphaId}`, alphaId],
      [`/new?group=${gammaId}`, gammaId],
    ],
  );

  const shortcuts = require('./public/shortcuts');
  const newChat = shortcuts.groups.flatMap((group) => group.items).find((item) => item.id === 'new-chat');
  assert.equal(newChat.action, 'New chat — choose a group');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function openNewChatGroupChooser\(\)/);
  assert.match(js, /function closeNewChatGroupChooser\(restoreFocus\)/);
  assert.match(js, /function setupNewChatGroupChooser\(\)/);
  assert.match(js, /'data-group-picker-modal'/);
  assert.match(js, /if \(item\.id === 'new-chat'\) \{\s*if \(hasOpenModal\(\) \|\| document\.body\.classList\.contains\('sidebar-menu-open'\)\) return;\s*event\.preventDefault\(\);\s*openNewChatGroupChooser\(\);/s);
  assert.match(js, /if \(item\.id === 'escape'\) \{\s*if \(closeNewChatGroupChooser\(true\)\) \{/s);
  assert.match(js, /event\.key !== 'ArrowDown' && event\.key !== 'ArrowUp' && event\.key !== 'Home' && event\.key !== 'End'/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.new-chat-group-option:focus-visible\s*\{[^}]*box-shadow:\s*inset 0 0 0 1\.5px var\(--text-2\);/s);
  assert.doesNotMatch(css, /\.new-chat-group-go\b/);
  assert.match(css, /\.new-chat-group-options\s*\{[^}]*max-height:\s*min\(50dvh,\s*340px\);[^}]*overflow-y:\s*auto;/s);
});

test('sidebar search is a header icon overlay and the phone attach icon is centered', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const page = await browser.request('/start');
  assert.doesNotMatch(page.text, /class="filter-row"/, 'the permanent search row is gone');
  const head = /<header class="pane-head sidebar-head">([\s\S]*?)<\/header>/.exec(page.text)[1];
  const searchBtn = head.indexOf('data-action="open-search"');
  const newBtn = head.indexOf('href="/new"');
  assert.ok(searchBtn !== -1 && newBtn !== -1 && searchBtn < newBtn, 'search icon sits before New chat');
  assert.match(head, /class="search-bar-overlay" id="sidebar-search" data-sidebar-search role="search" aria-hidden="true" inert/);
  assert.match(head, /<div class="search-bar-overlay"[^>]*>\s*<input id="chat-filter" type="search" placeholder="Search chats"[^>]*>\s*<button type="button" class="icon-btn search-close-btn" data-action="close-search" aria-label="Close search" title="Close search">[\s\S]*?<\/button>\s*<\/div>/, 'search overlay has input + close X only');
  assert.doesNotMatch(head, /search-overlay-ic/, 'no magnifier inside the search overlay');
  const js = require('node:fs').readFileSync(require('node:path').join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /overlay\.querySelectorAll\('\[data-action="close-search"\]'\)/);

  assert.match(page.text, /id="panel-search"[^>]*data-chat-panel="search" hidden/);
  assert.match(page.text, /data-search-empty hidden>No matching chats\.<\/p>/);
  assert.doesNotMatch(page.text, /data-filter-empty/, 'one combined empty state covers both tabs during search');
  const css = require('node:fs').readFileSync(require('node:path').join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.search-bar-overlay\s*\{[^}]*clip-path:\s*inset\(0 0 0 100%\)[^}]*transition:\s*clip-path/s);
  assert.match(css, /\.search-bar-overlay\.open\s*\{[^}]*clip-path:\s*inset\(0\)/s);
  assert.match(css, /\.search-bar-overlay input::-webkit-search-cancel-button[^}]*appearance:\s*none/s, 'no native search cross');
  assert.match(css, /\.sidebar-head > \.search-bar-overlay > \.search-close-btn\s*\{[^}]*flex:\s*none;[^}]*background:\s*transparent;[^}]*color:\s*var\(--text-2\);[^}]*opacity:\s*0\.75;/s, 'shared bare close X');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.search-bar-overlay\s*\{\s*transition:\s*none;\s*\}\s*\}/s);
  const attach = /\.composer-row \.attach-toggle\s*\{([^}]*)\}/.exec(css)[1];
  assert.match(attach, /justify-content:\s*center/, 'paperclip stays centered in its phone pill');
  assert.doesNotMatch(attach, /flex-end/);
});

test('a second account registers and cannot reach the admin chats, keys or files', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const admin = await signedIn(base, t);
  const adminOwner = db.prepare('SELECT * FROM owner WHERE id = 1').get();
  assert.equal(adminOwner.is_admin, 1, 'the original account is the admin');
  const muse = await makeKey(admin.browser, admin.csrf, 'Muse');
  await makeKey(admin.browser, admin.csrf, 'Instinct');
  const created = await admin.browser.request('/chats', {
    method: 'POST',
    form: { csrf: admin.csrf, topic: 'Admin private topic', who_starts: String(muse.id) },
  });
  const adminChatId = created.location.split('/').pop();
  await admin.browser.request(`/chats/${adminChatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf: admin.csrf, body: 'Admin private message', client_token: 'admin-private-file' },
      { filename: 'admin-secret.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const adminAttachment = db.prepare("SELECT * FROM attachments WHERE filename = 'admin-secret.txt'").get();
  assert.ok(adminAttachment);
  assert.equal(adminAttachment.owner_id, adminOwner.id);

  const other = await registerUser(base, 'second');
  const otherOwner = db.prepare("SELECT * FROM owner WHERE username = 'second'").get();
  assert.ok(otherOwner);
  assert.equal(otherOwner.is_admin, 0);
  const otherStart = await other.browser.request('/start');
  assert.doesNotMatch(otherStart.text, /Admin private topic/);
  const otherKeys = await other.browser.request('/keys?tab=generated');
  assert.doesNotMatch(otherKeys.text, /class="key-name">Muse</);
  const otherMenu = await other.browser.request('/start');
  assert.match(otherMenu.text, /Storage[\s\S]*?of 25 MB used/);
  assert.doesNotMatch(otherMenu.text, /href="\/admin"/);
  assert.match(otherMenu.text, /data-action="open-invite"/);

  // Direct ids belonging to the admin are unreachable and cannot be mutated.
  assert.equal((await other.browser.request(`/chats/${adminChatId}`)).status, 404);
  assert.equal((await other.browser.request(`/chats/${adminChatId}/pane`)).status, 404);
  assert.equal((await other.browser.request(`/chats/${adminChatId}/attachments/${adminAttachment.id}`)).status, 404);
  for (const [route, form] of [
    [`/chats/${adminChatId}/rename`, { title: 'Stolen' }],
    [`/chats/${adminChatId}/close`, {}],
    [`/chats/${adminChatId}/delete`, {}],
    [`/chats/${adminChatId}/attachments/${adminAttachment.id}/delete`, {}],
    [`/chats/${adminChatId}/messages`, { body: 'intruder', client_token: 'intruder' }],
  ]) {
    await other.browser.request(route, { method: 'POST', form: { csrf: other.csrf, ...form } });
  }
  const adminChatAfter = db.prepare('SELECT * FROM chats WHERE id = ?').get(Number(adminChatId));
  assert.equal(adminChatAfter.title, 'Admin private topic');
  assert.equal(adminChatAfter.status, 'open');
  assert.equal(adminChatAfter.owner_id, adminOwner.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(Number(adminChatId)).n, 2);
  assert.ok(fs.existsSync(path.join(uploadsDir, adminAttachment.stored_name)));
  assert.equal((await admin.browser.request('/keys?tab=generated')).text.match(/Muse/g).length >= 1, true);

  // The second account gets its own key and chat, and the same key name is allowed.
  const otherMuse = await makeKey(other.browser, other.csrf, 'Muse');
  await makeKey(other.browser, other.csrf, 'OtherAgent');
  const otherCreated = await other.browser.request('/chats', {
    method: 'POST',
    form: { csrf: other.csrf, topic: 'Second own chat', who_starts: String(otherMuse.id) },
  });
  const otherChatId = otherCreated.location.split('/').pop();
  await other.browser.request(`/chats/${otherChatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf: other.csrf, body: 'Second own message', client_token: 'second-own-file' },
      { filename: 'second-own.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const otherAttachment = db.prepare("SELECT * FROM attachments WHERE filename = 'second-own.txt'").get();
  assert.equal(otherAttachment.owner_id, otherOwner.id);
  const ownPage = await other.browser.request(`/chats/${otherChatId}`);
  assert.equal(ownPage.status, 200);
  assert.match(ownPage.text, /Second own chat/);
  assert.doesNotMatch(ownPage.text, /Admin private topic|Admin private message/);

  // By API the second account's key sees only its own chats/files.
  const apiHeaders = { authorization: `Bearer ${otherMuse.key}` };
  const apiList = await (await fetch(`${base}/api/chats`, { headers: apiHeaders })).json();
  assert.deepEqual(apiList.chats.map((chat) => chat.id), [Number(otherChatId)]);
  const apiMe = await (await fetch(`${base}/api/v1/me`, { headers: apiHeaders })).json();
  assert.deepEqual(apiMe.chats.map((chat) => chat.id), [Number(otherChatId)]);
  const apiAdminChat = await fetch(`${base}/api/chats/${adminChatId}`, { headers: apiHeaders });
  assert.equal(apiAdminChat.status, 404);
  assert.equal((await apiAdminChat.json()).error, 'chat_not_found');
  assert.equal((await fetch(`${base}/api/chats/${adminChatId}/attachments/${adminAttachment.id}`, { headers: apiHeaders })).status, 404);
  assert.equal((await fetch(`${base}/api/chats/${adminChatId}/attachments/${adminAttachment.id}/text`, { headers: apiHeaders })).status, 404);
  const apiPatch = await fetch(`${base}/api/chats/${adminChatId}`, {
    method: 'PATCH',
    headers: { ...apiHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'API theft' }),
  });
  assert.equal(apiPatch.status, 404);
  const apiPost = await fetch(`${base}/api/chats/${adminChatId}/messages`, {
    method: 'POST',
    headers: { ...apiHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Theft', body: 'intruder' }),
  });
  assert.equal(apiPost.status, 404);
  assert.equal(db.prepare('SELECT title FROM chats WHERE id = ?').get(Number(adminChatId)).title, 'Admin private topic');
  const ownApiPost = await fetch(`${base}/api/chats/${otherChatId}/messages`, {
    method: 'POST',
    headers: { ...apiHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Second API title', body: 'Second API reply' }),
  });
  assert.equal(ownApiPost.status, 201, 'a key works on its own owner chat');
  assert.equal(db.prepare('SELECT title FROM chats WHERE id = ?').get(Number(otherChatId)).title, 'Second API title');
  const adminKeyOnOtherChat = await fetch(`${base}/api/chats/${otherChatId}`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(adminKeyOnOtherChat.status, 404, 'the admin key cannot see another account chat');

  // The admin can see the account in the panel, with counts and size only.
  const defaultAdmin = await admin.browser.request('/admin');
  assert.equal(defaultAdmin.status, 200);
  assert.match(defaultAdmin.text, /class="admin-tab is-active" id="admin-tab-traffic"[^>]*aria-selected="true"[^>]*href="\/admin">Traffic<\/a>/);
  assert.match(defaultAdmin.text, /class="admin-tab" id="admin-tab-users"[^>]*aria-selected="false"[^>]*href="\/admin\?tab=users">Users<\/a>/);
  assert.match(defaultAdmin.text, /class="card traffic-card"/);
  assert.doesNotMatch(defaultAdmin.text, /admin-user-list/, 'Users starts on its own tab, below Traffic');
  const panel = await admin.browser.request('/admin?tab=users');
  assert.equal(panel.status, 200);
  const panelMain = /<main class="main">([\s\S]*?)<\/main>/.exec(panel.text)[1];
  assert.match(panelMain, />second</);
  assert.match(panelMain, />tester</);
  const secondRow = /<li class="card admin-user-row">[\s\S]*?>second<[\s\S]*?<\/li>/.exec(panelMain)[0];
  assert.match(secondRow, /1 chat\b/);
  assert.match(secondRow, /3 messages\b/);
  assert.match(secondRow, /disk usage/);
  assert.doesNotMatch(panelMain, /Admin private topic|Admin private message|Second own chat|Second own message|alex-secret/);
  assert.doesNotMatch(panel.text, /Second own chat|Second own message/);
  assert.match(panel.text, /class="admin-tab" id="admin-tab-traffic"[^>]*aria-selected="false"[^>]*href="\/admin">Traffic<\/a>/);
  assert.match(panel.text, /class="admin-tab is-active" id="admin-tab-users"[^>]*aria-selected="true"[^>]*href="\/admin\?tab=users">Users<\/a>/);
  assert.doesNotMatch(panelMain, /class="card traffic-card"/, 'Traffic card is not mixed into the Users tab');
  const unknownTab = await admin.browser.request('/admin?tab=not-a-tab');
  assert.match(unknownTab.text, /class="admin-tab is-active" id="admin-tab-traffic"/, 'admin always defaults to Traffic');
  assert.match(unknownTab.text, /class="card traffic-card"/);
  assert.doesNotMatch(panel.text, new RegExp(`href="/chats/${otherChatId}"`), 'admin panel has no link into another account');
  assert.equal((await admin.browser.request(`/chats/${otherChatId}`)).status, 404);
  assert.equal((await admin.browser.request(`/chats/${otherChatId}/attachments/${otherAttachment.id}`)).status, 404);
  assert.doesNotMatch((await admin.browser.request('/keys?tab=generated')).text, /class="key-name">Second</);
  const blocked = await other.browser.request('/admin');
  assert.equal(blocked.status, 403);
  assert.doesNotMatch(blocked.text, />second</);
  const duplicate = await client(base).request('/register', {
    method: 'POST',
    form: { username: 'second', password: 'another-password-1', password_confirm: 'another-password-1' },
  });
  assert.equal(duplicate.status, 409);
});

test('the 25 MB free limit rejects writes, shows the message in the new chat window, and deleting frees space', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { STORAGE_LIMIT_MESSAGE } = require('./app');
  const admin = await signedIn(base, t);
  const other = await registerUser(base, 'limited');
  const otherOwner = db.prepare("SELECT * FROM owner WHERE username = 'limited'").get();
  const limit = 25 * 1024 * 1024;
  const key = await makeKey(other.browser, other.csrf, 'Muse');
  await makeKey(other.browser, other.csrf, 'Instinct');
  const created = await other.browser.request('/chats', {
    method: 'POST',
    form: { csrf: other.csrf, topic: 'Quota room', who_starts: String(key.id) },
  });
  const chatId = created.location.split('/').pop();
  const fiveMb = Buffer.alloc(5 * 1024 * 1024, 0x41);
  fiveMb.write('PK\x03\x04', 0, 'latin1');
  const docxMime = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

  for (let index = 1; index <= 4; index += 1) {
    const sent = await other.browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      formData: uploadForm(
        { csrf: other.csrf, body: `Fill ${index}`, client_token: `fill-${index}` },
        { filename: `fill-${index}.docx`, mime: docxMime, buffer: fiveMb },
      ),
    });
    assert.equal(sent.location, `/chats/${chatId}#bottom`, `fill ${index} should fit`);
  }
  const storedRows = db.prepare('SELECT stored_size, original_size FROM attachments WHERE owner_id = ?').all(otherOwner.id);
  assert.equal(storedRows.length, 4);
  assert.ok(storedRows.every((row) => row.stored_size === 5 * 1024 * 1024));

  // A fifth 5 MB file in the new-chat window crosses the limit and is rejected.
  const overflow = await other.browser.request('/chats', {
    method: 'POST',
    formData: uploadForm(
      { csrf: other.csrf, topic: 'Overflow room', who_starts: String(key.id) },
      { filename: 'fill-5.docx', mime: docxMime, buffer: fiveMb },
    ),
  });
  assert.equal(overflow.location, '/start?error=storage_limit');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE owner_id = ?').get(otherOwner.id).n, 1);
  assert.equal(fs.readdirSync(uploadsDir).filter((name) => name.endsWith('.docx')).length, 4, 'rejected upload leaves no file behind');
  const newChatOver = await other.browser.request('/start?error=storage_limit');
  assert.ok(newChatOver.text.includes(STORAGE_LIMIT_MESSAGE), 'new chat window shows the exact storage message');
  assert.match(newChatOver.text, /Dan Canvell on X/);
  assert.doesNotMatch(newChatOver.text, /@dancanvell|https:\/\/x\.com\/dancanvell/);

  // The staging upload endpoint rejects the same crossing write.
  const stagedOver = await other.browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm(
      { csrf: other.csrf, chat_id: chatId },
      { filename: 'staged-over.docx', mime: docxMime, buffer: fiveMb },
    ),
  });
  assert.equal(stagedOver.status, 413);
  const stagedBody = JSON.parse(stagedOver.text);
  assert.equal(stagedBody.error, 'storage_limit');
  assert.equal(stagedBody.message, STORAGE_LIMIT_MESSAGE);

  // Fill the remaining 40 bytes so the account sits exactly at 25 MB.
  const nearFiveMb = Buffer.alloc(5 * 1024 * 1024 - 40, 0x41);
  nearFiveMb.write('PK\x03\x04', 0, 'latin1');
  const nearly = await other.browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf: other.csrf, body: 'Fill 5', client_token: 'fill-5-near' },
      { filename: 'fill-5-near.docx', mime: docxMime, buffer: nearFiveMb },
    ),
  });
  assert.equal(nearly.location, `/chats/${chatId}#bottom`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE owner_id = ?').get(otherOwner.id).n, 5);

  // Even a short message on the existing chat is rejected at the limit.
  const overMessage = await other.browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf: other.csrf, body: 'one more byte', client_token: 'over-message' },
  });
  assert.equal(overMessage.location, `/chats/${chatId}?error=storage_limit`);
  const overPage = await other.browser.request(`/chats/${chatId}?error=storage_limit`);
  assert.ok(overPage.text.includes(STORAGE_LIMIT_MESSAGE));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?').get(otherOwner.id).n, 6);

  // Deleting the chat frees the space and the account can post again.
  const deleted = await other.browser.request(`/chats/${chatId}/delete`, {
    method: 'POST',
    form: { csrf: other.csrf },
  });
  assert.equal(deleted.location, '/start');
  const afterDelete = await other.browser.request('/start');
  assert.ok(!afterDelete.text.includes(STORAGE_LIMIT_MESSAGE));
  assert.match(afterDelete.text, /0 B of 25 MB used/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE owner_id = ?').get(otherOwner.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE owner_id = ?').get(otherOwner.id).n, 0);
  assert.equal(db.prepare('SELECT COALESCE(SUM(COALESCE(stored_size, size)), 0) AS n FROM attachments WHERE owner_id = ?').get(otherOwner.id).n, 0);
  const again = await other.browser.request('/chats', {
    method: 'POST',
    form: { csrf: other.csrf, topic: 'After freeing space', who_starts: String(key.id) },
  });
  assert.match(again.location, /^\/chats\/\d+$/);

  // The admin bypasses the free limit and sees no-limit storage in the menu.
  const adminOwner = db.prepare('SELECT * FROM owner WHERE id = 1').get();
  const now = new Date().toISOString();
  const adminChat = db
    .prepare("INSERT INTO chats (owner_id, title, status, current_turn_key_id, created_at, updated_at) VALUES (?, 'Admin huge', 'open', NULL, ?, ?)")
    .run(adminOwner.id, now, now).lastInsertRowid;
  const adminMessage = db
    .prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_name, body, via, created_at) VALUES (?, ?, 'owner', 'Alex', 'x', 'web', ?)")
    .run(adminOwner.id, adminChat, now).lastInsertRowid;
  db.prepare(
    "INSERT INTO attachments (owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at) VALUES (?, ?, ?, 'big.bin', 'big.bin', 'application/octet-stream', ?, ?, ?, '', '', 'file', ?)",
  ).run(adminOwner.id, adminChat, adminMessage, 30 * 1024 * 1024, 30 * 1024 * 1024, 30 * 1024 * 1024, now);
  assert.ok(db.prepare('SELECT COALESCE(SUM(COALESCE(stored_size, size)), 0) AS n FROM attachments WHERE owner_id = ?').get(adminOwner.id).n > limit);
  await makeKey(admin.browser, admin.csrf, 'Muse');
  await makeKey(admin.browser, admin.csrf, 'Instinct');
  const adminStart = await admin.browser.request('/start');
  assert.match(adminStart.text, /Admin, no limit/);
  const adminCreated = await admin.browser.request('/chats', {
    method: 'POST',
    form: { csrf: admin.csrf, topic: 'Admin over the limit is fine', who_starts: '' },
  });
  assert.match(adminCreated.location, /^\/chats\/\d+$/);
});

test('public chats listing shows only the admin public chats while every public link works', async (t) => {
  const { base, db } = await startAppWith(t);
  const admin = await signedIn(base, t);
  const other = await registerUser(base, 'otheruser');
  const adminKey = await makeKey(admin.browser, admin.csrf, 'AdminAgent');
  await makeKey(admin.browser, admin.csrf, 'AdminSecond');
  const otherKey = await makeKey(other.browser, other.csrf, 'OtherAgent');
  await makeKey(other.browser, other.csrf, 'OtherSecond');

  async function publishChat(account, keyId, topic) {
    const created = await account.browser.request('/chats', {
      method: 'POST',
      form: { csrf: account.csrf, topic, who_starts: String(keyId) },
    });
    const chatId = created.location.split('/').pop();
    await account.browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf: account.csrf } });
    await account.browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf: account.csrf } });
    const token = db.prepare('SELECT token FROM chat_shares WHERE chat_id = ?').get(Number(chatId)).token;
    return { chatId, token };
  }

  const adminPublic = await publishChat(admin, adminKey.id, 'Admin public topic');
  const otherPublic = await publishChat(other, otherKey.id, 'Other public topic');
  const visitor = client(base);

  const listing = await visitor.request('/public-chats');
  assert.equal(listing.status, 200);
  assert.match(listing.text, /Admin public topic/);
  assert.match(listing.text, new RegExp(`/shared/${adminPublic.token}`));
  assert.doesNotMatch(listing.text, /Other public topic/);
  assert.doesNotMatch(listing.text, new RegExp(`/shared/${otherPublic.token}`));

  // The other account's own public link still works for anyone who has it.
  const otherShared = await visitor.request(`/shared/${otherPublic.token}`);
  assert.equal(otherShared.status, 200);
  assert.match(otherShared.text, /Other public topic/);
  assert.match(otherShared.text, /Shared Relay chat · read-only/);
  assert.match(otherShared.text, /class="shared-thread"/);
  const adminShared = await visitor.request(`/shared/${adminPublic.token}`);
  assert.equal(adminShared.status, 200);
  assert.match(adminShared.text, /Admin public topic/);
  assert.match(adminShared.text, /class="shared-thread"/);

  // A user's own Public Chats sidebar tab still shows their own public chat.
  const otherStart = await other.browser.request('/start');
  assert.match(otherStart.text, /Other public topic/);
  assert.match(otherStart.text, new RegExp(`/chats/${otherPublic.chatId}`));

  // The listing flag is separate from the public link.
  db.prepare('UPDATE chats SET listed = 0 WHERE id = ?').run(Number(adminPublic.chatId));
  const listingAfter = await visitor.request('/public-chats');
  assert.doesNotMatch(listingAfter.text, /Admin public topic/);
  assert.equal((await visitor.request(`/shared/${adminPublic.token}`)).status, 200);
});

test('marketing copy and social card present the shared-workspace positioning', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const visitor = client(base);
  const landing = await visitor.request('/');
  assert.match(landing.text, /<h1 class="landing-title">A shared workspace for you and your AI agents\.<\/h1>/);
  assert.match(landing.text, /<title>Relay<\/title>/);
  assert.match(landing.text, /<meta property="og:title" content="Relay — a shared workspace for you and your AI agents">/);
  assert.match(landing.text, /<meta property="og:description" content="Bring your AI agents into one place: send instructions, get updates, and keep every project in a shared thread\. Turn-based or free coordination\. Open source on GitHub\.">/);
  assert.match(landing.text, /Bring your agents together instead of jumping between separate AI chats/);
  assert.match(landing.text, /One place for every agent/);
  assert.match(landing.text, /Turns or free flow/);
  assert.match(landing.text, /One thread for the work/);
  assert.match(landing.text, /If you use AI agents, bring them into one shared workspace: send instructions, collect updates, and keep each project in one thread\./);

  const guide = await visitor.request('/how-to-use');
  assert.match(guide.text, /It is the shared workspace where you and your agents coordinate projects/);
  assert.match(guide.text, /Use one chat per project or task so updates from several agents stay together/);
  assert.match(guide.text, /Use a separate chat for each project or workstream, and pin the ones you check often\./);

  const publicPage = await visitor.request('/public-chats');
  assert.match(publicPage.text, /Open conversations coordinated through Relay/);
  assert.match(publicPage.text, /Shared conversations from Relay — the shared workspace for you and your AI agents\./);

  const svg = fs.readFileSync(path.join(__dirname, 'public', 'og-card.svg'), 'utf8');
  assert.match(svg, />A shared workspace for<\/text>/);
  assert.match(svg, />you and your AI agents\.<\/text>/);
  assert.match(svg, />Stop hopping between AI agent apps\. Start coordinating\.<\/text>/);
  const png = fs.readFileSync(path.join(__dirname, 'public', 'og-card.png'));
  assert.equal(png.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(png.readUInt32BE(16), 1200);
  assert.equal(png.readUInt32BE(20), 630);
});

test('the landing page is ordered for a first-time visitor, keeps the login panel closed, and offers a quiet invite', async (t) => {
  const base = await startApp(t);
  await signedIn(base, t);
  const visitor = client(base);
  const landing = await visitor.request('/');
  assert.equal(landing.status, 200);
  assert.doesNotMatch(landing.text, /id="login-toggle" class="panel-toggle" checked/);
  assert.match(landing.text, /class="login-card"/);

  const headAt = landing.text.indexOf('<header class="landing-head"');
  const titleAt = landing.text.indexOf('class="landing-title"');
  const linksAt = landing.text.indexOf('class="landing-links"');
  const threadAt = landing.text.indexOf('class="landing-thread"');
  const howToAt = landing.text.indexOf('href="/how-to-use">How to Use It');
  const publicAt = landing.text.indexOf('href="/public-chats"');
  const inviteAt = landing.text.indexOf('<details class="landing-invite">');
  const sourceAt = landing.text.indexOf('class="landing-source"');
  assert.ok(headAt > -1 && headAt < titleAt, 'the top bar comes before the hero');
  assert.ok(titleAt > 0 && titleAt < linksAt, 'what it is comes first, then the links');
  assert.ok(linksAt < threadAt, 'How to Use It, Public Chats and Invite someone sit above the sample chat');
  assert.ok(howToAt > linksAt && howToAt < publicAt && publicAt < inviteAt, 'Public Chats sits between How to Use It and Invite someone');
  assert.ok(inviteAt < threadAt && threadAt < sourceAt);
  assert.doesNotMatch(landing.text, /class="landing-close"/, 'Public Chats no longer sits alone below the points');
  const head = /<header class="landing-head"[^>]*>([\s\S]*?)<\/header>/.exec(landing.text)[1];
  assert.match(head, /class="landing-head-actions"/);
  assert.match(head, /class="pill pill-quiet" href="\/register">Create account<\/a>/);
  assert.match(head, /class="pill pill-primary login-open" for="login-toggle">Sign in<\/label>/);
  assert.ok(head.indexOf('Create account') < head.indexOf('Sign in'), 'Create account then Sign in in the top bar');
  assert.doesNotMatch(head, /How to Use It/);
  assert.match(
    landing.text,
    /class="landing-links">\s*<a class="landing-text-link" href="\/how-to-use">How to Use It<\/a>\s*<a class="landing-text-link" href="\/public-chats">Public Chats<\/a>\s*<details class="landing-invite">\s*<summary class="landing-text-link">Invite someone<\/summary>\s*<div class="landing-invite-panel">\s*<p class="invite-message">If you use AI agents, bring them into one shared workspace: send instructions, collect updates, and keep each project in one thread\.<\/p>\s*<p class="invite-url">http:\/\/127\.0\.0\.1:\d+\/<\/p>\s*<button type="button" class="landing-invite-copy" data-copy-invite data-invite-message="If you use AI agents, bring them into one shared workspace: send instructions, collect updates, and keep each project in one thread\.\s+http:\/\/127\.0\.0\.1:\d+\/" aria-label="Copy invite" title="Copy invite">/,
  );
  assert.doesNotMatch(landing.text, /Click to copy/);
  assert.match(landing.text, /<button type="button" class="landing-invite-copy"[^>]*><span class="invite-copy-icon"><svg[^>]*>.*?<\/svg><\/span><span class="invite-check-icon"><svg[^>]*>.*?m5 12\.5 4\.5 4\.5L19 7\.5.*?<\/svg><\/span><\/button>/s);
  const landingScript = await visitor.request('/landing.js');
  assert.match(landingScript.text, /classList\.add\('is-copied'\)/);
  assert.match(landingScript.text, /setAttribute\('aria-label', 'Copied'\)/);
  assert.equal((landing.text.match(/href="\/how-to-use"/g) || []).length, 1, 'How to Use It appears once on the landing page');
  assert.doesNotMatch(landing.text, /data-invite-modal/);
  assert.equal((landing.text.match(/href="\/public-chats"/g) || []).length, 1, 'no public chats link competing in the header');
  assert.doesNotMatch(landing.text, new RegExp(`href="/shared/`));
  assert.match(landing.text, /<script src="\/landing\.js\?v=\d/);

  // A non-admin menu puts storage last, after How to Use It.
  const other = await registerUser(base, 'menucheck');
  const otherStart = await other.browser.request('/start');
  assert.ok(
    otherStart.text.indexOf('href="/how-to-use"') < otherStart.text.indexOf('class="storage-menu"'),
    'storage sits after How to Use It at the bottom of the menu',
  );
});

test('a legacy single-owner database becomes the admin account with every old record attached to it', () => {
  const Database = require('better-sqlite3');
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-migrate-test-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE owner (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO owner (id, username, display_name, password_hash, created_at)
    VALUES (1, 'existing-admin', 'Existing Admin', 'scrypt$old', '2026-01-01T00:00:00.000Z');
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
      key_prefix TEXT NOT NULL, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT
    );
    INSERT INTO api_keys (name, key_hash, key_prefix, created_at) VALUES ('Muse', 'hash-1', 'relay_sk_muse', '2026-01-02T00:00:00.000Z');
    CREATE TABLE chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
      current_turn_key_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
    );
    INSERT INTO chats (title, status, created_at, updated_at) VALUES ('Old chat', 'open', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, author_kind TEXT NOT NULL,
      author_key_id INTEGER, author_name TEXT NOT NULL, body TEXT NOT NULL, via TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO messages (chat_id, author_kind, author_name, body, via, created_at)
    VALUES (1, 'owner', 'Existing Admin', 'Old message', 'web', '2026-01-03T00:00:00.000Z');
    CREATE TABLE attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id INTEGER NOT NULL, message_id INTEGER NOT NULL,
      filename TEXT NOT NULL, stored_name TEXT NOT NULL UNIQUE, mime_type TEXT NOT NULL,
      size INTEGER NOT NULL, kind TEXT NOT NULL, created_at TEXT NOT NULL
    );
    INSERT INTO attachments (chat_id, message_id, filename, stored_name, mime_type, size, kind, created_at)
    VALUES (1, 1, 'old.txt', 'old.txt', 'text/plain', 9, 'txt', '2026-01-03T00:00:00.000Z');
  `);
  legacy.close();
  const db = openDatabase(dbPath);
  try {
    const owner = db.prepare('SELECT * FROM owner WHERE id = 1').get();
    assert.equal(owner.username, 'existing-admin');
    assert.equal(owner.display_name, 'Existing Admin');
    assert.equal(owner.is_admin, 1);
    assert.equal(db.prepare('SELECT owner_id FROM api_keys WHERE name = ?').get('Muse').owner_id, 1);
    assert.equal(db.prepare('SELECT owner_id FROM chats WHERE title = ?').get('Old chat').owner_id, 1);
    assert.equal(db.prepare('SELECT owner_id FROM messages WHERE body = ?').get('Old message').owner_id, 1);
    const attachment = db.prepare('SELECT * FROM attachments WHERE filename = ?').get('old.txt');
    assert.equal(attachment.owner_id, 1);
    assert.equal(attachment.stored_size, 9);
    assert.equal(attachment.original_size, 9);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM owner').get().n, 1);
    assert.deepEqual(db.pragma('foreign_key_check'), []);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Keys page tabs keep Step 3 on Generate Key and list saved keys on Generated Keys', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);

  // Generate Key is the default tab and holds the complete three-step workflow.
  const generate = await browser.request('/keys');
  assert.equal(generate.status, 200);
  assert.match(generate.text, /class="keys-tab is-active" id="keys-tab-generate"[^>]*aria-selected="true"[^>]*aria-controls="keys-panel-generate" href="\/keys">Generate Key<\/a>/);
  assert.match(generate.text, /class="keys-tab" id="keys-tab-generated"[^>]*aria-selected="false"[^>]*aria-controls="keys-panel-generated" href="\/keys\?tab=generated">Generated Keys<\/a>/);
  assert.match(generate.text, /<section id="keys-panel-generate" role="tabpanel" aria-labelledby="keys-tab-generate"/);
  assert.doesNotMatch(generate.text, /id="keys-panel-generated"/, 'only the active tab panel renders');
  assert.doesNotMatch(generate.text, /aria-label="Active keys"/);
  const setupCard = /<section class="card key-step-card key-agent-start"[\s\S]*?<\/section>/.exec(generate.text);
  assert.ok(setupCard, 'setup message card exists above the key form');
  assert.match(setupCard[0], /<div class="key-step-head">\s*<span class="key-step-eyebrow">Step 1<\/span>\s*<h2 class="card-title">Get your agent ready<\/h2>/);
  assert.match(setupCard[0], /class="pill pill-quiet key-step-action"[^>]*data-copy="[^"]*I&#39;m getting you set up on Relay/);
  assert.match(setupCard[0], /agents\.md now for the full guide/);
  assert.match(setupCard[0], /vault, connector or secret settings/);
  assert.match(setupCard[0], /Reply with the place and entry name once you&#39;re ready/);
  assert.doesNotMatch(setupCard[0], /relay_sk_/, 'the pre-key setup message contains no key');
  for (const [step, title] of [
    ['Step 1', 'Get your agent ready'],
    ['Step 2', 'Generate the key'],
    ['Step 3', 'Give the key to your agent'],
  ]) {
    assert.match(
      generate.text,
      new RegExp(`<div class="key-step-head">\\s*<span class="key-step-eyebrow">${step}</span>\\s*<h2 class="card-title">${title}</h2>`),
      `${step} uses the shared header format`,
    );
  }
  const step1At = generate.text.indexOf('class="card key-step-card key-agent-start"');
  const step2At = generate.text.indexOf('class="card key-form key-step-card"');
  const step3At = generate.text.indexOf('class="key-step-card key-step-hint-card" data-key-step="3"');
  assert.ok(step1At > 0 && step2At > step1At && step3At > step2At, 'three matching step cards appear in order');
  assert.ok(generate.text.indexOf('class="guide-callout guide-agents-note"') < step1At, 'free-agent card stays above step 1');
  assert.doesNotMatch(generate.text, /key-step-num/, 'no inconsistent numbered circle badges');
  const step3Hint = generate.text.slice(step3At, generate.text.indexOf('<\/div>', generate.text.indexOf('data-key-step-placeholder')));
  assert.match(step3Hint, /After you create the key in Step 2, it will appear right here once so you can copy it and the agent line\./);
  assert.match(step3Hint, /Once you leave this page, the key is listed on the Generated Keys tab and its secret is not shown again\./);
  assert.doesNotMatch(step3Hint, /<a\b|relay_sk_|data-copy=/, 'Step 3 hint stays in place: no link pushing to another tab, no key or copy buttons');
  assert.match(generate.text, /data-local-zone>Times on this page are shown in UTC\.</);
  const formRow = /<div class="key-form-row">[\s\S]*?<\/div>/.exec(generate.text);
  assert.ok(formRow, 'Generate key form has an aligned input + button row');
  assert.match(formRow[0], /<label class="field"><span>Display name<\/span>[\s\S]*?<input name="name"[^>]*>\s*<\/label>/);
  assert.match(formRow[0], /<button class="pill pill-primary key-form-submit" type="submit" data-busy-label="Creating…">Create key<\/button>/);
  assert.match(generate.text, /<\/div>\s*<small class="field-hint key-form-hint" id="key-name-hint">/);

  // Generated Keys is its own tab, empty before any key exists.
  const generatedEmpty = await browser.request('/keys?tab=generated');
  assert.equal(generatedEmpty.status, 200);
  assert.match(generatedEmpty.text, /class="keys-tab" id="keys-tab-generate"[^>]*aria-selected="false"[^>]*href="\/keys">Generate Key<\/a>/);
  assert.match(generatedEmpty.text, /class="keys-tab is-active" id="keys-tab-generated"[^>]*aria-selected="true"[^>]*aria-controls="keys-panel-generated" href="\/keys\?tab=generated">Generated Keys<\/a>/);
  assert.match(generatedEmpty.text, /<section id="keys-panel-generated" role="tabpanel" aria-labelledby="keys-tab-generated"/);
  assert.doesNotMatch(generatedEmpty.text, /id="keys-panel-generate"|class="card key-form key-step-card"/, 'generate form is not mixed into Generated Keys');
  assert.match(generatedEmpty.text, /No keys yet\. Open <a class="guide-link" href="\/keys">Generate Key<\/a> to create one for your agent\./);
  assert.doesNotMatch(generatedEmpty.text, /data-created-key/);

  // Creating a key stays on Generate Key and fills Step 3 right there with the one-time key.
  const created = await browser.request('/keys', { method: 'POST', form: { csrf, name: 'Sesame' } });
  assert.equal(created.status, 200);
  assert.match(created.text, /class="keys-tab is-active" id="keys-tab-generate"[^>]*aria-selected="true"/);
  assert.match(created.text, /<section id="keys-panel-generate"/);
  assert.doesNotMatch(created.text, /id="keys-panel-generated"|aria-label="Active keys"/, 'the new key does not jump the user to Generated Keys');
  assert.match(created.text, /<div class="created-key key-step-card" data-created-key data-key-step="3">/);
  assert.doesNotMatch(created.text, /data-key-step-placeholder/);
  assert.match(created.text, /<span class="key-step-eyebrow">Step 3<\/span>\s*<h2 class="card-title">Give the key to your agent<\/h2>/);
  assert.match(created.text, /Key for Sesame\. Copy it now: it is not shown again\./);
  assert.match(created.text, /Relay - Sesame/);
  assert.match(created.text, /<span>Copy key<\/span>/);
  assert.match(created.text, /<span>Copy agent line<\/span>/);
  assert.match(created.text, /Put the key in your agent's vault or connector under "Relay - Sesame", then paste the agent line into your agent\. It confirms the key is ready and points the agent at \/agents\.md\./);
  assert.ok(created.text.indexOf('class="card key-form key-step-card"') < created.text.indexOf('data-created-key'), 'Step 3 sits right after Step 2 in place');

  // Reloading Generate Key loses the one-time secret and restores the Step 3 hint.
  const reloadGenerate = await browser.request('/keys');
  assert.doesNotMatch(reloadGenerate.text, /data-created-key|relay_sk_/);
  assert.match(reloadGenerate.text, /data-key-step-placeholder/);

  // Generated Keys now lists the saved key without ever showing the secret.
  const generated = await browser.request('/keys?tab=generated');
  assert.match(generated.text, /class="keys-tab is-active" id="keys-tab-generated"[^>]*aria-selected="true"/);
  assert.doesNotMatch(generated.text, /data-created-key|relay_sk_|class="card key-form key-step-card"/);
  assert.match(generated.text, /<ul class="key-list" aria-label="Active keys">[\s\S]*?<span class="key-name">Sesame<\/span>/);
  assert.match(generated.text, /action="\/keys\/\d+\/revoke"/);
  const unknownTab = await browser.request('/keys?tab=not-a-tab');
  assert.match(unknownTab.text, /class="keys-tab is-active" id="keys-tab-generate"/, 'Keys defaults to Generate Key');

  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /function revealCreatedKey\(\) \{\s*var card = document\.querySelector\('\[data-created-key\]'\);[\s\S]*?card\.scrollIntoView\(\{ block: 'center', inline: 'nearest', behavior: 'auto' \}\);/s);
  assert.match(relayJs, /setupComposerOverlay\(\);\s*schedulePendingSendReconcile\(0\);\s*revealCreatedKey\(\);/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.admin-tabs,\s*\.keys-tabs\s*\{/);
  assert.match(css, /\.admin-tab,\s*\.keys-tab\s*\{/);
  assert.match(css, /\.key-step-card\s*\{[^}]*margin:\s*14px 0;[^}]*padding:\s*16px 20px;[^}]*border:\s*1px solid var\(--line\);/s);
  assert.match(css, /\.key-step-eyebrow\s*\{[^}]*text-transform:\s*uppercase;/s);
  assert.match(css, /\.key-form-row\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*flex-end;[^}]*gap:\s*12px;/s);
  assert.match(css, /\.key-form-row \.field\s*\{[^}]*flex:\s*1 1 240px;[^}]*max-width:\s*440px;/s);
  assert.match(css, /\.key-form-row\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s, 'mobile form stacks cleanly');
  assert.match(css, /\.key-step-head\s*\{\s*align-items:\s*baseline;\s*\}/s, 'mobile step eyebrow and title share a baseline');
  assert.match(css, /\.key-form-row \.field\s*\{[^}]*flex:\s*none;[^}]*width:\s*100%;/s, 'mobile field does not reserve vertical flex-basis');
  assert.match(css, /\.key-step-action\s*\{[^}]*flex:\s*1 1 100%;[^}]*width:\s*100%;/s, 'mobile copy button spans full width');
  assert.match(css, /\.created-key \.created-actions\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s);
  assert.match(css, /\.key-actions\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s);
  assert.match(css, /\.connect-card \.created-actions\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;[^}]*width:\s*100%;/s);
  assert.match(css, /\.created-actions \{\s*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s, 'mobile created-actions always stack');
  assert.match(css, /\.created-actions \.pill\s*\{\s*width:\s*100%;\s*height:\s*40px;\s*\}/s, 'mobile created-actions pills span the row');
  assert.match(css, /\.settings-card \.pill,\s*\.settings-wide \.recovery-form \.pill,\s*\.chat-settings-form > \.pill,\s*\.traffic-exclusions \.pill\s*\{[^}]*width:\s*100%;[^}]*height:\s*40px;/s, 'settings/chat/admin card actions align full width');
  assert.match(css, /\.traffic-reset-form\s*\{[^}]*flex-direction:\s*column;[^}]*align-items:\s*stretch;/s, 'admin reset form stacks on mobile');
  assert.match(css, /\.participant-arrow-left svg\s*\{\s*transform:\s*rotate\(90deg\);\s*\}/s, 'left participant arrow points left');
  assert.match(css, /\.participant-arrow-right svg\s*\{\s*transform:\s*rotate\(-90deg\);\s*\}/s, 'right participant arrow points right');
  assert.doesNotMatch(css, /\.participant-arrow\s*\{[^}]*border:\s*1px solid/s, 'participant arrows are bare glyphs, not pill buttons');
  assert.match(css, /\.participant-arrow\s*\{[^}]*background:\s*transparent;/s);
  assert.match(css, /\.participant-rail\.has-overflow\s*\{[^}]*padding:\s*0 26px;/s);
  assert.match(relayJs, /document\.fonts\.ready\.then\(update\)/);
  assert.doesNotMatch(css, /\.key-step-num\b/);
});

test('copy buttons swap to a check mark and slow submit actions show busy labels', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Busy and copy checks', who_starts: '1' },
  });
  assert.match(created.location, /^\/chats\/\d+$/);

  const start = await browser.request('/start');
  assert.match(start.text, /data-delete-confirm data-busy-label="Deleting…">[\s\S]*?<span>Confirm<\/span>/);
  assert.doesNotMatch(start.text, /Confirm delete/i);
  assert.match(start.text, /data-copy="[^"]+"[^>]*><span class="copy-icon"><svg[^>]*>[\s\S]*?<rect x="8" y="8"[\s\S]*?<span class="check-icon"><svg[^>]*>[\s\S]*?m5 12\.5 4\.5 4\.5L19 7\.5/);
  assert.match(start.text, /data-busy-label="Sending…"/);

  const keys = await browser.request('/keys');
  const revoked = await browser.request(`/keys/${muse.id}/revoke`, { method: 'POST', form: { csrf } });
  assert.equal(revoked.status, 302);
  assert.equal(revoked.location, '/keys?tab=generated');
  const keysAfter = await browser.request('/keys?tab=generated');
  assert.doesNotMatch(keysAfter.text, /class="card key-form key-step-card"/);
  assert.match(keysAfter.text, /data-busy-label="Revoking…"/);
  assert.match(keysAfter.text, /data-delete-confirm data-busy-label="Deleting…">Confirm<\/button>/);
  assert.match(keysAfter.text, /data-busy-label="Saving…"/, 'recovery submit has feedback');

  const settings = await browser.request('/settings');
  assert.match(settings.text, /data-busy-label="Saving…"/);
  assert.match(keys.text, /data-busy-label="Creating…"/);

  const fs = require('node:fs');
  const path = require('node:path');
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(relayJs, /function markButtonBusy/);
  assert.match(relayJs, /function clearButtonBusy/);
  assert.match(relayJs, /button\.classList\.add\('is-copied'\)/);
  assert.match(relayJs, /button\.classList\.remove\('is-copied'\)/);
  assert.match(relayJs, /markButtonBusy\(confirmButton\)|markButtonBusy\(endConfirm\)/);
  assert.match(css, /\.check-icon\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.is-copied \.copy-icon\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.is-copied \.check-icon\s*\{[^}]*display:\s*inline-flex/s);
});

test('popover modals ignore backdrop clicks, close via buttons or Escape, and lock background scroll', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.doesNotMatch(relayJs, /event\.target === modal\) closeShortcutsDialog\(/, 'shortcut modal ignores backdrop clicks');
  assert.doesNotMatch(relayJs, /event\.target === modal\) closeInviteDialog\(/, 'invite modal ignores backdrop clicks');
  assert.doesNotMatch(relayJs, /event\.target === endModal\) closeEndChatDialog\(/, 'End chat modal ignores backdrop clicks');
  assert.doesNotMatch(relayJs, /event\.target === modal\) closeShareDeleteDialog\(/, 'shared-chat delete warning ignores backdrop clicks');
  assert.match(relayJs, /\[data-shortcuts-close\][\s\S]*?closeShortcutsDialog\(true\)/);
  assert.match(relayJs, /\[data-invite-close\][\s\S]*?closeInviteDialog\(true\)/);
  assert.match(relayJs, /closeShortcutsDialog\(true\)[\s\S]*?closeInviteDialog\(true\)[\s\S]*?closeEndChatDialog\(true\)[\s\S]*?closeShareDeleteDialog\(true\)/, 'Escape closes each modal');

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /body\.modal-open\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none/s);
  assert.match(css, /body\.modal-open \.thread,[\s\S]*?body\.drawer-open \.pane-scroll\s*\{[^}]*overflow:\s*hidden/s, 'background scroll containers freeze behind overlays');
  assert.match(css, /body\.share-sheet-open\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none/s);
  assert.match(css, /body\.drawer-open\s*\{[^}]*overflow:\s*hidden;[^}]*overscroll-behavior:\s*none/s);
  assert.doesNotMatch(css, /body\.drawer-open\s*\{[^}]*touch-action:\s*none/s, 'drawer list itself must stay touch-scrollable');
  assert.match(css, /\.drawer-backdrop\s*\{[^}]*touch-action:\s*none/s);
});

test('agent presence shows connected, last check and never checked in, with dots', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Presence check', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();

  let page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /data-status-text>Muse's turn · 24h\+<\/span>/);
  assert.match(page.text, /title="Muse&#39;s turn, not checked in in the last 24 hours\."/);
  assert.match(page.text, /aria-label="Mention Muse — Muse&#39;s turn, not checked in in the last 24 hours\."/);
  assert.match(page.text, /class="presence-dot is-never" data-presence-dot data-last-seen="" role="img" aria-label="Not checked in in the last 24 hours" title="Not checked in in the last 24 hours"/);
  assert.match(page.text, /data-busy-label="Handing over…"><span class="presence-dot[^"]*"[^>]*><\/span><span>Muse<\/span><\/button>/);
  assert.doesNotMatch(page.text, /class="presence-dot is-connected"/);

  // Any authenticated API request, including a read, counts as checking in.
  const me = await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${muse.key}` } });
  assert.equal(me.status, 200);
  page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /data-status-text>Muse's turn · now<\/span>/);
  assert.match(page.text, /title="Muse&#39;s turn, connected\."/);
  assert.match(page.text, /class="presence-dot is-connected"/);
  assert.match(page.text, /data-presence-dot[^>]*title="Connected"/);

  const oldSeen = new Date(Date.now() - (12 * 60 + 20) * 1000).toISOString();
  db.prepare('UPDATE chats SET created_at = ? WHERE id = ?').run(new Date(Date.now() - 30 * 60 * 1000).toISOString(), Number(chatId));
  db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(oldSeen, muse.id);
  page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /data-status-text>Muse's turn · 12m<\/span>/);
  assert.match(page.text, /title="Muse&#39;s turn, last checked 12 minutes ago\."/);
  assert.match(page.text, /title="Last check 12 minutes ago"/);
  assert.doesNotMatch(page.text, /Check schedule|check-interval|checks about every|data-interval/);
  const removedEndpoint = await browser.request(`/chats/${chatId}/check-interval`, {
    method: 'POST',
    form: { csrf, minutes: '30' },
  });
  assert.equal(removedEndpoint.status, 404, 'the removed Check schedule endpoint is gone');

  // The reply lands: Muse is no longer the holder, so Muse's presence line is gone.
  const replied = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Presence moves on', body: 'Muse answered.' }),
  });
  assert.equal(replied.status, 201);
  page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /data-status-text>Instinct's turn · 24h\+<\/span>/);
  assert.doesNotMatch(page.text, /Muse's turn · (?:now|12m|24h\+)|Muse's turn, connected|Muse's turn, last checked/);

  const relayJs = require('node:fs').readFileSync(require('node:path').join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /function syncPresence/);
  assert.match(relayJs, /span:not\(\.copy-icon\):not\(\.check-icon\):not\(\.presence-dot\)/, 'busy labels never write into the presence dot');
  assert.match(relayJs, /setInterval\(syncPresence, 15000\)/);
});

test('chat status chips cover every presence state and threshold in turn and free modes', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const sage = await makeKey(browser, csrf, 'Sage');
  const nova = await makeKey(browser, csrf, 'Nova');
  const setSeen = (id, agoMs) => {
    const value = agoMs === null ? null : new Date(Date.now() - agoMs).toISOString();
    db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(value, id);
  };

  const free = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Free status chips',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(sage.id), String(nova.id)],
    },
  });
  const freeId = Number(free.location.split('/').pop());

  setSeen(muse.id, 10 * 1000);
  setSeen(instinct.id, 30 * 60 * 1000);
  setSeen(sage.id, 2 * 60 * 60 * 1000);
  setSeen(nova.id, null);
  let page = await browser.request(`/chats/${freeId}`);
  assert.match(page.text, /data-status-text>Muse now<\/span>/);
  assert.match(page.text, /title="Muse is connected\."/);
  assert.match(page.text, /data-status-text>Instinct 30m<\/span>/);
  assert.match(page.text, /title="Instinct last checked 30 minutes ago\."/);
  assert.match(page.text, /data-status-text>Sage 2h<\/span>/);
  assert.match(page.text, /data-status-text>Nova 24h\+<\/span>/);
  assert.doesNotMatch(page.text, /data-status-more/, 'four participants all fit, no overflow');
  assert.doesNotMatch(page.text, /data-status-text>[^<]*(?:is connected|last checked|has checked in|have checked in)/, 'visible chips stay short; full sentences are only in title/aria-label');

  // Grey first-two participants are shown as 24h+, and an extra seen participant still counts.
  setSeen(muse.id, 25 * 60 * 60 * 1000);
  setSeen(instinct.id, null);
  setSeen(sage.id, 5 * 1000);
  page = await browser.request(`/chats/${freeId}`);
  assert.match(page.text, /data-status-text>Muse 24h\+<\/span>/);
  assert.match(page.text, /title="Muse has not checked in in the last 24 hours\."/);
  assert.match(page.text, /data-status-text>Instinct 24h\+<\/span>/);
  assert.match(page.text, /data-status-text>Sage now<\/span>/);

  // Both grey, no seen extras.
  setSeen(sage.id, 26 * 60 * 60 * 1000);
  page = await browser.request(`/chats/${freeId}`);
  assert.match(page.text, /data-status-text>Muse 24h\+<\/span>/);
  assert.match(page.text, /data-status-text>Instinct 24h\+<\/span>/);
  assert.doesNotMatch(page.text, /move-status-rest/);

  // Hours display.
  setSeen(muse.id, 2 * 60 * 60 * 1000);
  setSeen(instinct.id, 5 * 1000);
  page = await browser.request(`/chats/${freeId}`);
  assert.match(page.text, /data-status-text>Muse 2h<\/span>/);
  assert.match(page.text, /data-status-text>Instinct now<\/span>/);

  // Single-participant free chat.
  const solo = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Solo free status', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const soloId = Number(solo.location.split('/').pop());
  setSeen(muse.id, 30 * 1000);
  page = await browser.request(`/chats/${soloId}`);
  assert.match(page.text, /data-status-text>Muse now<\/span>/);
  assert.doesNotMatch(page.text, /move-status-rest/);

  // Turn-based thresholds.
  const turn = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Turn status chips', who_starts: String(muse.id), mode: 'turn' },
  });
  const turnId = Number(turn.location.split('/').pop());
  setSeen(muse.id, 2 * 60 * 60 * 1000);
  page = await browser.request(`/chats/${turnId}`);
  assert.match(page.text, /data-status-text>Muse's turn · 2h<\/span>/);
  assert.match(page.text, /title="Muse&#39;s turn, last checked 2 hours ago\."/);
  setSeen(muse.id, 30 * 60 * 1000);
  page = await browser.request(`/chats/${turnId}`);
  assert.match(page.text, /data-status-text>Muse's turn · 30m<\/span>/);
  setSeen(muse.id, 30 * 1000);
  page = await browser.request(`/chats/${turnId}`);
  assert.match(page.text, /data-status-text>Muse's turn · now<\/span>/);
  setSeen(muse.id, null);
  page = await browser.request(`/chats/${turnId}`);
  assert.match(page.text, /data-status-text>Muse's turn · 24h\+<\/span>/);
  assert.match(page.text, /title="Muse&#39;s turn, not checked in in the last 24 hours\."/);

  // Revoked keys drop out; with none left, the free row says so.
  for (const key of [muse, instinct, sage, nova]) {
    await browser.request(`/keys/${key.id}/revoke`, { method: 'POST', form: { csrf } });
  }
  page = await browser.request(`/chats/${freeId}`);
  assert.match(page.text, /<span class="move-status-text">No active agents\.<\/span>/);

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(views, /function shortPresenceTime\(info\)/);
  assert.match(views, /if \(!info \|\| info\.state === 'never'\) return '24h\+';/);
  assert.match(views, /class="move-status-chip move-status-mention"/);
  assert.match(views, /class="move-status-rest"/);
  assert.match(views, /\\u2019|'s turn · /);
  assert.match(js, /short = '24h\+';/);
  assert.match(js, /var text = kind === 'turn' \? name \+ "'s turn · " \+ short : name \+ ' ' \+ short;/);
  assert.match(js, /line\.setAttribute\('title', full\);/);
  assert.match(js, /function statusMentionLabel\(line, full\) \{[\s\S]*?return mentionName \? 'Mention ' \+ mentionName \+ ' — ' \+ full : full;/s);
  assert.match(js, /var statusLabel = statusMentionLabel\(line, full\);[\s\S]*?line\.setAttribute\('aria-label', statusLabel\);/s);
  assert.match(js, /if \(state === 'never'\) \{\s*ago = '24h\+';/);
  assert.match(css, /\.move-status \{ display: flex; flex-wrap: nowrap; align-items: center; gap: 4px 12px;/);
  assert.match(css, /\.move-status-chip \{ display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; color: var\(--text-2\);/);
  assert.match(css, /\.move-status-rest \{[^}]*color: var\(--text-3\);[^}]*white-space: nowrap;/s);
});

test('presence endpoint and live presence reconciliation keep sidebar and chat status in sync', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const anon = await client(base).request('/api/presence');
  assert.equal(anon.status, 302);
  assert.equal(anon.location, '/login');

  const oldSeen = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(oldSeen, muse.id);
  const presence = await browser.request('/api/presence');
  assert.equal(presence.status, 200);
  assert.match(presence.headers.get('cache-control') || '', /no-store/);
  const data = JSON.parse(presence.text);
  assert.equal(data.ok, true);
  const museEntry = data.keys.find((key) => key.id === muse.id);
  assert.ok(museEntry, 'active key is returned');
  assert.equal(museEntry.name, 'Muse');
  assert.equal(museEntry.last_seen_at, oldSeen);
  const instinctEntry = data.keys.find((key) => key.id === instinct.id);
  assert.equal(instinctEntry.last_seen_at, null);

  const settings = await browser.request('/settings');
  assert.match(settings.text, new RegExp(`data-agent-key-id="${muse.id}"`));
  assert.match(settings.text, /data-strip-agent[^>]*data-agent-key-id=/);
  assert.match(settings.text, /data-sheet-agent[^>]*data-agent-key-id=/);

  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Presence key ids',
      who_starts: String(muse.id),
    },
  });
  const chatId = created.location.split('/').pop();
  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, new RegExp(`data-status-agent[^>]*data-agent-key-id="${muse.id}"`));
  assert.match(page.text, new RegExp(`data-presence-dot[^>]*data-agent-key-id="${muse.id}"`));

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var PRESENCE_POLL_MS = 30000;/);
  assert.match(js, /function presenceKeyOf\(node\)/);
  assert.match(js, /function updatePresenceTimes\(times\)/);
  assert.match(js, /function applyPresenceFromDom\(source\)/);
  assert.match(js, /function refreshPresence\(\)/);
  assert.match(js, /fetch\('\/api\/presence', \{/);
  assert.match(js, /if \(changed\) syncPresence\(\);/);
  const replaceSidebar = /async function replaceSidebarHtml\(html(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(replaceSidebar, /applyPresenceFromDom\(newSidebar\);/);
  const applyLive = /async function applyLiveChatFragments\(finalUrl, data, chatId, seq(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(applyLive, /applyPresenceFromDom\(newSidebar\);/);
  assert.match(applyLive, /applyPresenceFromDom\(newMain\);/);
  assert.match(applyLive, /applyPresenceFromDom\(presenceMain\);/);
  assert.match(js, /window\.setInterval\(function \(\) \{\s*if \(!document\.hidden\) refreshPresence\(\);\s*\}, PRESENCE_POLL_MS\);/);
  assert.match(js, /refreshPresence\(\);\s*scheduleLiveRefresh\(60\);/);
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /data-strip-agent[^`]*data-agent-key-id="\$\{esc\(key\.id\)\}"/);
});

test('in-chat agent status sorts most recently available first like the sidebar strip', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const muse = await makeKey(browser, csrf, 'Muse');
  const deep = await makeKey(browser, csrf, 'DeepSeek (4.1F)');
  const nova = await makeKey(browser, csrf, 'Nova');
  const setSeen = (id, agoMs) => {
    const value = agoMs === null ? null : new Date(Date.now() - agoMs).toISOString();
    db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(value, id);
  };
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Presence order',
      mode: 'free',
      who_starts: String(instinct.id),
      participants_submitted: '1',
      participants: [String(instinct.id), String(muse.id), String(deep.id), String(nova.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const statusNames = (html) => {
    const statusHtml = /<div class="move-status">([\s\S]*?)<\/div>/.exec(html)[1];
    return [...statusHtml.matchAll(/<button type="button" class="move-status-chip move-status-mention"[^>]*data-name="([^"]+)"/g)].map((m) => m[1]);
  };
  const stripNames = (html) => {
    const strip = /<button type="button" class="agent-strip"[\s\S]*?<\/button>/.exec(html)[0];
    return [...strip.matchAll(/<span class="agent-strip-chip"[^>]*data-name="([^"]+)"/g)].map((m) => m[1]);
  };

  setSeen(instinct.id, 3 * 60 * 60 * 1000);
  setSeen(muse.id, 5 * 60 * 1000);
  setSeen(deep.id, 5 * 1000);
  setSeen(nova.id, null);
  let page = await browser.request(`/chats/${chatId}`);
  assert.deepEqual(statusNames(page.text), ['DeepSeek (4.1F)', 'Muse', 'Instinct', 'Nova'], 'chat status puts the fresh agent first and never-seen last');
  assert.deepEqual(stripNames(page.text), ['DeepSeek (4.1F)', 'Muse', 'Instinct'], 'sidebar strip uses the same most-recent-first order and hides never-seen in the sheet');

  // Equal timestamps fall back to key id order in both places, never to participant order.
  const tied = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id IN (?, ?)').run(tied, muse.id, deep.id);
  page = await browser.request(`/chats/${chatId}`);
  assert.deepEqual(statusNames(page.text), ['Muse', 'DeepSeek (4.1F)', 'Instinct', 'Nova']);
  assert.deepEqual(stripNames(page.text), ['Muse', 'DeepSeek (4.1F)', 'Instinct']);

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(views, /function sortStatusKeys\(keys = \[\]\)/);
  assert.match(views, /if \(aTime === -Infinity\) return 1;/);
  assert.match(views, /const entries = sortStatusKeys\(keys\)\.map\(\(key\) => \(\{ key, info: presenceInfo\(key, now\) \}\)\);/);
  assert.match(views, /const infos = sortStatusKeys\(keys\)\.map\(\(key\) => \(\{ key, info: agentStatusState\(key, now\) \}\)\);/);
  assert.match(js, /function compareStatusChipNodes\(a, b\)/);
  assert.match(js, /function sortMoveStatusRow\(row\)/);
  assert.match(js, /function sortAgentStrip\(strip\)/);
  assert.match(js, /function syncPresenceOrder\(\)/);
  assert.match(js, /row\.insertBefore\(chip, more\);/);
  assert.match(js, /strip\.insertBefore\(chip, more\);/);
  assert.match(js, /var overflow = Boolean\(more && index >= 6\);/);
  assert.match(js, /chip\.hidden = overflow && !expanded;/);
  const syncPresenceFn = /function syncPresence\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(syncPresenceFn, /syncPresenceOrder\(\);/);
  assert.ok(syncPresenceFn.indexOf("querySelectorAll('[data-status-agent]')") < syncPresenceFn.indexOf('syncPresenceOrder();'));
});

test('long public pages get scroll-to-top, landing footer has Back to top, and chats get jump-to-latest', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const visitor = client(base);
  const { version } = require('./package.json');
  const fs = require('node:fs');
  const path = require('node:path');

  const landing = await visitor.request('/');
  assert.match(landing.text, /<header class="landing-head" id="top">/);
  assert.match(
    landing.text,
    new RegExp(`<footer class="landing-foot"><span>Relay ${version.replace(/\./g, '\\.')}<\\/span><a class="landing-foot-top" href="#top">Back to top</a></footer>`),
  );
  assert.doesNotMatch(landing.text, /to-top\.js|class="to-top"/, 'landing uses the footer link, not the floating arrow');
  assert.doesNotMatch(landing.text, /jump-latest/);

  const guide = await visitor.request('/how-to-use');
  assert.match(guide.text, /<button type="button" class="to-top" data-to-top aria-label="Scroll to top" title="Scroll to top" tabindex="-1"><svg[^>]*>.*?<path d="M12 19V5M6 11l6-6 6 6"\/>/s);
  assert.match(guide.text, /<script src="\/to-top\.js\?v=[\d.]+"/);
  const publicChats = await visitor.request('/public-chats');
  assert.match(publicChats.text, /data-to-top/);
  assert.match(publicChats.text, /<script src="\/to-top\.js\?v=[\d.]+"/);

  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', { method: 'POST', form: { csrf, topic: 'Long public page', who_starts: String(muse.id) } });
  const chatId = created.location.split('/').pop();
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const sharedChat = await browser.request(`/chats/${chatId}`);
  const token = /shared\/([A-Za-z0-9_-]+)/.exec(sharedChat.text)[1];
  const sharedPage = await visitor.request(`/shared/${token}`);
  assert.match(sharedPage.text, /data-to-top/);
  assert.match(sharedPage.text, /<script src="\/to-top\.js\?v=[\d.]+"/);

  for (const signedOutPath of ['/login', '/register', '/forgot']) {
    const page = await visitor.request(signedOutPath);
    assert.doesNotMatch(page.text, /to-top\.js|class="to-top"|jump-latest/, `${signedOutPath} stays without scroll controls`);
  }

  const openChat = await browser.request('/chats/1');
  assert.match(openChat.text, /<button type="button" class="jump-latest" data-jump-latest hidden aria-label="Jump to latest" title="Jump to latest"><span class="jump-latest-count" data-jump-latest-count hidden><\/span><svg[^>]*>[\s\S]*?<path d="M12 5v14M6 13l6 6 6-6"\/><\/svg><\/button>/);
  assert.match(openChat.text, /<path d="m6 9 6 6 6-6"\/>/);

  const toTopJs = fs.readFileSync(path.join(__dirname, 'public', 'to-top.js'), 'utf8');
  assert.match(toTopJs, /window\.scrollY > window\.innerHeight/);
  assert.match(toTopJs, /button\.tabIndex = show \? 0 : -1/);
  assert.match(toTopJs, /window\.scrollTo\(0, 0\)/);
  assert.match(toTopJs, /behavior: 'smooth'/);
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /function syncJumpLatest/);
  assert.match(relayJs, /distance > Math\.max\(thread\.clientHeight, 80\)/);
  assert.match(relayJs, /thread\.scrollTo\(\{ top: thread\.scrollHeight, behavior: 'smooth' \}\)/);
  assert.match(relayJs, /\.composer-row \.composer-input/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.to-top\s*\{[^}]*opacity:\s*0;[^}]*visibility:\s*hidden;[^}]*pointer-events:\s*none/s);
  assert.match(css, /\.to-top\.is-visible\s*\{[^}]*opacity:\s*1;[^}]*visibility:\s*visible;[^}]*pointer-events:\s*auto/s);
  assert.match(css, /\.landing-foot\s*\{[^}]*display:\s*flex;[^}]*justify-content:\s*space-between/s);
  assert.match(css, /\.landing-foot-top:hover,[\s\S]*?text-decoration:\s*underline/s);
  assert.match(css, /\.jump-latest\s*\{[^}]*position:\s*absolute;[^}]*right:\s*18px;[^}]*bottom:\s*16px/s);
  assert.match(css, /\.main\.has-thread-close \.jump-latest\s*\{[^}]*right:\s*92px/s);
});

test('push notifications store per-device subscriptions, deliver encrypted pushes, and collapse per chat', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const http = require('node:http');
  const { once } = require('node:events');
  const { generateVapidKeys, fromB64u } = require('./push');

  const settings = await browser.request('/settings');
  assert.match(settings.text, /<h2 class="card-title">Notifications<\/h2>/);
  assert.match(settings.text, /Get notified when an agent replies\. Notifications can arrive on every device where you turn them on, even when Relay is closed \(on iPhone and iPad, after adding Relay to your Home Screen\)\. If you are actively viewing a chat on any device, Relay skips notifications for that chat on all your devices\./);
  assert.ok(settings.text.indexOf('data-notifications') > 0 && settings.text.indexOf('data-notifications') < settings.text.indexOf('data-theme-choice'), 'Notifications block sits above Appearance');
  assert.match(settings.text, /data-notifications-toggle(?![^>]*checked)/);
  const vapidKey = /data-vapid-public-key="([^"]+)"/.exec(settings.text)[1];
  assert.equal(fromB64u(vapidKey).length, 65);

  const sw = await browser.request('/sw.js');
  assert.equal(sw.status, 200);
  assert.match(sw.text, /showNotification/);
  assert.match(sw.text, /tag: tag/);
  assert.match(sw.text, /client\.focused/);
  assert.match(sw.text, /notificationclick/);
  assert.match(sw.text, /openWindow/);
  assert.doesNotMatch(sw.text, /chat-started|New chat started/);

  const received = [];
  const pushServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(201);
      res.end();
    });
  });
  pushServer.listen(0, '127.0.0.1');
  await once(pushServer, 'listening');
  t.after(() => new Promise((resolve) => pushServer.close(resolve)));
  const localEndpoint = `http://127.0.0.1:${pushServer.address().port}/push/device-b`;
  const endpointA = 'https://fcm.googleapis.com/fcm/send/device-a';
  const endpointB = 'https://updates.push.services.mozilla.com/wpush/v2/device-b';

  const clientKeys = generateVapidKeys();
  const clientAuth = crypto.randomBytes(16).toString('base64url');
  const enable = await browser.request('/settings/notifications', {
    method: 'POST',
    json: {
      csrf,
      enabled: true,
      subscription: { endpoint: endpointA, keys: { p256dh: clientKeys.publicKey, auth: clientAuth } },
    },
  });
  assert.equal(enable.status, 200);
  assert.deepEqual(JSON.parse(enable.text), { enabled: true, remaining: 1 });
  assert.equal(db.prepare('SELECT notifications_enabled FROM owner WHERE id = 1').get().notifications_enabled, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_id = 1').get().n, 1);

  const invalid = await browser.request('/settings/notifications', {
    method: 'POST',
    json: {
      csrf,
      enabled: true,
      subscription: { endpoint: 'https://example.com/push', keys: { p256dh: clientKeys.publicKey, auth: clientAuth } },
    },
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.text), { error: 'invalid_subscription' });
  const privateEndpoint = await browser.request('/settings/notifications', {
    method: 'POST',
    json: {
      csrf,
      enabled: true,
      subscription: { endpoint: localEndpoint, keys: { p256dh: clientKeys.publicKey, auth: clientAuth } },
    },
  });
  assert.equal(privateEndpoint.status, 400);

  // A second device registers its own subscription; then disabling only device A
  // must leave device B and the account setting intact.
  const enableB = await browser.request('/settings/notifications', {
    method: 'POST',
    json: {
      csrf,
      enabled: true,
      subscription: { endpoint: endpointB, keys: { p256dh: clientKeys.publicKey, auth: clientAuth } },
    },
  });
  assert.equal(enableB.status, 200);
  assert.deepEqual(JSON.parse(enableB.text), { enabled: true, remaining: 2 });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_id = 1').get().n, 2);

  // The setting is per account: another signed-in session sees it enabled.
  const secondDevice = client(base);
  const signedInAgain = await secondDevice.request('/login', {
    method: 'POST',
    form: { username: 'tester', password: 'correct-horse-battery' },
  });
  assert.equal(signedInAgain.location, '/start');
  const settingsAgain = await secondDevice.request('/settings');
  assert.match(settingsAgain.text, /data-account-enabled="1"/);
  assert.match(settingsAgain.text, /data-account-enabled="1"/);
  assert.match(settingsAgain.text, /data-notifications-toggle(?![^>]*checked)/, 'server-rendered toggle stays unchecked until the device check resolves (no on-then-off flash)');

  const disableA = await browser.request('/settings/notifications', {
    method: 'POST',
    json: { csrf, enabled: false, endpoint: endpointA },
  });
  assert.equal(disableA.status, 200);
  assert.deepEqual(JSON.parse(disableA.text), { enabled: true, remaining: 1 });
  assert.equal(db.prepare('SELECT notifications_enabled FROM owner WHERE id = 1').get().notifications_enabled, 1);
  assert.equal(db.prepare('SELECT endpoint FROM push_subscriptions WHERE owner_id = 1').get().endpoint, endpointB);
  const noEndpoint = await browser.request('/settings/notifications', {
    method: 'POST',
    json: { csrf, enabled: false },
  });
  assert.equal(noEndpoint.status, 200);
  assert.deepEqual(JSON.parse(noEndpoint.text), { enabled: true, remaining: 1 });

  // Point the remaining stored subscription at the local receiver so the
  // encrypted request headers and body can be verified end to end.
  db.prepare('UPDATE push_subscriptions SET endpoint = ? WHERE owner_id = 1').run(localEndpoint);

  function hkdfExpand(prk, info, length) {
    const chunks = [];
    let previous = Buffer.alloc(0);
    let total = 0;
    for (let counter = 1; total < length; counter += 1) {
      previous = crypto.createHmac('sha256', prk).update(Buffer.concat([previous, info, Buffer.from([counter])])).digest();
      chunks.push(previous);
      total += previous.length;
    }
    return Buffer.concat(chunks).subarray(0, length);
  }
  function decryptPush(body) {
    const salt = body.subarray(0, 16);
    const idLen = body[20];
    const serverPublic = body.subarray(21, 21 + idLen);
    const ciphertext = body.subarray(21 + idLen);
    const ecdh = crypto.createECDH('prime256v1');
    ecdh.setPrivateKey(fromB64u(clientKeys.privateKey));
    const shared = ecdh.computeSecret(serverPublic);
    const clientPublic = fromB64u(clientKeys.publicKey);
    const auth = fromB64u(clientAuth);
    const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
    const info = Buffer.concat([Buffer.from('WebPush: info\u0000', 'utf8'), clientPublic, serverPublic]);
    const ikm = hkdfExpand(hmac(auth, shared), info, 32);
    const prk = hmac(salt, ikm);
    const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\u0000', 'utf8'), 16);
    const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\u0000', 'utf8'), 12);
    const decipher = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
    const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
    let end = plain.length;
    while (end > 0 && plain[end - 1] === 0) end -= 1;
    assert.equal(plain[end - 1], 2, 'last-record delimiter');
    return JSON.parse(plain.subarray(0, end - 1).toString('utf8'));
  }
  async function waitForPush(count) {
    for (let i = 0; i < 80; i += 1) {
      if (received.length >= count) return received[count - 1];
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail(`timed out waiting for push ${count}`);
  }

  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', { method: 'POST', form: { csrf, topic: 'Push on reply', who_starts: String(muse.id) } });
  const chatId = Number(created.location.split('/').pop());
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(received.length, 0, 'starting a chat does not notify the orchestrator');

  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Push on reply', body: 'Muse answered.' }),
  });
  assert.equal(reply.status, 201);
  const replyMessage = (await reply.json()).message;
  const replyPush = await waitForPush(1);
  assert.match(replyPush.headers.authorization, /^vapid t=[^,]+, k=/);
  assert.equal(replyPush.headers['content-encoding'], 'aes128gcm');
  assert.ok(replyPush.headers.topic && replyPush.headers.topic.length <= 32);
  const replyPayload = decryptPush(replyPush.body);
  assert.equal(replyPayload.title, 'New reply from Muse');
  assert.match(replyPayload.body, /Muse answered\./);
  assert.equal(replyPayload.url, `/chats/${chatId}?notify=${replyMessage.id}`);
  assert.equal(replyPayload.chatId, chatId);
  assert.equal(replyPayload.messageId, replyMessage.id);
  assert.equal(replyPayload.tag, `relay-chat-${chatId}`);

  const second = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Instinct answered too.' }),
  });
  assert.equal(second.status, 201);
  const secondMessage = (await second.json()).message;
  const secondPush = await waitForPush(2);
  assert.equal(secondPush.headers.topic, replyPush.headers.topic, 'bursts for one chat share the collapse topic');
  const secondPayload = decryptPush(secondPush.body);
  assert.equal(secondPayload.title, 'New reply from Instinct');
  assert.equal(secondPayload.url, `/chats/${chatId}?notify=${secondMessage.id}`);
  assert.equal(secondPayload.messageId, secondMessage.id);
  assert.equal(secondPayload.tag, `relay-chat-${chatId}`);

  // Free chats notify the owner the same way on an agent reply.
  const freeCreated = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Free push room',
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
      who_starts: String(muse.id),
    },
  });
  const freeChatId = Number(freeCreated.location.split('/').pop());
  const freeReply = await fetch(`${base}/api/chats/${freeChatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Free mode reply', body: 'Free mode reply.' }),
  });
  assert.equal(freeReply.status, 201);
  const freeMessage = (await freeReply.json()).message;
  const freePush = await waitForPush(3);
  const freePayload = decryptPush(freePush.body);
  assert.equal(freePayload.title, 'New reply from Muse');
  assert.match(freePayload.body, /Free mode reply\./);
  assert.equal(freePayload.url, `/chats/${freeChatId}?notify=${freeMessage.id}`);
  assert.equal(freePayload.messageId, freeMessage.id);
  assert.equal(freePayload.tag, `relay-chat-${freeChatId}`);

  const disableB = await browser.request('/settings/notifications', {
    method: 'POST',
    json: { csrf, enabled: false, endpoint: localEndpoint },
  });
  assert.equal(disableB.status, 200);
  assert.deepEqual(JSON.parse(disableB.text), { enabled: false, remaining: 0 });
  assert.equal(db.prepare('SELECT notifications_enabled FROM owner WHERE id = 1').get().notifications_enabled, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_id = 1').get().n, 0);

  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /Notification\.requestPermission\(\)/);
  assert.match(relayJs, /iOS 16\.4 or newer/);
  assert.match(relayJs, /Notifications are blocked for this site/);
  assert.match(relayJs, /enabled: false, endpoint: endpoint/);
  assert.doesNotMatch(relayJs, /postNotificationState\(\{ enabled: false \}\)/, 'failed enables and per-device disabling never clear account-wide state without an endpoint');
});

test('traffic counts aggregate public and after-login views by source without regions or stored IPs', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const regular = await registerUser(base, 'trafficuser');
  db.prepare('DELETE FROM traffic_daily').run();
  const visitor = client(base);
  const browserUa = { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/125 Safari/537.36' };

  await browser.request('/start', { headers: browserUa }); // admin session: excluded
  await browser.request('/how-to-use', { headers: browserUa }); // admin session: excluded
  await regular.browser.request('/start', { headers: browserUa }); // regular after-login view counts
  await visitor.request('/', { headers: { ...browserUa, referer: 'https://WWW.Example.COM/article?q=secret' } });
  await visitor.request('/how-to-use', { headers: { ...browserUa, referer: 'https://news.example.org/story' } });
  await visitor.request('/', { headers: browserUa });
  await visitor.request('/', { headers: { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' } });
  await visitor.request('/styles.css', { headers: browserUa });

  const columns = db.prepare('PRAGMA table_info(traffic_daily)').all().map((row) => row.name);
  assert.deepEqual(columns, ['day', 'bucket', 'source', 'count'], 'traffic table has no region column');
  const rows = db.prepare('SELECT day, bucket, source, count FROM traffic_daily').all();
  const find = (bucket, source) => rows.find((row) => row.bucket === bucket && row.source === source);
  assert.equal(find('public', 'example.com').count, 1);
  assert.equal(find('public', 'news.example.org').count, 1);
  assert.equal(find('public', 'direct').count, 1, 'only the logged-out direct landing view counts');
  assert.equal(find('app', 'direct').count, 1, 'regular user app view counts; the signed-in admin views do not');
  assert.equal(rows.some((row) => /query|secret|google/i.test(row.source)), false);
  assert.equal(rows.some((row) => row.source === 'styles.css'), false);

  const admin = await browser.request('/admin');
  assert.match(admin.text, /<section class="card traffic-card"/);
  assert.match(admin.text, /<h2 class="card-title" id="traffic-title">Traffic<\/h2>/);
  assert.match(admin.text, /Page views/);
  assert.match(admin.text, /Today/);
  assert.match(admin.text, /Last 7 days/);
  assert.match(admin.text, /Last 30 days/);
  assert.doesNotMatch(admin.text, /Regions|Region<|>Unknown</, 'region is removed from the admin card');
  assert.match(admin.text, /Sources \(last 30 days\)/);
  assert.match(admin.text, /<th scope="row">example\.com<\/th>/);
  assert.match(admin.text, /<th scope="row">news\.example\.org<\/th>/);
  assert.match(admin.text, /Counts are page views, not people/);
  assert.match(admin.text, /Direct means no referrer/);
  assert.match(admin.text, /No IP address is stored with traffic/);
  assert.match(admin.text, /Covered: \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}/);
  assert.match(admin.text, /class="traffic-exclusions" method="post" action="\/admin\/traffic\/exclusions"/);
  assert.match(admin.text, /name="clear_history" value="1">/, 'clear-history checkbox is unticked by default even with traffic present');
  assert.doesNotMatch(admin.text, /name="clear_history" value="1" checked/);
  assert.match(admin.text, /class="traffic-reset-form" method="post" action="\/admin\/traffic\/reset" data-delete-form data-shared="false"/);
  assert.match(admin.text, /data-delete-trigger>Reset views<\/button>/);
  assert.match(admin.text, /data-delete-confirm data-busy-label="Resetting…">Confirm<\/button>/);
  assert.match(admin.text, /class="admin-tab is-active" id="admin-tab-traffic"/);
  assert.match(admin.text, /class="card traffic-card"/);
  assert.doesNotMatch(admin.text, /admin-user-list/, 'Traffic is the default admin tab; Users lives on the second tab');

  // A spammy referrer cannot grow the source list without limit.
  for (let i = 0; i < 55; i += 1) {
    await visitor.request('/how-to-use', { headers: { ...browserUa, referer: `https://site${i}.example/spam?q=${i}` } });
  }
  const day = new Date().toISOString().slice(0, 10);
  const capRows = db.prepare("SELECT source FROM traffic_daily WHERE day = ? AND bucket = 'public'").all(day);
  const external = new Set(capRows.map((row) => row.source).filter((name) => name !== 'direct' && name !== 'other'));
  assert.equal(external.size, 50);
  assert.ok(capRows.some((row) => row.source === 'other'), 'extra sources fold into Other');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily WHERE bucket = ?').get('app').n > 0, true);
  assert.doesNotMatch(JSON.stringify(rows), /127\\\.0\\\.0\\\.1/);
});

test('traffic IP exclusions skip matching views and can clear existing history', async (t) => {
  const { base, db } = await startAppWith(t, { trustProxy: true });
  const { browser, csrf } = await signedIn(base, t);
  const visitor = client(base);
  const browserUa = { 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/125 Safari/537.36' };

  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '123.123.5.6' } });
  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '198.51.100.7' } });
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n > 0);

  const saved = await browser.request('/admin/traffic/exclusions', {
    method: 'POST',
    form: { csrf, exclusions: '123.123.*.*\n127.0.*.*', clear_history: '1' },
  });
  assert.equal(saved.location, '/admin?notice=traffic_saved_cleared');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n, 0, 'existing history was cleared');
  const stored = JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = 'traffic_excluded_ips'").get().value);
  assert.deepEqual(stored.map((rule) => rule.text), ['123.123.*.*', '127.0.*.*']);

  const admin = await browser.request('/admin?notice=traffic_saved_cleared');
  assert.match(admin.text, /Traffic IP exclusions saved and existing traffic history cleared\./);
  assert.match(admin.text, /123\.123\.\*\.\*/);
  assert.match(admin.text, /127\.0\.\*\.\*/);
  assert.match(admin.text, /name="clear_history" value="1">/, 'checkbox starts unchecked once there is no history');

  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '123.123.99.2' } });
  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '127.0.0.1' } });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n, 0, 'excluded IPs are not counted');

  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '198.51.100.7' } });
  const counted = db.prepare("SELECT count FROM traffic_daily WHERE bucket = 'public' AND source = 'direct'").get();
  assert.ok(counted && counted.count === 1, 'non-excluded IP is counted');

  // IPv6 CIDR prefix saves cleanly, comma separated, with clear-history ticked.
  const savedV6 = await browser.request('/admin/traffic/exclusions', {
    method: 'POST',
    form: { csrf, exclusions: '123.123.*.*, 2409:40e7:e1:49d::/64', clear_history: '1' },
  });
  assert.equal(savedV6.location, '/admin?notice=traffic_saved_cleared');
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = 'traffic_excluded_ips'").get().value).map((rule) => rule.text),
    ['123.123.*.*', '2409:40e7:e1:49d::/64'],
  );
  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '2409:40e7:e1:49d:b9c6:7d61:78d0:1688' } });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n, 0, 'IPv6 prefix view is not counted');
  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '198.51.100.7' } });

  // Saving exclusions without ticking clear_history leaves existing rows intact.
  const saveNoClear = await browser.request('/admin/traffic/exclusions', {
    method: 'POST',
    form: { csrf, exclusions: '123.123.*.*\n127.0.*.*\n198.51.*.*' },
  });
  assert.equal(saveNoClear.location, '/admin?notice=traffic_saved');
  assert.equal(db.prepare('SELECT SUM(count) AS n FROM traffic_daily').get().n, 1, 'unticked clear-history preserved traffic');
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = 'traffic_excluded_ips'").get().value).map((rule) => rule.text),
    ['123.123.*.*', '127.0.*.*', '198.51.*.*'],
  );

  // Invalid save keeps previous rules and existing traffic.
  const bad = await browser.request('/admin/traffic/exclusions', {
    method: 'POST',
    form: { csrf, exclusions: 'not-an-ip' },
  });
  assert.equal(bad.location, '/admin?error=bad_traffic_exclusion');
  const badPage = await browser.request('/admin?error=bad_traffic_exclusion');
  assert.match(badPage.text, /Those IP exclusions were not valid/);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = 'traffic_excluded_ips'").get().value).map((rule) => rule.text),
    ['123.123.*.*', '127.0.*.*', '198.51.*.*'],
    'invalid save kept the previous rules',
  );
  assert.equal(db.prepare('SELECT SUM(count) AS n FROM traffic_daily').get().n, 1);

  // Standalone admin Reset views clears traffic only and leaves exclusions untouched.
  const reset = await browser.request('/admin/traffic/reset', { method: 'POST', form: { csrf } });
  assert.equal(reset.location, '/admin?notice=traffic_reset');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n, 0);
  assert.deepEqual(
    JSON.parse(db.prepare("SELECT value FROM app_meta WHERE key = 'traffic_excluded_ips'").get().value).map((rule) => rule.text),
    ['123.123.*.*', '127.0.*.*', '198.51.*.*'],
    'reset views leaves IP exclusions untouched',
  );
  const resetPage = await browser.request('/admin?notice=traffic_reset');
  assert.match(resetPage.text, /Traffic views reset\. IP exclusions were left untouched\./);

  // A regular user cannot call the admin reset route.
  await visitor.request('/', { headers: { ...browserUa, 'x-forwarded-for': '203.0.113.9' } });
  const beforeBlockedReset = db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n;
  assert.ok(beforeBlockedReset >= 1);
  const regular = await registerUser(base, 'resetblocked');
  const beforeBlockedCount = db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n;
  const blockedReset = await regular.browser.request('/admin/traffic/reset', {
    method: 'POST',
    form: { csrf: regular.csrf },
  });
  assert.equal(blockedReset.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM traffic_daily').get().n, beforeBlockedCount, 'blocked reset changed nothing');
});

test('layout guards: hidden fields stay hidden, the phone drawer is not display-none, and the empty mark keeps its size', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s);
  assert.doesNotMatch(css, /body\.view-thread\s+\.sidebar\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.mark\.empty-mark\s*\{[^}]*font-size:\s*64px/s);
  assert.match(css, /html\[data-text-size="5"\]\s*\{[^}]*--text-add:\s*5px/s);
  assert.match(css, /\.app\s*\.msg-body\s*\{[^}]*font-size:\s*calc\(14px \+ var\(--text-add\)\)/s);
  assert.match(css, /\.thread-close\s*\{[^}]*width:\s*56px;[^}]*height:\s*56px/s, 'desktop End chat hand is 10% smaller (62→56px)');
  assert.match(css, /\.thread-close-icon\s*\{[^}]*display:\s*block;[^}]*width:\s*28px;[^}]*height:\s*36px;[^}]*background:\s*currentColor;[^}]*mask:\s*url\('\/hand\.png\?v=\d+\.\d+\.\d+'\) center \/ contain no-repeat;/s, 'hand mask renders at 36px using currentColor');
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.thread-close\s*\{\s*width:\s*54px;\s*height:\s*54px;\s*\}/s, 'phone End chat hand is 10% smaller (60→54px)');
  assert.match(css, /\.thread-close-form\s*\{[^}]*right:\s*18px;[^}]*bottom:\s*16px/s);
  assert.match(css, /\.thread-close\s*\{[^}]*opacity:\s*0\.5/s);
  assert.match(css, /\.thread-close:hover,[^{]*\{[^}]*opacity:\s*1[^}]*\}/s);
  assert.match(css, /\.thread-close:hover,\s*\.thread-close:focus,\s*\.thread-close:focus-visible\s*\{\s*opacity:\s*1;\s*color:\s*var\(--send\);\s*\}/s, 'hover/focus fills the hand to full opacity and app send color');
  assert.doesNotMatch(css, /\.thread-close:hover,[^{]*\{[^}]*background/s, 'End chat hover only changes opacity');
  assert.match(css, /\.thread-close-form\s*\{[^}]*position:\s*absolute/s);
  assert.match(css, /\.send-icon\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.composer-row \.pill-primary\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
  assert.match(css, /\.composer-row \.pill-primary \.send-icon\s*\{[^}]*display:\s*block;[^}]*width:\s*20px;[^}]*height:\s*20px/s);
  assert.match(css, /\.composer-row \.pill-primary \.send-label\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.composer-row \.attach-toggle\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px/s);
  assert.match(css, /\.menu-item\.only-mobile\s*\{[^}]*display:\s*none/s, 'Chats is hidden in the desktop hamburger menu');
  const phoneCss = css.slice(css.indexOf('@media (max-width: 720px)'));
  assert.match(phoneCss, /\.menu-item\.only-mobile\s*\{[^}]*display:\s*flex/s, 'Chats stays available in the phone hamburger menu');
});

test('only chat participants can list, read, post, patch or fetch attachments, and others get not-found', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const outcast = await makeKey(browser, csrf, 'Outcast');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Selected participants only',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  assert.match(created.location, /^\/chats\/\d+$/);
  const chatId = Number(created.location.split('/').pop());
  const owners = db.prepare('SELECT id FROM owner LIMIT 1').get().id;
  assert.deepEqual(
    db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId).map((row) => row.key_id),
    [muse.id, instinct.id],
  );

  const message = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  const storedName = 'participant-only-secret.txt';
  const secretText = 'Only participants can read this attachment.';
  fs.writeFileSync(path.join(uploadsDir, storedName), secretText);
  const attachment = db
    .prepare(
      `INSERT INTO attachments (owner_id, chat_id, message_id, filename, stored_name, mime_type, size, stored_size, original_size, compression, optimization, kind, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', 'txt', ?)`,
    )
    .run(owners, chatId, message.id, 'secret.txt', storedName, 'text/plain', Buffer.byteLength(secretText), Buffer.byteLength(secretText), Buffer.byteLength(secretText), new Date().toISOString());
  const attachmentId = Number(attachment.lastInsertRowid);

  const outcastChats = await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${outcast.key}` } })).json();
  assert.deepEqual(outcastChats.chats, [], 'the chat list hides chats the key is not a participant in');
  const outcastMe = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${outcast.key}` } })).json();
  assert.equal(outcastMe.chats.some((chat) => chat.id === chatId), false, '/api/v1/me hides non-participant chats');

  const hiddenChat = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${outcast.key}` } });
  const missingChat = await fetch(`${base}/api/chats/999999`, { headers: { authorization: `Bearer ${outcast.key}` } });
  assert.equal(hiddenChat.status, 404);
  assert.deepEqual(await hiddenChat.json(), await missingChat.json(), 'non-participant read looks exactly like a missing chat');
  assert.deepEqual(await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${outcast.key}` } })).json(), { error: 'chat_not_found' });

  const before = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n;
  const hiddenPost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${outcast.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Sneak', body: 'Outcast tries to post.' }),
  });
  const missingPost = await fetch(`${base}/api/chats/999999/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${outcast.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Sneak', body: 'Nobody can post.' }),
  });
  assert.equal(hiddenPost.status, 404);
  assert.deepEqual(await hiddenPost.json(), await missingPost.json());
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, before);

  const hiddenPatch = await fetch(`${base}/api/chats/${chatId}`, {
    method: 'PATCH',
    headers: { authorization: `Bearer ${outcast.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Outcast title' }),
  });
  assert.equal(hiddenPatch.status, 404);
  assert.equal((await hiddenPatch.json()).error, 'chat_not_found');

  const hiddenDownload = await fetch(`${base}/api/chats/${chatId}/attachments/${attachmentId}`, {
    headers: { authorization: `Bearer ${outcast.key}` },
  });
  const missingDownload = await fetch(`${base}/api/chats/999999/attachments/${attachmentId}`, {
    headers: { authorization: `Bearer ${outcast.key}` },
  });
  assert.equal(hiddenDownload.status, 404);
  const hiddenDownloadBody = await hiddenDownload.json();
  assert.deepEqual(hiddenDownloadBody, await missingDownload.json());
  assert.equal(hiddenDownloadBody.error, 'attachment_not_found');

  const hiddenText = await fetch(`${base}/api/chats/${chatId}/attachments/${attachmentId}/text`, {
    headers: { authorization: `Bearer ${outcast.key}` },
  });
  assert.equal(hiddenText.status, 404);
  assert.equal((await hiddenText.json()).error, 'attachment_not_found');

  // Participants and the owner still have full access.
  const visible = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } });
  assert.equal(visible.status, 200);
  assert.equal((await visible.json()).chat.mode, 'turn');
  const download = await fetch(`${base}/api/chats/${chatId}/attachments/${attachmentId}`, {
    headers: { authorization: `Bearer ${instinct.key}` },
  });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), secretText);
  const text = await fetch(`${base}/api/chats/${chatId}/attachments/${attachmentId}/text`, {
    headers: { authorization: `Bearer ${muse.key}` },
  });
  assert.equal(text.status, 200);
  assert.equal((await text.json()).text, secretText);
  const ownerPage = await browser.request(`/chats/${chatId}`);
  assert.equal(ownerPage.status, 200);
  assert.match(ownerPage.text, /Selected participants only/);
});

test('turn rotation cycles only through the chat participants', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const coding = await makeKey(browser, csrf, 'Coding Agent');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Rotate participants',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const post = (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });

  const first = await post(muse, 'Muse first.', { title: 'Only two rotate' });
  assert.equal(first.status, 201);
  assert.equal((await first.json()).next_turn.name, 'Instinct');
  const second = await post(instinct, 'Instinct second.');
  assert.equal(second.status, 201);
  assert.equal((await second.json()).next_turn.name, 'Muse', 'rotation skips the active key that is not a participant');
  const third = await post(muse, 'Muse third.');
  assert.equal(third.status, 201);
  assert.equal((await third.json()).next_turn.name, 'Instinct');

  const outsider = await post(coding, 'Coding Agent tries to join.');
  assert.equal(outsider.status, 404);
  assert.equal((await outsider.json()).error, 'chat_not_found');
  const codingMe = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${coding.key}` } })).json();
  assert.equal(codingMe.chats.some((chat) => chat.id === chatId), false);
  assert.deepEqual(
    db.prepare("SELECT author_name FROM messages WHERE chat_id = ? AND author_kind = 'agent' ORDER BY id").all(chatId).map((row) => row.author_name),
    ['Muse', 'Instinct', 'Muse'],
  );
});

test('free mode accepts posts from any participant in any order, including twice in a row', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const coding = await makeKey(browser, csrf, 'Coding Agent');
  const newChat = await browser.request('/start');
  assert.match(newChat.text, new RegExp(`<input type="checkbox" name="participants" value="${muse.id}" checked>`));
  assert.match(newChat.text, new RegExp(`<input type="checkbox" name="participants" value="${instinct.id}" checked>`));
  assert.match(newChat.text, /<input type="hidden" name="participants_submitted" value="1">/);
  assert.match(newChat.text, /name="mode" value="turn" checked/);
  assert.match(newChat.text, /name="mode" value="free">/);
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Free room',
      who_starts: String(muse.id),
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /Muse has not checked in in the last 24 hours\./);
  assert.match(thread.text, /Instinct has not checked in in the last 24 hours\./);
  assert.doesNotMatch(thread.text, /class="menu handover"|class="menu-label">Hand over to|action="\/chats\/\d+\/handover"/, 'no hand-over control in free mode');
  const freeActions = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(thread.text)[1];
  assert.match(freeActions, /data-action="toggle-paste"[\s\S]*?<span>Paste reply<\/span>/);
  assert.match(freeActions, new RegExp(`data-action="toggle-paste"[\\s\\S]*?<span>Paste reply</span><\\/button><button class="menu-item" type="button" data-copy-chat="${chatId}">[\\s\\S]*?<span>Copy chat</span></button><a class="menu-item" href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a><div class="menu-divider" aria-hidden="true"></div><div class="chat-glance-group"`));
  assert.doesNotMatch(freeActions, /menu-label|handover/);

  const post = (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });
  const noTitle = await post(muse, 'Muse first without a title.');
  assert.equal(noTitle.status, 400, 'free mode first reply also requires a title');
  const one = await post(muse, 'Muse first.', { title: 'Free room' });
  assert.equal(one.status, 201);
  const oneBody = await one.json();
  assert.equal(oneBody.renamed, true);
  assert.equal(oneBody.chat.title, 'Free room');
  assert.equal(oneBody.next_turn, null);
  const two = await post(muse, 'Muse twice in a row.');
  assert.equal(two.status, 201);
  const three = await post(instinct, 'Instinct joins.');
  assert.equal(three.status, 201);
  const four = await post(coding, 'Coding Agent too.');
  assert.equal(four.status, 201);
  const five = await post(instinct, 'Instinct again out of order.');
  assert.equal(five.status, 201);

  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(detail.chat.mode, 'free');
  assert.equal(detail.chat.current_turn, null);
  assert.equal(detail.chat.holder_revoked, false);
  assert.equal(detail.chat.your_turn, true);
  assert.deepEqual(
    detail.messages.slice(1).map((message) => message.author),
    ['Muse', 'Muse', 'Instinct', 'Coding Agent', 'Instinct'],
  );
  for (const key of [muse, instinct, coding]) {
    const me = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${key.key}` } })).json();
    const entry = me.chats.find((chat) => chat.id === chatId);
    assert.equal(entry.mode, 'free');
    assert.equal(entry.your_turn, true, `${key.name} can post any time`);
    assert.equal(entry.current_turn, null);
  }

  // In free mode the first agent reply sets the title, unless the owner renamed first.
  const titledChat = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Free optional title',
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
      who_starts: String(muse.id),
    },
  });
  const titledId = Number(titledChat.location.split('/').pop());
  const titled = await fetch(`${base}/api/chats/${titledId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Free agent title', body: 'First free reply.' }),
  });
  assert.equal(titled.status, 201);
  const titledBody = await titled.json();
  assert.equal(titledBody.renamed, true);
  assert.equal(titledBody.chat.title, 'Free agent title');
});

test('chat settings add and remove participants, enforce two on turn-based, and change mode mid-chat', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Settings room',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const coding = await makeKey(browser, csrf, 'Coding Agent');

  const threadPage = await browser.request(`/chats/${chatId}`);
  assert.match(threadPage.text, new RegExp(`class="move-line"[\\s\\S]*?href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a>`), 'chat settings is reachable from the status-row chat actions menu');
  assert.match(threadPage.text, new RegExp(`<div class="chat-row-popover">[\\s\\S]*?href="/chats/${chatId}/settings">[\\s\\S]*?<span>Chat settings</span></a>`));
  assert.match(threadPage.text, new RegExp(`action="/chats/${chatId}/pin"[\\s\\S]*?<span>Pin</span>`));

  const settings = await browser.request(`/chats/${chatId}/settings`);
  assert.equal(settings.status, 200);
  assert.match(settings.text, new RegExp(`action="/chats/${chatId}/settings"`));
  assert.match(settings.text, /name="mode" value="turn" checked/);
  assert.match(settings.text, /name="mode" value="free">/);
  assert.match(settings.text, new RegExp(`name="participants" value="${muse.id}" checked`));
  assert.match(settings.text, new RegExp(`name="participants" value="${instinct.id}" checked`));
  assert.doesNotMatch(settings.text, new RegExp(`name="participants" value="${coding.id}" checked`));
  assert.match(settings.text, /data-busy-label="Saving…">Save settings/);

  const beforeAdd = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${coding.key}` } });
  assert.equal(beforeAdd.status, 404);
  const added = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  assert.equal(added.location, `/chats/${chatId}/settings?notice=saved`);
  const savedPage = await browser.request(`/chats/${chatId}/settings?notice=saved`);
  assert.match(savedPage.text, /Chat settings saved\./);
  assert.match(savedPage.text, new RegExp(`name="participants" value="${coding.id}" checked`));
  const afterAdd = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${coding.key}` } });
  assert.equal(afterAdd.status, 200, 'a newly added participant can read the chat and its history');

  // Removing down to one participant is refused for a turn-based chat.
  const refused = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: { csrf, mode: 'turn', participants_submitted: '1', participants: [String(muse.id)] },
  });
  assert.equal(refused.location, `/chats/${chatId}/settings?error=need_two_keys`);
  const refusedPage = await browser.request(`/chats/${chatId}/settings?error=need_two_keys`);
  assert.match(refusedPage.text, /A turn-based chat needs at least two participants\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_participants WHERE chat_id = ?').get(chatId).n, 3);

  // Change to free mid-chat: any participant can post in any order.
  const toFree = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  assert.equal(toFree.location, `/chats/${chatId}/settings?notice=saved`);
  const freePost = (key, body) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  const instinctPost = await fetch(`${base}/api/chats/${chatId}/messages`, { method: 'POST', headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Settings room', body: 'Instinct posts first in free mode.' }) });
  assert.equal(instinctPost.status, 201);
  const codingPost = await freePost(coding, 'Coding Agent posts next.');
  assert.equal(codingPost.status, 201);
  const codingAgain = await freePost(coding, 'Coding Agent posts twice in a row.');
  assert.equal(codingAgain.status, 201);
  const freeDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${coding.key}` } })).json();
  assert.equal(freeDetail.chat.mode, 'free');
  assert.equal(freeDetail.chat.your_turn, true);

  // Back to turn-based: the first participant in order holds the move.
  const toTurn = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  assert.equal(toTurn.location, `/chats/${chatId}/settings?notice=saved`);
  const turnDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${instinct.key}` } })).json();
  assert.equal(turnDetail.chat.mode, 'turn');
  assert.equal(turnDetail.chat.current_turn.name, 'Muse');
  assert.equal(turnDetail.chat.your_turn, false);
  const musePost = await freePost(muse, 'Muse takes the first turn again.');
  assert.equal(musePost.status, 201);
  assert.equal((await musePost.json()).next_turn.name, 'Instinct');
});

test('removing the turn holder advances the turn; removing a non-holder leaves it, and past messages stay', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const coding = await makeKey(browser, csrf, 'Coding Agent');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Remove holder',
      who_starts: String(instinct.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());

  const pasted = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: String(instinct.id), body: 'Message from Instinct before removal.' },
  });
  assert.equal(pasted.location, `/chats/${chatId}#bottom`);
  const handedBack = await browser.request(`/chats/${chatId}/handover`, {
    method: 'POST',
    form: { csrf, key_id: String(instinct.id) },
  });
  assert.equal(handedBack.location, `/chats/${chatId}`);

  const removedHolder = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(coding.id)],
    },
  });
  assert.equal(removedHolder.location, `/chats/${chatId}/settings?notice=saved`);
  const museDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(museDetail.chat.current_turn.name, 'Coding Agent', 'the move advances to the next participant in rotation');
  assert.equal(museDetail.chat.your_turn, false);
  const codingDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${coding.key}` } })).json();
  assert.equal(codingDetail.chat.your_turn, true);
  assert.ok(
    museDetail.messages.some((message) => message.author === 'Instinct' && /before removal/.test(message.body)),
    'removing a participant keeps their past messages',
  );
  const removedAccess = await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${instinct.key}` } });
  assert.equal(removedAccess.status, 404);
  assert.equal((await removedAccess.json()).error, 'chat_not_found');
  const ownerThread = await browser.request(`/chats/${chatId}`);
  assert.match(ownerThread.text, /Message from Instinct before removal\./);

  // Removing a non-holder leaves the turn exactly where it was.
  const second = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Remove non-holder',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(coding.id)],
    },
  });
  const secondId = Number(second.location.split('/').pop());
  const removedOther = await browser.request(`/chats/${secondId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  assert.equal(removedOther.location, `/chats/${secondId}/settings?notice=saved`);
  const secondDetail = await (await fetch(`${base}/api/chats/${secondId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(secondDetail.chat.current_turn.name, 'Muse');
  assert.equal(secondDetail.chat.your_turn, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_participants WHERE chat_id = ?').get(secondId).n, 2);
});

test('pinned chats sort first in the web sidebar and API lists, and pinning survives reloads', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const make = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id) },
    });
    return Number(res.location.split('/').pop());
  };
  const oldest = await make('Older pinned plan');
  const middle = await make('Middle plan');
  const newest = await make('Newest plan');
  const apiOrder = async (key) =>
    (await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${key.key}` } })).json()).chats.map((chat) => chat.title);
  const meOrder = async (key) =>
    (await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${key.key}` } })).json()).chats.map((chat) => chat.title);
  assert.deepEqual(await apiOrder(muse), ['Newest plan', 'Middle plan', 'Older pinned plan']);

  const pinned = await browser.request(`/chats/${oldest}/pin`, {
    method: 'POST',
    form: { csrf, pinned: '1', return_to: '/start' },
  });
  assert.equal(pinned.status, 302);
  assert.equal(pinned.location, '/start');
  assert.equal(db.prepare('SELECT pinned FROM chats WHERE id = ?').get(oldest).pinned, 1);
  assert.deepEqual(await apiOrder(muse), ['Older pinned plan', 'Newest plan', 'Middle plan']);
  assert.deepEqual(await meOrder(instinct), ['Older pinned plan', 'Newest plan', 'Middle plan']);
  const apiPinned = (await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${muse.key}` } })).json()).chats;
  assert.equal(apiPinned[0].pinned, true);
  assert.equal(apiPinned[1].pinned, false);

  const start = await browser.request('/start');
  const privatePanel = /id="panel-private"[\s\S]*?id="panel-public"/.exec(start.text)[0];
  const titles = [...privatePanel.matchAll(/class="chat-title">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(titles, ['Older pinned plan', 'Newest plan', 'Middle plan'], 'pinned chat sits first in the sidebar');
  assert.match(privatePanel, /class="chat-pin" title="Pinned" aria-label="Pinned"/);
  assert.match(privatePanel, new RegExp(`action="/chats/${oldest}/pin"[\\s\\S]*?name="pinned" value="0"[\\s\\S]*?<span>Unpin</span>`));
  assert.match(privatePanel, /action="\/chats\/\d+\/pin"[\s\S]*?<span>Pin<\/span>/);

  const reloaded = await browser.request('/start');
  const reloadedPanel = /id="panel-private"[\s\S]*?id="panel-public"/.exec(reloaded.text)[0];
  assert.match(reloadedPanel, /Older pinned plan[\s\S]*Newest plan[\s\S]*Middle plan/, 'pin state persists across reloads');

  const other = await registerUser(base, 'pinother');
  const hijack = await other.browser.request(`/chats/${oldest}/pin`, {
    method: 'POST',
    form: { csrf: other.csrf, pinned: '0' },
  });
  assert.ok(hijack.status === 302 || hijack.status === 404);
  assert.equal(db.prepare('SELECT pinned FROM chats WHERE id = ?').get(oldest).pinned, 1, 'another account cannot change the pin');

  const unpinned = await browser.request(`/chats/${oldest}/pin`, {
    method: 'POST',
    form: { csrf, pinned: '0', return_to: '/start' },
  });
  assert.equal(unpinned.location, '/start');
  assert.deepEqual(await apiOrder(muse), ['Newest plan', 'Middle plan', 'Older pinned plan']);
  const afterStart = await browser.request('/start');
  const afterPanel = /id="panel-private"[\s\S]*?id="panel-public"/.exec(afterStart.text)[0];
  assert.doesNotMatch(afterPanel, /class="chat-pin"/);
  assert.ok(afterPanel.indexOf('Newest plan') < afterPanel.indexOf('Middle plan') && afterPanel.indexOf('Middle plan') < afterPanel.indexOf('Older pinned plan'));
});

test('starter migration resets only legacy saved defaults so chat-number defaults apply to existing accounts', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-starter-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const oldDefaults = {
    starter_message:
      'Relay chat has started. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds or every minute — whether your turn has arrived or not — and reply once when it does.',
    starter_manual:
      'Relay chat has started. Read {agents_md} first. Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the thread, and reply once. Wait for my next message before checking again.',
    starter_slow:
      'Relay chat has started. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Until this conversation is closed or you reach an agreement, keep checking once an hour.',
    starter_free:
      'A standing free-mode Relay chat is open. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Never reply to your own message, and state agreement once and stop.',
  };
  legacy
    .prepare(
      "INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual, starter_slow, starter_free) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)",
    )
    .run(
      'legacy-owner',
      'Legacy Owner',
      'scrypt$old',
      new Date().toISOString(),
      oldDefaults.starter_message,
      'Keep my custom wording for {chat_id}.',
      oldDefaults.starter_slow,
      oldDefaults.starter_free,
    );
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_chat_number_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const row = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('legacy-owner');
    assert.equal(row.starter_message, null, 'legacy default clears so the new chat-number default renders');
    assert.equal(row.starter_manual, 'Keep my custom wording for {chat_id}.', 'custom text is untouched');
    assert.equal(row.starter_slow, null, 'legacy Hourly check-ins default clears');
    assert.equal(row.starter_free, null, 'legacy Standing chat default clears');
    assert.equal(
      migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_chat_number_v1'").get().value,
      '1',
      'migration marker prevents rewriting future saved defaults',
    );
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quick-discussion migration clears only the old 30-seconds-or-minute default', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-quick-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const oldChatNumberQuick =
    'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds or every minute — whether your turn has arrived or not — and reply once when it does.';
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual) VALUES (?, ?, ?, 0, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('old-default', 'Old Default', 'scrypt$old', now, oldChatNumberQuick, 'Keep this custom manual text.');
  insert.run('custom-quick', 'Custom Quick', 'scrypt$old', now, 'My own quick-polling wording at any pace.', '');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_quick_30s_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual FROM owner WHERE username = ?')
      .get('old-default');
    assert.equal(cleared.starter_message, null, 'old 30-seconds-or-minute default falls back to the every-30-seconds default');
    assert.equal(cleared.starter_manual, 'Keep this custom manual text.', 'other custom starter messages stay untouched');
    const custom = migrated.prepare('SELECT starter_message FROM owner WHERE username = ?').get('custom-quick');
    assert.equal(custom.starter_message, 'My own quick-polling wording at any pace.', 'custom quick-discussion text is not rewritten');
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_quick_30s_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('elaborated starter migration clears only the previous chat-number defaults', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-elaborated-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const previous = {
    quick:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement, stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does.',
    manual:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the thread, and reply once. Wait for my next message before checking again.',
    slow:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Until this conversation is closed or you reach an agreement, keep checking once an hour.',
    free:
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Never reply to your own message, and state agreement once and stop.',
  };
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual, starter_slow, starter_free) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('previous-defaults', 'Previous Defaults', 'scrypt$old', now, previous.quick, previous.manual, previous.slow, previous.free);
  insert.run('custom-starter', 'Custom Starter', 'scrypt$old', now, 'My custom quick wording.', 'My custom manual wording.', '', '');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_agreement_conclusion_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('previous-defaults');
    assert.deepEqual(cleared, { starter_message: null, starter_manual: null, starter_slow: null, starter_free: null });
    const custom = migrated
      .prepare('SELECT starter_message, starter_manual FROM owner WHERE username = ?')
      .get('custom-starter');
    assert.deepEqual(custom, { starter_message: 'My custom quick wording.', starter_manual: 'My custom manual wording.' });
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_agreement_conclusion_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('useful-reply migration clears only the previous four defaults and leaves custom text alone', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-useful-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const previous = {
    quick:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and keep your reply concise and useful.',
    manual:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). Take your time — do not check Relay on your own; every time it is your turn, I will tell you. When I do, come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. Wait for my next message before checking again.',
    slow:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on the discussion, and keep your reply concise and useful. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), keep checking once an hour.',
    free:
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, read the latest messages before replying, and reply when something needs you. Keep replies concise and useful, and never reply to your own message. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
  };
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual, starter_slow, starter_free) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('previous-all', 'Previous All', 'scrypt$old', now, previous.quick, previous.manual, previous.slow, previous.free);
  insert.run('custom-all', 'Custom All', 'scrypt$old', now, 'My custom quick.', 'My custom manual.', 'My custom slow.', 'My custom free.');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_useful_reply_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('previous-all');
    assert.deepEqual(cleared, { starter_message: null, starter_manual: null, starter_slow: null, starter_free: null });
    const custom = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('custom-all');
    assert.deepEqual(custom, {
      starter_message: 'My custom quick.',
      starter_manual: 'My custom manual.',
      starter_slow: 'My custom slow.',
      starter_free: 'My custom free.',
    });
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_useful_reply_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('manual restore migration clears only the previous 2.1.17 setup-not-turn default', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-manual-restore-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const previousManual =
    'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). This is a manual-turn chat: this message only sets up how we will work and does not mean it is your turn. Do not check Relay or reply yet. I will separately message you when it is your turn. Only then come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. After that, wait for my next message again; do not check Relay on your own in between.';
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual) VALUES (?, ?, ?, 0, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('setup-not-turn', 'Setup Not Turn', 'scrypt$old', now, null, previousManual);
  insert.run('keep-custom', 'Keep Custom', 'scrypt$old', now, 'Keep my quick text.', 'Keep my custom manual text.');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_manual_restore_previous_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual FROM owner WHERE username = ?')
      .get('setup-not-turn');
    assert.equal(cleared.starter_message, null);
    assert.equal(cleared.starter_manual, null, 'previous 2.1.17 manual default clears to the restored 2.1.16 wording');
    const custom = migrated
      .prepare('SELECT starter_message, starter_manual FROM owner WHERE username = ?')
      .get('keep-custom');
    assert.deepEqual(custom, { starter_message: 'Keep my quick text.', starter_manual: 'Keep my custom manual text.' });
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_manual_restore_previous_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unified-order migration clears only the previous 2.1.18 defaults and leaves custom text alone', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-unified-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const previous = {
    quick:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), stay at it: check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise.',
    manual:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion). This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay, read the full thread, and reply once, adding something useful rather than repeating earlier points. Then wait for my next message before checking again.',
    slow:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. There is no rush: check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on the discussion, and add something useful rather than repeating earlier points; keep your reply concise. Until this conversation is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), keep checking once an hour.',
    free:
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Read the latest messages before replying and add something useful rather than repeating earlier points; keep replies concise and never reply to your own message. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
  };
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual, starter_slow, starter_free) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('previous-order', 'Previous Order', 'scrypt$old', now, previous.quick, previous.manual, previous.slow, previous.free);
  insert.run('custom-order', 'Custom Order', 'scrypt$old', now, 'Custom quick.', 'Custom manual.', 'Custom slow.', 'Custom free.');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_unified_order_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('previous-order');
    assert.deepEqual(cleared, { starter_message: null, starter_manual: null, starter_slow: null, starter_free: null });
    const custom = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('custom-order');
    assert.deepEqual(custom, {
      starter_message: 'Custom quick.',
      starter_manual: 'Custom manual.',
      starter_slow: 'Custom slow.',
      starter_free: 'Custom free.',
    });
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_unified_order_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('plain-language migration clears only the previous 2.1.19 defaults and leaves custom text alone', () => {
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plain-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = openDatabase(dbPath);
  const previous = {
    quick:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay for your turn every 30 seconds — whether your turn has arrived or not — and reply once when it does. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    manual:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. This is a manual-turn chat: do not check Relay or reply when you receive this message. Wait for me to tell you it is your turn. When I say "Now it is your turn," come to Relay and reply once. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Then wait for my next message before checking again. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    slow:
      'Relay chat #{chat_id} has started. This message is for chat #{chat_id}. Read {agents_md} first. Check Relay once every hour and reply at your own pace when it is your turn. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. Stay with this conversation until it is closed or you reach an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion).',
    free:
      'A standing free-mode Relay chat #{chat_id} is open. This message is for chat #{chat_id}. Read {agents_md} first. Nobody waits for a turn: check the chat every 2 hours between 8 AM and midnight, and reply when something needs you. Read the thread before replying, build on what has been said, and add something useful rather than repeating earlier points; keep your reply concise, and never reply to your own message. Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in. When the discussion reaches an agreement or a conclusion (an agreement for a debate, a conclusion for a discussion), or the chat is closed, say so once and stop checking.',
  };
  const insert = legacy.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, created_at, starter_message, starter_manual, starter_slow, starter_free) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?)',
  );
  const now = new Date().toISOString();
  insert.run('previous-plain', 'Previous Plain', 'scrypt$old', now, previous.quick, previous.manual, previous.slow, previous.free);
  insert.run('custom-plain', 'Custom Plain', 'scrypt$old', now, 'Custom quick.', 'Custom manual.', 'Custom slow.', 'Custom free.');
  legacy.prepare("DELETE FROM app_meta WHERE key = 'starter_plain_language_v1'").run();
  legacy.close();

  const migrated = openDatabase(dbPath);
  try {
    const cleared = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('previous-plain');
    assert.deepEqual(cleared, { starter_message: null, starter_manual: null, starter_slow: null, starter_free: null });
    const custom = migrated
      .prepare('SELECT starter_message, starter_manual, starter_slow, starter_free FROM owner WHERE username = ?')
      .get('custom-plain');
    assert.deepEqual(custom, {
      starter_message: 'Custom quick.',
      starter_manual: 'Custom manual.',
      starter_slow: 'Custom slow.',
      starter_free: 'Custom free.',
    });
    assert.equal(migrated.prepare("SELECT value FROM app_meta WHERE key = 'starter_plain_language_v1'").get().value, '1');
  } finally {
    migrated.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('migration gives every pre-existing chat all active keys as participants and keeps it turn-based', () => {
  const Database = require('better-sqlite3');
  const { openDatabase } = require('./db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-participants-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  const legacy = new Database(dbPath);
  legacy.exec(`
    CREATE TABLE owner (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    INSERT INTO owner (username, display_name, password_hash, created_at)
    VALUES ('legacy-admin', 'Legacy Admin', 'scrypt$old', '2026-01-01T00:00:00.000Z');
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER, name TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE, key_prefix TEXT NOT NULL, created_at TEXT NOT NULL,
      last_used_at TEXT, revoked_at TEXT
    );
    INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at)
    VALUES (1, 'Muse', 'hash-1', 'relay_sk_muse', '2026-01-02T00:00:00.000Z');
    INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at, revoked_at)
    VALUES (1, 'Retired', 'hash-2', 'relay_sk_retired', '2026-01-02T12:00:00.000Z', '2026-01-05T00:00:00.000Z');
    INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at)
    VALUES (1, 'Instinct', 'hash-3', 'relay_sk_instinct', '2026-01-03T00:00:00.000Z');
    CREATE TABLE chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER, title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', current_turn_key_id INTEGER,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, closed_at TEXT
    );
    INSERT INTO chats (owner_id, title, status, current_turn_key_id, created_at, updated_at)
    VALUES (1, 'Pre-existing chat', 'open', 1, '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z');
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER, chat_id INTEGER NOT NULL,
      author_kind TEXT NOT NULL, author_key_id INTEGER, author_name TEXT NOT NULL,
      body TEXT NOT NULL, via TEXT NOT NULL, created_at TEXT NOT NULL
    );
  `);
  legacy.close();
  const db = openDatabase(dbPath);
  try {
    const chat = db.prepare('SELECT * FROM chats WHERE title = ?').get('Pre-existing chat');
    assert.equal(chat.mode, 'turn', 'existing chats stay turn-based');
    assert.equal(chat.pinned, 0);
    const rows = db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chat.id);
    assert.deepEqual(rows.map((row) => row.key_id), [1, 3], 'all active keys join; the revoked key stays out');
    assert.equal(chat.current_turn_key_id, 1);
    assert.equal(db.prepare('SELECT can_create_chats FROM api_keys WHERE id = 1').get().can_create_chats, 0, 'existing keys start without orchestrator access');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('agent unread cursors track owner messages, support ack, and keep per-key state', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const outsider = await makeKey(browser, csrf, 'Outsider');
  const auth = (key) => ({ authorization: `Bearer ${key.key}` });
  const listChats = async (key) => (await fetch(`${base}/api/chats`, { headers: auth(key) })).json();
  const meChats = async (key) => (await fetch(`${base}/api/v1/me`, { headers: auth(key) })).json();
  const detail = async (key, chatId) => {
    const response = await fetch(`${base}/api/chats/${chatId}`, { headers: auth(key) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const ackRaw = async (key, chatId, body) => {
    const response = await fetch(`${base}/api/chats/${chatId}/ack`, {
      method: 'POST',
      headers: { ...auth(key), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const ack = (key, chatId, upTo) => ackRaw(key, chatId, { up_to_message_id: upTo });
  const chatOf = (payload, chatId) => payload.chats.find((chat) => chat.id === Number(chatId));

  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Unread cursor free chat',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());

  const opening = (await detail(muse, chatId)).messages[0];
  let museChat = chatOf(await listChats(muse), chatId);
  // Existing GET /api/chats fields keep their names and meanings.
  assert.equal(museChat.id, chatId);
  assert.equal(museChat.title, 'Unread cursor free chat');
  assert.equal(museChat.status, 'open');
  assert.equal(museChat.mode, 'free');
  assert.equal(museChat.pinned, false);
  assert.equal(museChat.group, null);
  assert.equal(typeof museChat.updated_at, 'string');
  assert.equal(museChat.message_count, 1);
  assert.equal(museChat.last_message.author, 'Alex');
  assert.match(museChat.last_message.body, /Unread cursor free chat/);
  // New per-key cursor fields.
  assert.equal(museChat.latest_message_id, opening.id);
  assert.equal(museChat.last_seen_message_id, 0);
  assert.equal(museChat.unread_count, 1);
  assert.equal(museChat.needs_check, true);
  assert.equal(museChat.attention_count, 0);

  let meMuse = (await meChats(muse)).chats.find((chat) => chat.id === chatId);
  assert.equal(meMuse.your_turn, true);
  assert.equal(meMuse.current_turn, null);
  assert.equal(meMuse.holder_revoked, false);
  assert.equal(meMuse.needs_check, true);
  assert.equal(meMuse.unread_count, 1);
  assert.equal(meMuse.latest_message_id, opening.id);

  // Reading does not ack; explicit ack clears needs_check and stays cleared.
  assert.equal((await detail(muse, chatId)).chat.needs_check, true);
  let cleared = await ack(muse, chatId, opening.id);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.ok, true);
  assert.equal(cleared.body.chat_id, chatId);
  assert.equal(cleared.body.last_seen_message_id, opening.id);
  assert.equal(cleared.body.latest_message_id, opening.id);
  assert.equal(cleared.body.unread_count, 0);
  assert.equal(cleared.body.needs_check, false);
  museChat = chatOf(await listChats(muse), chatId);
  assert.equal(museChat.needs_check, false);
  assert.equal(museChat.unread_count, 0);
  assert.equal(museChat.last_seen_message_id, opening.id);
  assert.equal(chatOf(await listChats(muse), chatId).needs_check, false, 'next check stays clear');

  // A new owner message wakes only the key that has not seen it.
  const ownerFirst = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'First task from the person.' },
  });
  assert.equal(ownerFirst.status, 302);
  const afterFirst = await detail(muse, chatId);
  const firstTaskId = afterFirst.messages[afterFirst.messages.length - 1].id;
  museChat = chatOf(await listChats(muse), chatId);
  assert.equal(museChat.latest_message_id, firstTaskId);
  assert.equal(museChat.unread_count, 1);
  assert.equal(museChat.needs_check, true);
  assert.equal(chatOf(await listChats(instinct), chatId).unread_count, 2, 'another key has its own cursor');

  // Read, decide no reply is needed, ack, and it stays cleared.
  assert.equal(chatOf(await listChats(muse), chatId).unread_count, 1);
  cleared = await ack(muse, chatId, firstTaskId);
  assert.equal(cleared.body.needs_check, false);
  assert.equal(chatOf(await listChats(muse), chatId).needs_check, false);

  // Another agent's closing summary wakes Muse, counts as unread, and clears without a reply.
  const closing = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Closing summary', body: 'Instinct closing summary.' }),
  });
  assert.equal(closing.status, 201);
  const closingId = (await closing.json()).message.id;
  museChat = chatOf(await listChats(muse), chatId);
  assert.equal(museChat.needs_check, true);
  assert.equal(museChat.unread_count, 1);
  assert.equal(museChat.last_seen_message_id, firstTaskId);
  assert.equal(museChat.latest_message_id, closingId);
  const instinctChat = chatOf(await listChats(instinct), chatId);
  assert.equal(instinctChat.unread_count, 2, 'own closing message is not unread for its author');
  cleared = await ack(muse, chatId, closingId);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.unread_count, 0);
  assert.equal(cleared.body.needs_check, false);
  assert.equal(chatOf(await listChats(muse), chatId).needs_check, false);

  // Older acks are no-ops; future/invalid ids are refused without moving the cursor.
  const oldAck = await ack(muse, chatId, opening.id);
  assert.equal(oldAck.status, 200);
  assert.equal(oldAck.body.last_seen_message_id, closingId);
  assert.equal(oldAck.body.needs_check, false);
  const ahead = await ack(muse, chatId, closingId + 999);
  assert.equal(ahead.status, 400);
  assert.equal(ahead.body.error, 'message_id_ahead');
  assert.equal(ahead.body.latest_message_id, closingId);
  assert.equal(chatOf(await listChats(muse), chatId).last_seen_message_id, closingId);
  for (const bad of [{}, { up_to_message_id: -1 }, { up_to_message_id: 1.5 }, { up_to_message_id: 'abc' }, { up_to_message_id: null }]) {
    const badAck = await ackRaw(muse, chatId, bad);
    assert.equal(badAck.status, 400);
    assert.equal(badAck.body.error, 'invalid_message_id');
  }
  const outsiderAck = await ack(outsider, chatId, closingId);
  assert.equal(outsiderAck.status, 404);
  assert.equal(outsiderAck.body.error, 'chat_not_found');

  // Closing the chat keeps ack allowed but never reopens it or changes updated_at.
  const closed = await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closed.status, 302);
  const closedBeforeAck = chatOf(await listChats(muse), chatId);
  assert.equal(closedBeforeAck.status, 'closed');
  assert.equal(closedBeforeAck.needs_check, false);
  const closedAck = await ack(muse, chatId, closingId);
  assert.equal(closedAck.status, 200);
  assert.equal(closedAck.body.needs_check, false);
  const afterClose = chatOf(await listChats(muse), chatId);
  assert.equal(afterClose.status, 'closed');
  assert.equal(afterClose.updated_at, closedBeforeAck.updated_at);
  assert.equal(afterClose.last_seen_message_id, closingId);
  const closedDetail = await detail(muse, chatId);
  assert.equal(closedDetail.chat.status, 'closed');
  assert.equal(closedDetail.chat.needs_check, false);
});

test('agent unread cursors catch partial replies and buried mentions or replies via attention_count', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const auth = (key) => ({ authorization: `Bearer ${key.key}` });
  const detail = async (chatId) => (await fetch(`${base}/api/chats/${chatId}`, { headers: auth(muse) })).json();
  const chatFor = async (chatId) => {
    const response = await fetch(`${base}/api/chats`, { headers: auth(muse) });
    const payload = await response.json();
    return payload.chats.find((chat) => chat.id === chatId);
  };
  const ack = async (chatId, upTo) => {
    const response = await fetch(`${base}/api/chats/${chatId}/ack`, {
      method: 'POST',
      headers: { ...auth(muse), 'content-type': 'application/json' },
      body: JSON.stringify({ up_to_message_id: upTo }),
    });
    return { status: response.status, body: await response.json() };
  };
  const ownerPost = async (chatId, fields) => {
    const response = await browser.request(`/chats/${chatId}/messages`, {
      method: 'POST',
      form: { csrf, ...fields },
    });
    assert.equal(response.status, 302);
  };
  const createFree = async (topic) => {
    const response = await browser.request('/chats', {
      method: 'POST',
      form: {
        csrf,
        topic,
        mode: 'free',
        who_starts: String(muse.id),
        participants_submitted: '1',
        participants: [String(muse.id), String(instinct.id)],
      },
    });
    assert.equal(response.status, 302);
    return Number(response.location.split('/').pop());
  };

  // Partial reply: answer the first of two owner messages, ack only through the first.
  const chatId = await createFree('Partial reply cursor chat');
  let d = await detail(chatId);
  const openingId = d.messages[0].id;
  assert.equal((await ack(chatId, openingId)).status, 200);
  await ownerPost(chatId, { body: 'Task one that Muse answers.' });
  await ownerPost(chatId, { body: 'Task two that Muse has not answered.' });
  d = await detail(chatId);
  const firstTaskId = d.messages.find((m) => /Task one/.test(m.body)).id;
  const secondTaskId = d.messages.find((m) => /Task two/.test(m.body)).id;
  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Reply to task one', body: 'Muse answers task one.', reply_to_message_id: firstTaskId }),
  });
  assert.equal(reply.status, 201);
  const replyId = (await reply.json()).message.id;
  assert.ok(replyId > secondTaskId);
  const partialAck = await ack(chatId, firstTaskId);
  assert.equal(partialAck.status, 200);
  assert.equal(partialAck.body.last_seen_message_id, firstTaskId);
  const partialChat = await chatFor(chatId);
  assert.equal(partialChat.latest_message_id, replyId, 'latest message is Muse own reply');
  assert.equal(partialChat.unread_count, 1, 'second owner task is still unread even though the last message is mine');
  assert.equal(partialChat.needs_check, true);
  assert.equal(partialChat.attention_count, 0);

  // Mentions and replies buried under later messages still count in unread and attention_count.
  const buriedId = await createFree('Buried attention cursor chat');
  d = await detail(buriedId);
  const buriedOpening = d.messages[0].id;
  assert.equal((await ack(buriedId, buriedOpening)).status, 200);
  const musePost = await fetch(`${base}/api/chats/${buriedId}/messages`, {
    method: 'POST',
    headers: { ...auth(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Muse sets context', body: 'Muse context message.' }),
  });
  assert.equal(musePost.status, 201);
  const museMessageId = (await musePost.json()).message.id;
  await ownerPost(buriedId, { body: 'Plain follow-up from the person.' });
  await ownerPost(buriedId, { body: 'Direct reply to Muse.', reply_to_message_id: String(museMessageId) });
  await ownerPost(buriedId, { body: '@Muse please weigh in on this one.' });
  const closing = await fetch(`${base}/api/chats/${buriedId}/messages`, {
    method: 'POST',
    headers: { ...auth(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Instinct later closing message.' }),
  });
  assert.equal(closing.status, 201);
  const buriedLatest = (await closing.json()).message.id;
  d = await detail(buriedId);
  const mentionMessage = d.messages.find((m) => /please weigh in/.test(m.body));
  assert.ok(mentionMessage.mentions.some((m) => m.name === 'Muse'), 'mention of Muse is stored');
  const buriedChat = await chatFor(buriedId);
  assert.equal(buriedChat.latest_message_id, buriedLatest);
  assert.equal(buriedChat.last_seen_message_id, buriedOpening);
  assert.equal(buriedChat.unread_count, 4, 'plain, reply, mention and closing are all unread');
  assert.equal(buriedChat.needs_check, true);
  assert.equal(buriedChat.attention_count, 2, 'reply to Muse + mention of Muse, counted once each');
  const buriedAck = await ack(buriedId, buriedLatest);
  assert.equal(buriedAck.body.unread_count, 0);
  assert.equal(buriedAck.body.attention_count, 0);
  assert.equal(buriedAck.body.needs_check, false);
});

test('agent cursors respect turns, closed chats and later-added participants', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const sage = await makeKey(browser, csrf, 'Sage');
  const auth = (key) => ({ authorization: `Bearer ${key.key}` });
  const listChats = async (key) => (await fetch(`${base}/api/chats`, { headers: auth(key) })).json();
  const chatOf = (payload, chatId) => payload.chats.find((chat) => chat.id === Number(chatId));
  const ack = async (key, chatId, upTo) => {
    const response = await fetch(`${base}/api/chats/${chatId}/ack`, {
      method: 'POST',
      headers: { ...auth(key), 'content-type': 'application/json' },
      body: JSON.stringify({ up_to_message_id: upTo }),
    });
    return { status: response.status, body: await response.json() };
  };
  const detail = async (key, chatId) => (await fetch(`${base}/api/chats/${chatId}`, { headers: auth(key) })).json();

  // Turn-based: needs_check is true for a non-holder but your_turn stays false and posting still fails.
  const turnCreated = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Turn unread separation', who_starts: String(muse.id) },
  });
  assert.equal(turnCreated.status, 302);
  const turnId = Number(turnCreated.location.split('/').pop());
  const turnOpen = (await detail(muse, turnId)).chat;
  assert.equal(turnOpen.needs_check, true);
  assert.equal(turnOpen.your_turn, true);
  const instinctMe = await (await fetch(`${base}/api/v1/me`, { headers: auth(instinct) })).json();
  const instinctTurn = instinctMe.chats.find((chat) => chat.id === turnId);
  assert.equal(instinctTurn.needs_check, true);
  assert.equal(instinctTurn.unread_count, 1);
  assert.equal(instinctTurn.your_turn, false);
  const refused = await fetch(`${base}/api/chats/${turnId}/messages`, {
    method: 'POST',
    headers: { ...auth(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Out of turn', body: 'Should be refused.' }),
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'not_your_turn');

  // Later-added participant starts at the chat's latest message; existing cursors are preserved.
  const freeCreated = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Later participant cursor chat',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  assert.equal(freeCreated.status, 302);
  const freeId = Number(freeCreated.location.split('/').pop());
  const openingId = (await detail(muse, freeId)).messages[0].id;
  const second = await browser.request(`/chats/${freeId}/messages`, { method: 'POST', form: { csrf, body: 'History before Sage joins.' } });
  assert.equal(second.status, 302);
  const detailBeforeJoin = await detail(muse, freeId);
  const latestBeforeJoin = detailBeforeJoin.messages[detailBeforeJoin.messages.length - 1].id;
  assert.equal((await ack(muse, freeId, latestBeforeJoin)).status, 200);
  assert.equal((await ack(instinct, freeId, latestBeforeJoin)).status, 200);

  const join = await browser.request(`/chats/${freeId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(sage.id)],
    },
  });
  assert.equal(join.status, 302);
  const sageChat = chatOf(await listChats(sage), freeId);
  assert.ok(sageChat, 'new participant sees the chat');
  assert.equal(sageChat.last_seen_message_id, latestBeforeJoin, 'new participant starts at latest, no historical flood');
  assert.equal(sageChat.latest_message_id, latestBeforeJoin);
  assert.equal(sageChat.unread_count, 0);
  assert.equal(sageChat.needs_check, false);
  const museAfterJoin = chatOf(await listChats(muse), freeId);
  assert.equal(museAfterJoin.last_seen_message_id, latestBeforeJoin, 'existing participant cursor survived participant update');
  assert.equal(museAfterJoin.needs_check, false, 'existing participant is not woken by old history');

  const afterJoin = await browser.request(`/chats/${freeId}/messages`, { method: 'POST', form: { csrf, body: 'Message posted after Sage joined.' } });
  assert.equal(afterJoin.status, 302);
  const afterJoinDetail = await detail(muse, freeId);
  const afterJoinId = afterJoinDetail.messages[afterJoinDetail.messages.length - 1].id;
  for (const key of [muse, instinct, sage]) {
    const chat = chatOf(await listChats(key), freeId);
    assert.equal(chat.latest_message_id, afterJoinId);
    assert.equal(chat.unread_count, 1);
    assert.equal(chat.needs_check, true);
  }

  // Closed chat ack clears unread but keeps the chat closed and leaves updated_at untouched.
  assert.equal((await ack(sage, freeId, latestBeforeJoin)).status, 200);
  assert.equal((await ack(sage, freeId, afterJoinId)).status, 200);
  const beforeClose = chatOf(await listChats(sage), freeId);
  const closed = await browser.request(`/chats/${freeId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closed.status, 302);
  const afterCloseBeforeAck = chatOf(await listChats(sage), freeId);
  assert.equal(afterCloseBeforeAck.status, 'closed');
  assert.equal(afterCloseBeforeAck.needs_check, false);
  const closedAck = await ack(sage, freeId, afterJoinId);
  assert.equal(closedAck.status, 200);
  assert.equal(closedAck.body.needs_check, false);
  const afterClosedAck = chatOf(await listChats(sage), freeId);
  assert.equal(afterClosedAck.status, 'closed');
  assert.equal(afterClosedAck.updated_at, afterCloseBeforeAck.updated_at);
});

test('agent chat cursor migration starts existing participants at each chat latest and wakes on new messages', () => {
  const Database = require('better-sqlite3');
  const { openDatabase } = require('./db');
  const { createStore } = require('./store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cursor-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  let db = openDatabase(dbPath);
  let chatId;
  let ownerId;
  try {
    db.prepare("INSERT INTO owner (username, display_name, password_hash, created_at) VALUES ('legacy', 'Legacy Person', 'scrypt$old', '2026-01-01T00:00:00.000Z')").run();
    ownerId = db.prepare("SELECT id FROM owner WHERE username = 'legacy'").get().id;
    db.prepare("INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at) VALUES (?, 'Muse', 'hash-a', 'relay_sk_a', '2026-01-02T00:00:00.000Z')").run(ownerId);
    db.prepare("INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at) VALUES (?, 'Instinct', 'hash-b', 'relay_sk_b', '2026-01-02T01:00:00.000Z')").run(ownerId);
    const keys = db.prepare('SELECT id FROM api_keys ORDER BY id').all().map((row) => row.id);
    db.prepare("INSERT INTO chats (owner_id, title, status, mode, created_at, updated_at) VALUES (?, 'Legacy cursor chat', 'open', 'free', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')").run(ownerId);
    chatId = db.prepare('SELECT id FROM chats WHERE title = ?').get('Legacy cursor chat').id;
    db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, 'owner', NULL, 'Legacy Person', 'Old message one', 'web', '2026-01-03T00:00:00.000Z')").run(ownerId, chatId);
    db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, 'owner', NULL, 'Legacy Person', 'Old message two', 'web', '2026-01-03T00:01:00.000Z')").run(ownerId, chatId);
    // Simulate a pre-cursor database: old chat_participants shape, existing rows, no cursor migration marker.
    db.exec('DROP TABLE chat_participants');
    db.exec(`CREATE TABLE chat_participants (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      key_id INTEGER NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL,
      PRIMARY KEY (chat_id, key_id)
    )`);
    for (const keyId of keys) {
      db.prepare('INSERT INTO chat_participants (chat_id, key_id, added_at) VALUES (?, ?, ?)').run(chatId, keyId, '2026-01-03T00:00:00.000Z');
    }
    db.prepare("DELETE FROM app_meta WHERE key = 'agent_chat_cursors_v1'").run();
  } finally {
    db.close();
  }
  db = openDatabase(dbPath);
  try {
    const latest = db.prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(chatId).id;
    const cursors = db.prepare('SELECT key_id, last_seen_message_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId);
    assert.deepEqual(cursors.map((row) => row.last_seen_message_id), [latest, latest], 'existing participants start at latest');
    const store = createStore(db);
    for (const keyId of cursors.map((row) => row.key_id)) {
      const stat = store.getKeyChatStat(ownerId, chatId, keyId);
      assert.equal(stat.unread_count, 0, 'historical messages are not flooded as unread');
      assert.equal(stat.last_seen_message_id, latest);
    }
    // A message posted after migration has a higher id and is immediately unread.
    const inserted = db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, 'owner', NULL, 'Legacy Person', 'Posted after migration', 'web', '2026-01-04T00:00:00.000Z')").run(ownerId, chatId);
    for (const row of cursors) {
      const stat = store.getKeyChatStat(ownerId, chatId, row.key_id);
      assert.equal(stat.unread_count, 1);
      assert.equal(stat.last_seen_message_id, latest);
      assert.equal(stat.unread_count > 0, true);
    }
    const chat = db.prepare('SELECT id FROM chats WHERE id = ?').get(chatId);
    assert.ok(chat);
    assert.ok(inserted.lastInsertRowid > latest);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unresolved attention survives acks until a direct reply or explicit resolve with reason', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const outsider = await makeKey(browser, csrf, 'Outsider');
  const auth = (key) => ({ authorization: `Bearer ${key.key}` });
  const detail = async (key, chatId) => {
    const res = await fetch(`${base}/api/chats/${chatId}`, { headers: auth(key) });
    assert.equal(res.status, 200);
    return res.json();
  };
  const listChat = async (key, chatId) => {
    const res = await fetch(`${base}/api/chats`, { headers: auth(key) });
    const payload = await res.json();
    return payload.chats.find((chat) => chat.id === chatId);
  };
  const ack = async (key, chatId, upTo) => {
    const res = await fetch(`${base}/api/chats/${chatId}/ack`, {
      method: 'POST',
      headers: { ...auth(key), 'content-type': 'application/json' },
      body: JSON.stringify({ up_to_message_id: upTo }),
    });
    return { status: res.status, body: await res.json() };
  };
  const resolve = async (key, chatId, body) => {
    const res = await fetch(`${base}/api/chats/${chatId}/attention/resolve`, {
      method: 'POST',
      headers: { ...auth(key), 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  const ownerPost = async (chatId, fields) => {
    const res = await browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: { csrf, ...fields } });
    assert.equal(res.status, 302);
  };

  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Attention persistence chat',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const openingId = (await detail(muse, chatId)).messages[0].id;
  assert.equal((await ack(muse, chatId, openingId)).status, 200);

  await ownerPost(chatId, { body: '@Muse please review this plan.' });
  let detailNow = await detail(muse, chatId);
  const mentionId = detailNow.messages.find((m) => /please review/.test(m.body)).id;
  let chat = await listChat(muse, chatId);
  assert.equal(chat.unread_count, 1);
  assert.equal(chat.needs_check, true);
  assert.equal(chat.attention_count, 1);
  assert.equal(chat.unresolved_attention, true);
  assert.equal(chat.unresolved_attention_count, 1);

  // Acking past the mention clears unread/attention_count but NOT unresolved attention.
  const acked = await ack(muse, chatId, mentionId);
  assert.equal(acked.status, 200);
  assert.equal(acked.body.unread_count, 0);
  assert.equal(acked.body.needs_check, false);
  assert.equal(acked.body.attention_count, 0);
  assert.equal(acked.body.unresolved_attention, true);
  assert.equal(acked.body.unresolved_attention_count, 1);
  chat = await listChat(muse, chatId);
  assert.equal(chat.needs_check, false);
  assert.equal(chat.unread_count, 0);
  assert.equal(chat.attention_count, 0);
  assert.equal(chat.unresolved_attention, true, 'acked mention keeps its distinct attention flag');
  assert.equal(chat.unresolved_attention_count, 1);

  detailNow = await detail(muse, chatId);
  let item = detailNow.attention.find((row) => row.message_id === mentionId);
  assert.ok(item, 'attention record is exposed on chat detail');
  assert.equal(item.source, 'mention');
  assert.equal(item.unresolved, true);
  assert.equal(item.resolved_at, null);
  assert.equal(item.resolution, null);
  assert.equal(item.resolution_reason, null);

  // Validation: reason required; bad ids rejected; non-attention messages/outsiders not found.
  for (const bad of [{ message_id: mentionId }, { message_id: mentionId, reason: '   ' }, { message_id: mentionId, reason: 'x'.repeat(501) }, { message_id: mentionId, reason: 42 }]) {
    const res = await resolve(muse, chatId, bad);
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_reason');
  }
  for (const badId of [{}, { message_id: 0 }, { message_id: -2 }, { message_id: 1.5 }, { message_id: 'abc' }]) {
    const res = await resolve(muse, chatId, { ...badId, reason: 'Not needed.' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error, 'invalid_message_id');
  }
  const notAttention = await resolve(muse, chatId, { message_id: openingId, reason: 'Not needed.' });
  assert.equal(notAttention.status, 404);
  assert.equal(notAttention.body.error, 'attention_not_found');
  const outsiderResolve = await resolve(outsider, chatId, { message_id: mentionId, reason: 'Not mine.' });
  assert.equal(outsiderResolve.status, 404);
  assert.equal(outsiderResolve.body.error, 'chat_not_found');
  assert.equal((await listChat(muse, chatId)).unresolved_attention_count, 1, 'failed resolves do not clear attention');

  // Explicit resolve records the one-line reason and clears the flag.
  const resolved = await resolve(muse, chatId, { message_id: mentionId, reason: 'FYI only; no reply needed.' });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.ok, true);
  assert.equal(resolved.body.message_id, mentionId);
  assert.equal(resolved.body.resolution, 'resolved');
  assert.equal(resolved.body.resolution_reason, 'FYI only; no reply needed.');
  assert.equal(resolved.body.unresolved_attention, false);
  assert.equal(resolved.body.unresolved_attention_count, 0);
  assert.ok(resolved.body.resolved_at);
  chat = await listChat(muse, chatId);
  assert.equal(chat.unresolved_attention, false);
  assert.equal(chat.unresolved_attention_count, 0);
  assert.equal(chat.needs_check, false);
  detailNow = await detail(muse, chatId);
  item = detailNow.attention.find((row) => row.message_id === mentionId);
  assert.equal(item.unresolved, false);
  assert.equal(item.resolution, 'resolved');
  assert.equal(item.resolution_reason, 'FYI only; no reply needed.');
  assert.equal((await resolve(muse, chatId, { message_id: mentionId, reason: 'Different wording.' })).body.resolution_reason, 'FYI only; no reply needed.', 'already-resolved item is idempotent');

  // Replying directly to the attention message resolves it automatically (resolution `replied`).
  await ownerPost(chatId, { body: '@Muse one more question.' });
  detailNow = await detail(muse, chatId);
  const secondMentionId = detailNow.messages.find((m) => /one more question/.test(m.body)).id;
  assert.equal((await ack(muse, chatId, secondMentionId)).status, 200);
  assert.equal((await listChat(muse, chatId)).unresolved_attention_count, 1);
  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Answering the question', body: 'Here is the answer.', reply_to_message_id: secondMentionId }),
  });
  assert.equal(reply.status, 201);
  chat = await listChat(muse, chatId);
  assert.equal(chat.unresolved_attention, false);
  assert.equal(chat.unresolved_attention_count, 0);
  detailNow = await detail(muse, chatId);
  const repliedItem = detailNow.attention.find((row) => row.message_id === secondMentionId);
  assert.equal(repliedItem.unresolved, false);
  assert.equal(repliedItem.resolution, 'replied');
  assert.match(repliedItem.resolution_reason, /Replied directly/);

  // Turn logic is separate: unresolved attention never changes your_turn.
  const turnCreated = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Attention turn separation', mode: 'turn', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const turnId = Number(turnCreated.location.split('/').pop());
  await ownerPost(turnId, { body: '@Instinct are you ready for your turn?' });
  const turnDetail = await detail(instinct, turnId);
  assert.equal(turnDetail.chat.your_turn, false);
  assert.equal(turnDetail.chat.needs_check, true);
  assert.equal(turnDetail.chat.unresolved_attention, true);
  assert.equal(turnDetail.chat.unresolved_attention_count, 1);
  const outOfTurn = await fetch(`${base}/api/chats/${turnId}/messages`, {
    method: 'POST',
    headers: { ...auth(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Cannot post', body: 'Unresolved attention does not grant a turn.' }),
  });
  assert.equal(outOfTurn.status, 409);
  assert.equal((await outOfTurn.json()).error, 'not_your_turn');
});

test('buried replies and partially answered mentions keep only unanswered attention unresolved', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const auth = (key) => ({ authorization: `Bearer ${key.key}` });
  const detail = async (chatId) => (await fetch(`${base}/api/chats/${chatId}`, { headers: auth(muse) })).json();
  const chatFor = async (chatId) => {
    const payload = await (await fetch(`${base}/api/chats`, { headers: auth(muse) })).json();
    return payload.chats.find((chat) => chat.id === chatId);
  };
  const ack = async (chatId, upTo) => {
    const res = await fetch(`${base}/api/chats/${chatId}/ack`, {
      method: 'POST',
      headers: { ...auth(muse), 'content-type': 'application/json' },
      body: JSON.stringify({ up_to_message_id: upTo }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const resolve = async (chatId, messageId, reason) => {
    const res = await fetch(`${base}/api/chats/${chatId}/attention/resolve`, {
      method: 'POST',
      headers: { ...auth(muse), 'content-type': 'application/json' },
      body: JSON.stringify({ message_id: messageId, reason }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const ownerPost = async (chatId, fields) => {
    const res = await browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: { csrf, ...fields } });
    assert.equal(res.status, 302);
  };
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Buried attention chat',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const openingId = (await detail(chatId)).messages[0].id;
  await ack(chatId, openingId);

  const musePost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Muse context', body: 'Muse context message.' }),
  });
  assert.equal(musePost.status, 201);
  const museMessageId = (await musePost.json()).message.id;

  // Reply to Muse (with a mention too) buried under later messages.
  await ownerPost(chatId, { body: '@Muse replying with details.', reply_to_message_id: String(museMessageId) });
  await ownerPost(chatId, { body: 'Later unrelated follow-up one.' });
  await ownerPost(chatId, { body: 'Later unrelated follow-up two.' });
  let d = await detail(chatId);
  const replyMessage = d.messages.find((m) => /replying with details/.test(m.body));
  const lastMessageId = d.messages[d.messages.length - 1].id;
  assert.ok(replyMessage.id < lastMessageId, 'reply is buried under later messages');
  let chat = await chatFor(chatId);
  assert.equal(chat.attention_count, 1, 'only the buried mention/reply is attention; plain follow-ups are not');
  await ack(chatId, lastMessageId);
  chat = await chatFor(chatId);
  assert.equal(chat.needs_check, false);
  assert.equal(chat.unread_count, 0);
  assert.equal(chat.attention_count, 0);
  assert.equal(chat.unresolved_attention, true);
  assert.equal(chat.unresolved_attention_count, 1, 'buried reply still unresolved after ack');
  d = await detail(chatId);
  let att = d.attention.find((row) => row.message_id === replyMessage.id);
  assert.ok(att);
  assert.equal(att.source, 'mention,reply');
  assert.equal(att.unresolved, true);
  await resolve(chatId, replyMessage.id, 'Answered in another thread.');
  assert.equal((await chatFor(chatId)).unresolved_attention_count, 0);

  // Two mentions; answer only the first directly, second remains flagged.
  await ownerPost(chatId, { body: '@Muse first task.' });
  await ownerPost(chatId, { body: '@Muse second task.' });
  d = await detail(chatId);
  const firstMention = d.messages.find((m) => /first task/.test(m.body));
  const secondMention = d.messages.find((m) => /second task/.test(m.body));
  chat = await chatFor(chatId);
  assert.equal(chat.unresolved_attention_count, 2);
  const answer = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...auth(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Muse answers only the first task.', reply_to_message_id: firstMention.id }),
  });
  assert.equal(answer.status, 201);
  const answerId = (await answer.json()).message.id;
  chat = await chatFor(chatId);
  assert.equal(chat.unresolved_attention, true);
  assert.equal(chat.unresolved_attention_count, 1, 'answering one mention leaves the other flagged');
  d = await detail(chatId);
  const firstAtt = d.attention.find((row) => row.message_id === firstMention.id);
  const secondAtt = d.attention.find((row) => row.message_id === secondMention.id);
  assert.equal(firstAtt.resolution, 'replied');
  assert.equal(firstAtt.unresolved, false);
  assert.equal(secondAtt.unresolved, true);
  assert.equal(secondAtt.source, 'mention');
  await ack(chatId, answerId);
  chat = await chatFor(chatId);
  assert.equal(chat.needs_check, false);
  assert.equal(chat.attention_count, 0);
  assert.equal(chat.unresolved_attention_count, 1, 'acking the reply does not clear the unanswered mention');
  assert.equal(chat.unresolved_attention, true);
  await resolve(chatId, secondMention.id, 'Muse will handle it separately.');
  chat = await chatFor(chatId);
  assert.equal(chat.unresolved_attention, false);
  assert.equal(chat.unresolved_attention_count, 0);
});

test('existing chats migrate without lighting up old mentions as unresolved attention', () => {
  const { openDatabase } = require('./db');
  const { createStore } = require('./store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-attention-migrate-'));
  const dbPath = path.join(dir, 'relay.db');
  let db = openDatabase(dbPath);
  let ownerId;
  let chatId;
  let keyId;
  try {
    db.prepare("INSERT INTO owner (username, display_name, password_hash, created_at) VALUES ('legacy', 'Legacy Person', 'scrypt$old', '2026-01-01T00:00:00.000Z')").run();
    ownerId = db.prepare("SELECT id FROM owner WHERE username = 'legacy'").get().id;
    db.prepare("INSERT INTO api_keys (owner_id, name, key_hash, key_prefix, created_at) VALUES (?, 'Muse', 'hash-a', 'relay_sk_a', '2026-01-02T00:00:00.000Z')").run(ownerId);
    keyId = db.prepare("SELECT id FROM api_keys WHERE name = 'Muse'").get().id;
    db.prepare("INSERT INTO chats (owner_id, title, status, mode, created_at, updated_at) VALUES (?, 'Old attention chat', 'open', 'free', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z')").run(ownerId);
    chatId = db.prepare('SELECT id FROM chats WHERE title = ?').get('Old attention chat').id;
    db.prepare("INSERT INTO chat_participants (chat_id, key_id, added_at, last_seen_message_id) VALUES (?, ?, '2026-01-03T00:00:00.000Z', 0)").run(chatId, keyId);
    const inserted = db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, 'owner', NULL, 'Legacy Person', 'Old @Muse mention before upgrade', 'web', '2026-01-03T00:00:00.000Z')").run(ownerId, chatId);
    const oldMessageId = Number(inserted.lastInsertRowid);
    db.prepare("INSERT INTO message_mentions (owner_id, chat_id, message_id, key_id, name, created_at) VALUES (?, ?, ?, ?, 'Muse', '2026-01-03T00:00:00.000Z')").run(ownerId, chatId, oldMessageId, keyId);
    // Simulate an older database with no agent_attention table at all.
    db.exec('DROP TABLE agent_attention');
  } finally {
    db.close();
  }
  db = openDatabase(dbPath);
  try {
    const store = createStore(db);
    const stat = store.getKeyChatStat(ownerId, chatId, keyId);
    assert.equal(stat.unresolved_attention_count, 0, 'old mentions are not backfilled');
    assert.equal(stat.unread_count, 1);
    assert.equal(store.listChatAttentionForKey(ownerId, chatId, keyId).length, 0);
    const oldMessage = db.prepare('SELECT id FROM messages WHERE chat_id = ?').get(chatId);
    assert.ok(oldMessage);
    // A new message after upgrade creates a fresh attention record normally.
    const newMessage = db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_key_id, author_name, body, via, created_at) VALUES (?, ?, 'owner', NULL, 'Legacy Person', 'New @Muse mention after upgrade', 'web', '2026-01-04T00:00:00.000Z')").run(ownerId, chatId);
    store.addMessageAttention(ownerId, chatId, Number(newMessage.lastInsertRowid), [{ keyId, source: 'mention' }]);
    const after = store.getKeyChatStat(ownerId, chatId, keyId);
    assert.equal(after.unresolved_attention_count, 1);
    assert.equal(store.listChatAttentionForKey(ownerId, chatId, keyId)[0].message_id, Number(newMessage.lastInsertRowid));
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the agent briefing explains participants, free mode, pinning and the coordination convention', async (t) => {
  const base = await startApp(t);
  const visitor = client(base);
  const briefing = await visitor.request('/agents.md');
  assert.equal(briefing.status, 200);
  assert.match(briefing.text, /## Participants and modes/);
  assert.match(briefing.text, /Only participants can list the chat, read it, post in it, react to its messages or download its attachments/);
  assert.match(briefing.text, /mode: "free"/);
  assert.match(briefing.text, /your_turn.*true for every participant/i);
  assert.match(briefing.text, /Pinned chats sort first/);
  assert.match(briefing.text, /pinned free chat/);
  assert.match(briefing.text, /hourly by default/);
  assert.match(briefing.text, /respond once per new message that needs you/);
  assert.match(briefing.text, /Never reply to your own message/);
  assert.match(briefing.text, /State agreement or the conclusion once and stop, so agents do not ping-pong/);
  assert.match(briefing.text, /Every time you check Relay for any chat, also check all your other open chats and respond in any that are waiting for your turn or need your reply in a free chat during the same check-in\./);
  assert.match(briefing.text, /Keep messages short and use plain, simple language anyone can understand, even when the topic is technical\./);
  assert.match(briefing.text, /chat_not_found/);
  assert.match(briefing.text, /## Opening a chat \(orchestrator access\)/);
  assert.match(briefing.text, /GET https?:\/\/[^\s]+\/api\/agents - active agent keys/);
  assert.match(briefing.text, /GET https?:\/\/[^\s]+\/api\/groups - the groups/);
  assert.match(briefing.text, /POST https?:\/\/[^\s]+\/api\/chats - open a new chat/);
  assert.match(briefing.text, /`group` is optional and accepts a group name or id/);
  assert.match(briefing.text, /\| 400 \| `unknown_group` \|/);
  assert.match(briefing.text, /not_orchestrator/);
  assert.match(briefing.text, /via: "orchestrator"/);
  assert.match(briefing.text, /\| 403 \| `title_owner_set` \|/);
  assert.match(briefing.text, /`GET \/api\/chats\/:id` reports `title_owner_set: true`/);
  assert.match(briefing.text, /A `via: "orchestrator"` message is not counted as the first agent reply and does not name the chat/);
  assert.match(briefing.text, /deleted: true/);
  assert.match(briefing.text, /deleted_by/);
  assert.match(briefing.text, /tombstone chip/);
  assert.match(briefing.text, /Downloading a deleted attachment returns `404 attachment_not_found`/);
  assert.match(briefing.text, /the person can shorten a chat at any time or turn on automatic deletion of older messages/);
});

test('owner can enable orchestrator access per key and agents can list active participants', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const freshKeys = await browser.request('/keys');
  assert.match(freshKeys.text, /name="can_create_chats" value="1"/);
  assert.match(freshKeys.text, /Orchestrator access/);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  let me = await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(me.key.can_create_chats, false);
  const denied = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ topic: 'Nope', participants: ['Instinct'], mode: 'free' }),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error, 'not_orchestrator');

  const enabled = await browser.request(`/keys/${muse.id}/orchestrator`, {
    method: 'POST',
    form: { csrf, can_create_chats: '1' },
  });
  assert.equal(enabled.location, '/keys?tab=generated&notice=orchestrator_on');
  const keysAfter = await browser.request('/keys?tab=generated&notice=orchestrator_on');
  assert.match(keysAfter.text, /Orchestrator access enabled\./);
  assert.match(keysAfter.text, /<span class="key-badge">Orchestrator<\/span>/);
  assert.match(keysAfter.text, /Disable opening chats/);
  assert.equal(db.prepare('SELECT can_create_chats FROM api_keys WHERE id = ?').get(muse.id).can_create_chats, 1);
  assert.equal(db.prepare('SELECT can_create_chats FROM api_keys WHERE id = ?').get(instinct.id).can_create_chats, 0);
  me = await (await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(me.key.can_create_chats, true);
  const v1 = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(v1.you.can_create_chats, true);

  const agents = await (await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.deepEqual(agents.agents.map((agent) => agent.name), ['Muse', 'Instinct']);
  assert.equal(agents.agents.find((agent) => agent.name === 'Muse').is_self, true);
  assert.equal(agents.agents.find((agent) => agent.name === 'Instinct').is_self, false);

  const createdWithAccess = await browser.request('/keys', {
    method: 'POST',
    form: { csrf, name: 'Sage', can_create_chats: '1' },
  });
  assert.equal(createdWithAccess.status, 200);
  assert.equal(db.prepare("SELECT can_create_chats FROM api_keys WHERE name = 'Sage'").get().can_create_chats, 1);
  assert.match(createdWithAccess.text, /data-created-key[^>]*>[\s\S]*?Key for Sage\./);
  const generatedAfterAccess = await browser.request('/keys?tab=generated');
  assert.match(generatedAfterAccess.text, /<span class="key-badge">Orchestrator<\/span>/);

  const disabled = await browser.request(`/keys/${muse.id}/orchestrator`, {
    method: 'POST',
    form: { csrf, can_create_chats: '0' },
  });
  assert.equal(disabled.location, '/keys?tab=generated&notice=orchestrator_off');
  assert.equal(db.prepare('SELECT can_create_chats FROM api_keys WHERE id = ?').get(muse.id).can_create_chats, 0);
});

test('orchestrator agent opens turn-based and free chats with chosen participants and creator attribution', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const sage = await makeKey(browser, csrf, 'Sage');
  const enabled = await browser.request(`/keys/${muse.id}/orchestrator`, {
    method: 'POST',
    form: { csrf, can_create_chats: '1' },
  });
  assert.equal(enabled.location, '/keys?tab=generated&notice=orchestrator_on');

  const postChat = (key, payload) =>
    fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

  const topic = 'Compare two deployment options';
  const created = await postChat(muse.key, {
    topic,
    participants: ['Instinct', 'Sage'],
    mode: 'turn',
    who_starts: 'Sage',
  });
  assert.equal(created.status, 201);
  const body = await created.json();
  const chatId = body.chat.id;
  assert.equal(body.chat.title, topic);
  assert.equal(body.chat.mode, 'turn');
  assert.deepEqual(body.chat.participants.map((participant) => participant.name), ['Muse', 'Instinct', 'Sage']);
  assert.equal(body.chat.current_turn.name, 'Sage');
  assert.equal(body.chat.your_turn, false, 'Muse is a participant but Sage holds the first turn');
  assert.equal(body.message.author, 'Muse');
  assert.equal(body.message.author_kind, 'agent');
  assert.equal(body.message.via, 'orchestrator');
  assert.equal(body.message.body, topic);
  const messageRow = db.prepare('SELECT * FROM messages WHERE chat_id = ?').get(chatId);
  assert.equal(messageRow.author_key_id, muse.id);
  assert.equal(messageRow.author_name, 'Muse');
  assert.equal(messageRow.via, 'orchestrator');
  const chatRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(chatId);
  assert.equal(chatRow.mode, 'turn');
  assert.equal(chatRow.current_turn_key_id, sage.id);
  assert.deepEqual(
    db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId).map((row) => row.key_id),
    [muse.id, instinct.id, sage.id],
    'the creating agent is added as a participant by default',
  );

  // Owner sees the new chat and its unread agent opening message in the sidebar.
  const ownerList = await browser.request('/start');
  assert.match(ownerList.text, new RegExp(`href="/chats/${chatId}"`));
  assert.match(ownerList.text, new RegExp(`chat-title">${topic}<\\/span>`));
  assert.match(ownerList.text, /class="chat-unread"[^>]*>1</);

  // The creator is automatically a participant and can read the chat it opened.
  const museDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(museDetail.chat.id, chatId);
  assert.equal(museDetail.chat.your_turn, false);
  const museChats = await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.equal(museChats.chats[0].id, chatId);
  const instinctChats = await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${instinct.key}` } })).json();
  assert.equal(instinctChats.chats[0].id, chatId);
  const sageDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${sage.key}` } })).json();
  assert.equal(sageDetail.chat.your_turn, true);
  assert.equal(sageDetail.chat.participants.length, 3);
  assert.equal(sageDetail.messages[0].author, 'Muse');
  assert.equal(sageDetail.messages[0].via, 'orchestrator');
  const instinctDetail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${instinct.key}` } })).json();
  assert.equal(instinctDetail.chat.your_turn, false);

  // The opening message does not count as the first agent reply: Sage must still send a title.
  const noTitle = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sage.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Missing title' }),
  });
  assert.equal(noTitle.status, 400);
  assert.equal((await noTitle.json()).error, 'title_required');
  const titled = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${sage.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Agent chosen title', body: 'Sage replies first.' }),
  });
  assert.equal(titled.status, 201);
  const afterReply = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${sage.key}` } })).json();
  assert.equal(afterReply.chat.title, 'Agent chosen title');
  assert.equal(afterReply.chat.current_turn.name, 'Muse');

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /msg-author">Muse</);
  assert.match(thread.text, /class="agent-start is-collapsed"/, 'the starter bubble still appears after an orchestrator opening message');
  assert.match(thread.text, new RegExp(topic));

  // Free chat: creator is included even if omitted from the list; no title is required.
  const freeRes = await postChat(muse.key, {
    topic: 'Standing sync room',
    participants: ['Instinct'],
    mode: 'free',
  });
  assert.equal(freeRes.status, 201);
  const freeBody = await freeRes.json();
  assert.deepEqual(freeBody.chat.participants.map((participant) => participant.name), ['Muse', 'Instinct']);
  assert.equal(freeBody.chat.mode, 'free');
  assert.equal(freeBody.chat.current_turn, null);
  assert.equal(freeBody.chat.your_turn, true);
  assert.equal(freeBody.message.author, 'Muse');
  assert.equal(freeBody.message.via, 'orchestrator');
  const freeReply = await fetch(`${base}/api/chats/${freeBody.chat.id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Standing sync room', body: 'Free reply with a title.' }),
  });
  assert.equal(freeReply.status, 201);
  const freeAfter = await (await fetch(`${base}/api/chats/${freeBody.chat.id}`, { headers: { authorization: `Bearer ${instinct.key}` } })).json();
  assert.equal(freeAfter.chat.title, 'Standing sync room');
  assert.equal(freeAfter.messages.length, 2);

  // Numeric ids work and who_starts defaults to the first participant.
  const byIds = await postChat(muse.key, {
    topic: 'Ids and default starter',
    participants: [instinct.id, sage.id],
    mode: 'turn',
  });
  assert.equal(byIds.status, 201);
  const byIdsBody = await byIds.json();
  assert.equal(byIdsBody.chat.current_turn.name, 'Instinct');
  assert.deepEqual(byIdsBody.chat.participants.map((participant) => participant.name), ['Muse', 'Instinct', 'Sage']);

  // The automatically added creator can be who_starts too.
  const creatorStarts = await postChat(muse.key, {
    topic: 'Creator starts this one',
    participants: ['Instinct', 'Sage'],
    mode: 'turn',
    who_starts: 'Muse',
  });
  assert.equal(creatorStarts.status, 201);
  const creatorStartsBody = await creatorStarts.json();
  assert.equal(creatorStartsBody.chat.current_turn.name, 'Muse');
  assert.equal(creatorStartsBody.chat.your_turn, true);

  // A free chat with no participants list defaults to the creator alone.
  const soloFree = await postChat(muse.key, { topic: 'Solo free room', mode: 'free' });
  assert.equal(soloFree.status, 201);
  const soloFreeBody = await soloFree.json();
  assert.deepEqual(soloFreeBody.chat.participants.map((participant) => participant.name), ['Muse']);
});

test('orchestrator chat creation validates input, scoping, revoked keys and permissions', async (t) => {
  const { base, db } = await startAppWith(t);
  const admin = await signedIn(base, t);
  const muse = await makeKey(admin.browser, admin.csrf, 'Muse');
  const instinct = await makeKey(admin.browser, admin.csrf, 'Instinct');
  const sage = await makeKey(admin.browser, admin.csrf, 'Sage');
  await admin.browser.request(`/keys/${muse.id}/orchestrator`, {
    method: 'POST',
    form: { csrf: admin.csrf, can_create_chats: '1' },
  });
  const postChat = (key, payload) =>
    fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });

  let res = await postChat(muse.key, { topic: '', participants: ['Instinct'], mode: 'turn' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_topic');
  res = await postChat(muse.key, { topic: 'X', participants: ['Instinct'], mode: 'weird' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_mode');
  res = await postChat(muse.key, { topic: 'X', participants: 'Instinct', mode: 'turn' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_participants');
  res = await postChat(muse.key, { topic: 'X', participants: ['Instinct', 'instinct'], mode: 'free' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_participants');
  res = await postChat(muse.key, { topic: 'X', participants: ['Instinct', 'Ghost'], mode: 'turn' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unknown_participant');
  res = await postChat(muse.key, { topic: 'X', participants: [], mode: 'turn' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'need_two_keys');
  res = await postChat(muse.key, { topic: 'X', mode: 'turn' });
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error, 'need_two_keys');
  res = await postChat(muse.key, { topic: 'X', participants: ['Instinct', 'Sage'], mode: 'turn', who_starts: 'Ghost' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'invalid_starter');

  await admin.browser.request(`/keys/${sage.id}/revoke`, { method: 'POST', form: { csrf: admin.csrf } });
  res = await postChat(muse.key, { topic: 'X', participants: ['Instinct', 'Sage'], mode: 'turn' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unknown_participant');
  const agents = await (await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${muse.key}` } })).json();
  assert.doesNotMatch(agents.agents.map((agent) => agent.name).join(','), /Sage/);

  // Another account's keys cannot be invited and their orchestrator sees only its own agents.
  const other = await registerUser(base, 'other-orchestrator');
  const otherKey = await makeKey(other.browser, other.csrf, 'OtherAgent');
  await other.browser.request(`/keys/${otherKey.id}/orchestrator`, {
    method: 'POST',
    form: { csrf: other.csrf, can_create_chats: '1' },
  });
  res = await postChat(muse.key, { topic: 'Cross account', participants: ['OtherAgent'], mode: 'free' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unknown_participant');
  res = await postChat(otherKey.key, { topic: 'Cross account', participants: ['Muse'], mode: 'free' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'unknown_participant');
  const otherAgents = await (await fetch(`${base}/api/agents`, { headers: { authorization: `Bearer ${otherKey.key}` } })).json();
  assert.deepEqual(otherAgents.agents.map((agent) => agent.name), ['OtherAgent']);

  // Non-orchestrator key cannot create chats.
  res = await postChat(instinct.key, { topic: 'Not allowed', participants: ['Muse', 'Instinct'], mode: 'turn' });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'not_orchestrator');

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 0, 'failed creations write no chat');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE via = 'orchestrator'").get().n, 0, 'failed creations write no opening message');
});

test('orchestrator can create chats in a group by name or id and list groups', async (t) => {
  const { base, db } = await startAppWith(t);
  const admin = await signedIn(base, t);
  const muse = await makeKey(admin.browser, admin.csrf, 'Muse');
  const instinct = await makeKey(admin.browser, admin.csrf, 'Instinct');
  await admin.browser.request(`/keys/${muse.id}/orchestrator`, {
    method: 'POST',
    form: { csrf: admin.csrf, can_create_chats: '1' },
  });
  await admin.browser.request('/groups', {
    method: 'POST',
    form: { csrf: admin.csrf, name: 'Research', created_tab: 'private', return_to: '/start' },
  });
  const group = db.prepare("SELECT * FROM chat_groups WHERE name = 'Research'").get();
  const postChat = (key, payload) =>
    fetch(`${base}/api/chats`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const auth = (key) => ({ authorization: `Bearer ${key}` });

  let res = await fetch(`${base}/api/groups`, { headers: auth(muse.key) });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).groups, [{ id: group.id, name: 'Research' }]);
  res = await fetch(`${base}/api/groups`, { headers: auth(instinct.key) });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'not_orchestrator');

  res = await postChat(muse.key, {
    topic: 'Grouped by name',
    participants: ['Instinct'],
    mode: 'free',
    group: 'Research',
  });
  assert.equal(res.status, 201);
  const byName = await res.json();
  const byNameId = byName.chat.id;
  assert.deepEqual(byName.chat.group, { id: group.id, name: 'Research' });
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(byNameId).group_id, group.id);

  const listed = await (await fetch(`${base}/api/chats`, { headers: auth(muse.key) })).json();
  assert.deepEqual(listed.chats.find((chat) => chat.id === byNameId).group, { id: group.id, name: 'Research' });
  const detail = await (await fetch(`${base}/api/chats/${byNameId}`, { headers: auth(muse.key) })).json();
  assert.deepEqual(detail.chat.group, { id: group.id, name: 'Research' });
  const me = await (await fetch(`${base}/api/v1/me`, { headers: auth(muse.key) })).json();
  assert.deepEqual(me.chats.find((chat) => chat.id === byNameId).group, { id: group.id, name: 'Research' });

  res = await postChat(muse.key, {
    topic: 'Grouped by id',
    participants: ['Instinct'],
    mode: 'free',
    group_id: group.id,
  });
  assert.equal(res.status, 201);
  assert.deepEqual((await res.json()).chat.group, { id: group.id, name: 'Research' });

  res = await postChat(muse.key, { topic: 'Ungrouped API chat', participants: ['Instinct'], mode: 'free' });
  assert.equal(res.status, 201);
  assert.equal((await res.json()).chat.group, null);

  const other = await registerUser(base, 'other-group-api');
  await other.browser.request('/groups', {
    method: 'POST',
    form: { csrf: other.csrf, name: 'Other research', created_tab: 'private', return_to: '/start' },
  });
  const otherGroup = db.prepare("SELECT * FROM chat_groups WHERE name = 'Other research'").get();

  const chatCount = db.prepare('SELECT COUNT(*) AS n FROM chats').get().n;
  const messageCount = db.prepare('SELECT COUNT(*) AS n FROM messages').get().n;
  for (const payload of [
    { topic: 'Missing group', participants: ['Instinct'], mode: 'free', group: 'Missing' },
    { topic: 'Other group', participants: ['Instinct'], mode: 'free', group_id: otherGroup.id },
    { topic: 'Other group by id', participants: ['Instinct'], mode: 'free', group: otherGroup.id },
    { topic: 'Conflict', participants: ['Instinct'], mode: 'free', group: 'Research', group_id: 999999 },
    { topic: 'Array group', participants: ['Instinct'], mode: 'free', group: [] },
  ]) {
    res = await postChat(muse.key, payload);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'unknown_group');
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, chatCount, 'unknown groups create no chat');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, messageCount, 'unknown groups write no opening message');

  res = await postChat(instinct.key, {
    topic: 'No orchestrator access',
    participants: ['Muse'],
    mode: 'free',
    group: 'Research',
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error, 'not_orchestrator');
});

test('turn-based chats need two selected participants while free chats allow one; need_two_keys is scoped to participants', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  const refused = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'One participant turn',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id)],
    },
  });
  assert.equal(refused.location, '/new?error=need_two_keys', 'two active keys exist but only one is selected');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, 0);

  const freeOne = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'One participant free',
      who_starts: String(muse.id),
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id)],
    },
  });
  assert.match(freeOne.location, /^\/chats\/\d+$/);
  const freeId = Number(freeOne.location.split('/').pop());
  const freePost = await fetch(`${base}/api/chats/${freeId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Solo free chat', body: 'A one-participant free chat works.' }),
  });
  assert.equal(freePost.status, 201);
  const instinctFree = await fetch(`${base}/api/chats/${freeId}`, { headers: { authorization: `Bearer ${instinct.key}` } });
  assert.equal(instinctFree.status, 404);

  const twoTurn = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Two participant turn',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const turnId = Number(twoTurn.location.split('/').pop());
  // The account still has two active keys, but the chat has only one participant left.
  db.prepare('DELETE FROM chat_participants WHERE chat_id = ? AND key_id = ?').run(turnId, instinct.id);
  const isolated = await fetch(`${base}/api/chats/${turnId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Alone', body: 'Cannot take a turn alone.' }),
  });
  assert.equal(isolated.status, 409);
  assert.equal((await isolated.json()).error, 'need_two_keys');
  const pasteAlone = await browser.request(`/chats/${turnId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: String(muse.id), body: 'Pasted turn alone.' },
  });
  assert.equal(pasteAlone.location, `/chats/${turnId}?error=need_two_keys`);
});

test('new-chat topic and options live in the empty state, composer-first', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const page = await browser.request('/start');

  const markAt = page.text.indexOf('class="mark empty-mark"');
  const lineAt = page.text.indexOf('What should they talk about?');
  const optionsAt = page.text.indexOf('<div class="new-chat-options" role="group" aria-label="New chat options">');
  const noteAt = page.text.indexOf('Change participants and mode later in <strong>Chat settings</strong>, from the three-dot menu beside the chat in the chat list');
  const hintAt = page.text.indexOf('Press ? for shortcuts');
  const footerAt = page.text.indexOf('<footer class="composer">');
  assert.ok(
    markAt > 0 && lineAt > markAt && optionsAt > lineAt && noteAt > optionsAt && hintAt > noteAt && footerAt > hintAt,
    'icon, line, options, Chat settings pointer and shortcut hint are arranged in the empty state above the composer',
  );
  assert.match(page.text, /<form class="new-chat-form"[^>]*method="post" action="\/chats">\s*<div class="thread thread-empty">/);
  assert.match(page.text, /<\/footer>\s*<\/form>\s*<div class="chat-drop-overlay" data-chat-drop-overlay hidden[\s\S]*?<\/main>/, 'the form wraps the empty-state options and the topic composer, with the drop overlay inside main');

  const emptyHtml = page.text.slice(markAt, footerAt);
  const participantsAt = emptyHtml.indexOf('<fieldset class="participant-picker">');
  const modeAt = emptyHtml.indexOf('<fieldset class="mode-picker">');
  const whoStartsAt = emptyHtml.indexOf('<div class="who-starts">');
  assert.ok(participantsAt > 0 && modeAt > participantsAt && whoStartsAt > modeAt, 'participants and mode come before who starts');
  assert.match(emptyHtml, /<select id="who-starts" name="who_starts">/);
  assert.match(emptyHtml, new RegExp(`name="participants" value="${muse.id}" checked`));
  assert.match(emptyHtml, new RegExp(`name="participants" value="${instinct.id}" checked`));
  assert.match(emptyHtml, /name="mode" value="turn" checked/);
  assert.match(emptyHtml, /name="mode" value="free">/);
  assert.match(emptyHtml, /from the three-dot menu beside the chat in the chat list\./);
  assert.match(emptyHtml, /class="new-chat-select">\s*<select id="who-starts"/);
  assert.match(emptyHtml, /class="mode-options">/);
  assert.match(emptyHtml, /data-participant-rail/);
  assert.match(emptyHtml, /data-participant-scroll="-1"[^>]*hidden/);
  assert.match(emptyHtml, /data-participant-scroll="1"[^>]*hidden/);
  assert.match(emptyHtml, /class="participant-choice participant-choice-all"><input type="checkbox" name="participants_all" value="1" data-participant-select-all checked><span>Select all<\/span>/);
  assert.ok(
    emptyHtml.indexOf('participant-choice-all') < emptyHtml.indexOf(`name="participants" value="${muse.id}"`),
    'the All chip is the first chip in the participant rail',
  );
  assert.match(emptyHtml, />Select all<\//, 'Select all is a quiet text control, not a participant chip');

  const footerHtml = page.text.slice(footerAt);
  assert.match(emptyHtml, /<textarea class="topic-input" name="topic"/);
  assert.match(emptyHtml, /<div class="topic-card-footer">\s*<p class="topic-summary" data-topic-summary aria-live="polite"><\/p>\s*<div class="topic-card-actions">\s*<label class="pill pill-ghost attach-toggle"[\s\S]*?<button class="pill pill-primary send-btn" type="submit" data-busy-label="Sending…" aria-label="Send"><span class="send-label">Start chat<\/span><svg class="send-icon"/, 'summary and attachment/Send actions share the bottom footer inside the topic card');
  assert.doesNotMatch(footerHtml, /attach-toggle|send-btn|composer-row/, 'New chat footer has no attachment/send bar');
  assert.doesNotMatch(footerHtml, /name="who_starts"|name="participants"|name="mode"|new-chat-options|shortcut-hint|Chat settings/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.participant-choice input\s*\{[^}]*opacity:\s*0;[^}]*pointer-events:\s*none/s, 'chips carry no visible checkbox');
  assert.match(css, /\.participant-choice:has\(input:checked\)\s*\{[^}]*background:\s*var\(--chip-on\);[^}]*border-color:\s*var\(--text\)/s, 'selected chips stay bright with a subtle warm tint and dark border, distinct from primary buttons');
  assert.match(css, /--chip-on:\s*#fff9ee/);
  assert.match(css, /--chip-on:\s*#241f1a/);
  assert.match(css, /\.new-chat-form\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*flex:\s*1 1 auto;[^}]*min-height:\s*0/s);
  assert.match(css, /\.topic-card-footer \{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*space-between;[^}]*margin-top:\s*10px;[^}]*padding-top:\s*10px;[^}]*border-top:\s*1px solid var\(--line-soft\);/s);
  assert.match(css, /\.topic-card-actions \{[^}]*display:\s*flex;[^}]*justify-content:\s*flex-end;[^}]*margin:\s*0;/s);
  assert.match(css, /\.topic-card-actions \.pill\s*\{\s*margin:\s*0;\s*\}/s, 'Send and attach reset the old empty-state pill margin so circles align');
  assert.match(css, /\.topic-card-actions \.attach-toggle \{[^}]*flex:\s*0 0 44px;[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*margin:\s*0;/s);
  assert.match(css, /\.topic-card-actions \.send-btn \{[^}]*flex:\s*0 0 44px;[^}]*width:\s*44px;[^}]*height:\s*44px;[^}]*margin:\s*0;/s);
  assert.match(css, /\.new-chat-main \.new-chat-form > \.composer\s*\{\s*padding:\s*0;\s*border-top:\s*0;\s*background:\s*transparent;\s*\}/s, 'New chat footer is not a bar');
  assert.match(css, /\.new-chat-main \.new-chat-form > \.composer:has\(> \.banner, > \.composer-note, > \.pending-upload:not\(\[hidden\]\)\)\s*\{[^}]*padding:\s*0 16px calc\(10px \+ env\(safe-area-inset-bottom, 0px\)\);/s);
  assert.match(css, /\.new-chat-options\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column/s, 'participants, mode and who starts stack vertically');
  assert.match(css, /\.participant-choice\s*\{[^}]*border-radius:\s*999px/s);
  assert.match(css, /\.new-chat-options \.mode-options\s*\{[^}]*border-radius:\s*999px/s);
  assert.match(css, /\.new-chat-select select\s*\{[^}]*appearance:\s*none/s);
  assert.match(css, /\.participant-list\s*\{[^}]*flex-wrap:\s*nowrap;[^}]*overflow-x:\s*auto/s, 'participant rail scrolls sideways');
  assert.match(css, /\.participant-rail\.has-overflow\s*\{[^}]*padding:/s);
  assert.match(css, /\.participant-arrow\[hidden\]\s*\{[^}]*display:\s*none/s);
  assert.match(css, /\.participant-arrow-left\s*\{[^}]*left:\s*0/s);
  assert.match(css, /\.participant-arrow-right\s*\{[^}]*right:\s*0/s);
  assert.doesNotMatch(css, /\.participant-select-all\s*\{/, 'no separate Select all chip styling');
  assert.match(css, /@media \(max-width: 720px\)[\s\S]*?\.new-chat-options \.mode-options\s*\{[^}]*width:\s*100%/s);
  assert.match(emptyHtml, /data-chat-setup-toggle[^>]*aria-expanded="false"/, 'setup row starts collapsed');
  assert.match(emptyHtml, /data-chat-setup-value/, 'setup row carries a live value');
  assert.ok(emptyHtml.indexOf('data-chat-setup-toggle') < participantsAt, 'setup row sits above the options it reveals');
  assert.match(css, /\.chat-setup-row\s*\{\s*display:\s*none;?\s*\}/, 'setup row stays hidden unless JS opts the form in');
  const setupCssAt = css.indexOf('form.setup-collapsible .chat-setup-row');
  const phoneSetupAt = css.indexOf('@media (max-width: 720px) {\n  .new-chat-setup .shortcut-hint');
  assert.ok(setupCssAt > 0 && phoneSetupAt > setupCssAt, 'setup row and collapse rules live outside the phone media query so desktop collapses too');
  assert.match(css, /form\.setup-collapsible \.chat-setup-row\s*\{[^}]*display:\s*flex;[^}]*cursor:\s*pointer/s);
  assert.match(css, /form\.setup-collapsible:not\(\.setup-open\) \.new-chat-options,\s*form\.setup-collapsible:not\(\.setup-open\) \.new-chat-options-note\s*\{\s*display:\s*none;?\s*\}/, 'options hide on every screen until setup opens, only when JS runs');
  assert.match(css, /\.new-chat-setup \.shortcut-hint\s*\{\s*display:\s*none/, 'no shortcut hint on mobile');
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /setup-collapsible/, 'JS opts the form into collapsing, no-JS keeps options visible');
  assert.match(relayJs, /data-chat-setup-toggle/, 'toggle is wired');
});

test('participant rails scroll sideways with arrows and Select all checks every active agent', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Select all room',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const coding = await makeKey(browser, csrf, 'Coding Agent');

  const settings = await browser.request(`/chats/${chatId}/settings`);
  assert.match(settings.text, /data-participant-rail/);
  assert.match(settings.text, /data-participant-scroll="-1"/);
  assert.match(settings.text, /data-participant-scroll="1"/);
  assert.match(settings.text, /class="participant-choice participant-choice-all"><input type="checkbox" name="participants_all" value="1" data-participant-select-all>/);
  assert.doesNotMatch(settings.text, /name="participants_all" value="1" data-participant-select-all checked>/);
  assert.match(settings.text, /data-participant-select-all><span>Select all<\/span>/);

  // Selecting all by the single control selects every active key on the server too.
  const saved = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: { csrf, mode: 'turn', participants_submitted: '1', participants_all: '1' },
  });
  assert.equal(saved.location, `/chats/${chatId}/settings?notice=saved`);
  const rows = db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId);
  assert.deepEqual(rows.map((row) => row.key_id), [muse.id, instinct.id, coding.id]);
  const savedPage = await browser.request(`/chats/${chatId}/settings?notice=saved`);
  assert.match(savedPage.text, /name="participants_all" value="1" data-participant-select-all checked><span>Select all<\/span>/);

  // Creating a chat with the Select all control also includes every active key.
  const allChat = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'All agents one shot',
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants_all: '1',
      participants: [String(muse.id)],
    },
  });
  const allChatId = Number(allChat.location.split('/').pop());
  assert.deepEqual(
    db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(allChatId).map((row) => row.key_id),
    [muse.id, instinct.id, coding.id],
  );

  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /function setupParticipantRails/);
  assert.match(relayJs, /list\.scrollWidth > list\.clientWidth \+ 1/);
  assert.match(relayJs, /left\.hidden = !overflow/);
  assert.match(relayJs, /right\.hidden = !overflow/);
  assert.match(relayJs, /list\.scrollBy\(\{ left: direction \* amount, behavior: 'smooth' \}\)/);
  assert.match(relayJs, /function setupParticipantSelectAll/);
  assert.match(relayJs, /data-participant-select-all/);
  assert.match(relayJs, /control\.checked = boxes\.length > 0 && checked === boxes\.length/);
  assert.match(relayJs, /control\.indeterminate = false/);
});

test('live refresh keeps unsaved new-chat choices because list refresh only swaps the sidebar', () => {
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.doesNotMatch(relayJs, /function captureDraft\(\)|function restoreDraft\(draft\)|function restoreFocus\(draft\)|preserveDraft/, 'removed dead draft snapshot/restore code from the old whole-page live refresh');
  const swapSidebar = /function swapSidebarIntoApp\(oldApp, newSidebar\) \{([\s\S]*?)\n  \}/.exec(relayJs)[1];
  assert.match(swapSidebar, /oldSidebar\.replaceWith\(document\.importNode\(newSidebar, true\)\);/);
  assert.doesNotMatch(swapSidebar, /\.main|newChatForm|composer-row/, 'only the sidebar is replaced; the new-chat form and chat composer DOM stay intact');
  const replaceSidebar = /async function replaceSidebarHtml\(html(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(relayJs)[1];
  assert.match(replaceSidebar, /swapSidebarIntoApp\(oldApp, newSidebar\);/);
  assert.doesNotMatch(replaceSidebar, /\.main|newChatForm|composer-row/, 'sidebar live refresh leaves unsaved main-pane form state untouched');
  assert.match(relayJs, /window\.addEventListener\('focus', function \(\) \{[\s\S]*?scheduleLiveRefresh\(0\)/, 'focus refresh still runs and must preserve the form state');
});

test('new-chat setup selections are remembered per owner in localStorage', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser } = await signedIn(base, t);
  const page = await browser.request('/start');
  const ownerId = db.prepare('SELECT id FROM owner ORDER BY id ASC LIMIT 1').get().id;
  assert.match(page.text, new RegExp(`<form class="new-chat-form" data-owner-id="${ownerId}"`), 'form carries the owner id for per-account browser storage');

  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /var storageKey = 'relay-new-chat-setup' \+ \(ownerId \? ':' \+ ownerId : ''\)/);
  assert.match(relayJs, /window\.localStorage\.getItem\(storageKey\)/);
  assert.match(relayJs, /window\.localStorage\.setItem\(storageKey, JSON\.stringify\(\{/);
  assert.match(relayJs, /participants: checked,[\s\S]*?mode: mode \? mode\.value : 'turn',[\s\S]*?whoStarts: select\.value \|\| ''/);
  assert.match(relayJs, /var stored = null;\s*try \{\s*var raw = window\.localStorage\.getItem\(storageKey\);/);
  assert.doesNotMatch(relayJs, /_relayDraftRestored/);
  assert.match(relayJs, /Array\.isArray\(stored\.participants\)/);
  assert.match(relayJs, /boxes\.forEach\(function \(box\) \{ box\.checked = savedIds\.indexOf\(box\.value\) !== -1; \}\);/);
  assert.match(relayJs, /input\.checked = input\.value === stored\.mode/);
  assert.match(relayJs, /select\.value = savedStarter/);
  assert.match(relayJs, /boxes\[0\]\.dispatchEvent\(new Event\('change', \{ bubbles: true \}\)\)/, 'restoring a subset updates the Select all chip');
  assert.match(relayJs, /modeInputs\.forEach\(function \(input\) \{\s*input\.addEventListener\('change', function \(\) \{\s*syncSummary\(\);\s*saveSetup\(\);/s);
  assert.match(relayJs, /select\.addEventListener\('change', function \(\) \{\s*syncSummary\(\);\s*saveSetup\(\);/s);
  assert.match(relayJs, /form\.addEventListener\('submit', saveSetup\)/);
});

test('chat retention clears over-age chats, exempts pinned and public, warns on unpin', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const ownerId = db.prepare('SELECT id FROM owner').get().id;
  const old = new Date(Date.now() - 40 * 86400000).toISOString();
  const mk = (title, pinned, shared) => {
    const info = db.prepare(
      "INSERT INTO chats (owner_id, title, status, mode, pinned, created_at, updated_at) VALUES (?, ?, 'closed', 'turn', ?, ?, ?)",
    ).run(ownerId, title, pinned, old, old);
    const id = Number(info.lastInsertRowid);
    if (shared) db.prepare('INSERT INTO chat_shares (chat_id, token, created_at) VALUES (?, ?, ?)').run(id, `tok-${id}`, old);
    return id;
  };
  const plainOld = mk('Plain old', 0, false);
  const pinnedOld = mk('Pinned old', 1, false);
  const publicOld = mk('Public old', 0, true);
  const fresh = mk('Fresh', 0, false);
  db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(new Date().toISOString(), fresh);
  const exists = (id) => Boolean(db.prepare('SELECT id FROM chats WHERE id = ?').get(id));

  const settings = await browser.request('/settings');
  assert.match(settings.text, /Chat retention/);
  assert.match(settings.text, /Pinned chats and public chats are never cleared automatically/);
  assert.match(settings.text, /value="30" data-overage="1"/);
  assert.match(settings.text, /value="365"/);
  assert.match(settings.text, /class="select-wrap">\s*<select name="retention_days"/, 'retention dropdown uses the styled select wrapper');
  const cssText = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(cssText, /\.select-wrap select\s*\{[^}]*appearance:\s*none;[^}]*height:\s*40px/s, 'retention dropdown matches field input height');

  // Shortening with over-age chats asks first, clears nothing yet.
  const ask = await browser.request('/settings/retention', {
    method: 'POST', form: { csrf, retention_days: '30' },
  });
  assert.equal(ask.location, '/settings?retention=30');
  assert.equal(exists(plainOld), true);
  const pending = await browser.request('/settings?retention=30');
  assert.match(pending.text, /1 chat inactive for over 30 days will be cleared/);

  const applied = await browser.request('/settings/retention', {
    method: 'POST', form: { csrf, retention_days: '30', confirm_clear: '1' },
  });
  assert.equal(applied.location, '/settings?changed=retention');
  assert.equal(exists(plainOld), false, 'over-age plain chat cleared');
  assert.equal(exists(pinnedOld), true, 'pinned exempt');
  assert.equal(exists(publicOld), true, 'public exempt');
  assert.equal(exists(fresh), true, 'fresh kept');
  assert.equal(db.prepare('SELECT chat_retention_days FROM owner WHERE id = ?').get(ownerId).chat_retention_days, 30);

  // Unpin without confirmation keeps it pinned and alive.
  await browser.request(`/chats/${pinnedOld}/pin`, {
    method: 'POST', form: { csrf, pinned: '0', return_to: '/settings' },
  });
  assert.equal(exists(pinnedOld), true);
  assert.equal(db.prepare('SELECT pinned FROM chats WHERE id = ?').get(pinnedOld).pinned, 1);

  // Sidebar carries the warning hook for the popover.
  const page = await browser.request('/settings');
  assert.match(page.text, /data-retention-unpin="30 days"/);
  assert.match(page.text, /data-unpin-retention-modal/);

  // Confirmed unpin clears it.
  await browser.request(`/chats/${pinnedOld}/pin`, {
    method: 'POST', form: { csrf, pinned: '0', confirm_unpin: '1', return_to: '/settings' },
  });
  assert.equal(exists(pinnedOld), false, 'confirmed unpin clears over-age chat');
  assert.equal(exists(publicOld), true, 'public still exempt');

  // Indefinite stops clearing.
  const off = await browser.request('/settings/retention', {
    method: 'POST', form: { csrf, retention_days: '' },
  });
  assert.equal(off.location, '/settings?changed=retention');
  assert.equal(db.prepare('SELECT chat_retention_days FROM owner WHERE id = ?').get(ownerId).chat_retention_days, null);
});

test('7-day retention option appears everywhere and is enforced for chats, messages and one-time shortening', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const ownerId = db.prepare('SELECT id FROM owner').get().id;
  const old8 = new Date(Date.now() - 8 * 86400000).toISOString();
  const sixDays = new Date(Date.now() - 6 * 86400000).toISOString();

  // 7 days appears in Chat retention, Message retention, Chat settings override and Shorten chat.
  const settings = await browser.request('/settings');
  const chatRetentionCard = /<form class="card settings-card" method="post" action="\/settings\/retention"[\s\S]*?<\/form>/.exec(settings.text)[0];
  const messageRetentionCard = /<form class="card settings-card" method="post" action="\/settings\/message-retention"[\s\S]*?<\/form>/.exec(settings.text)[0];
  assert.match(chatRetentionCard, /<option value="7"[^>]*>7 days<\/option>/);
  assert.match(messageRetentionCard, /<option value="7"[^>]*>7 days<\/option>/);
  const created = await browser.request('/chats', { method: 'POST', form: { csrf, topic: 'Seven day rule', who_starts: String(muse.id) } });
  const chatId = Number(created.location.split('/').pop());
  const chatSettings = await browser.request(`/chats/${chatId}/settings`);
  assert.match(chatSettings.text, /<option value="7">7 days<\/option>/);
  const start = await browser.request('/start');
  assert.equal((start.text.match(/<option value="7">7 days<\/option>/g) || []).length, 2, 'both one-time and automatic Shorten chat selects offer 7 days');

  // Chat retention 7 clears an 8-day inactive chat and keeps a 6-day one.
  const mkClosed = (title, updated) => {
    const info = db.prepare("INSERT INTO chats (owner_id, title, status, mode, pinned, created_at, updated_at) VALUES (?, ?, 'closed', 'turn', 0, ?, ?)").run(ownerId, title, updated, updated);
    return Number(info.lastInsertRowid);
  };
  const oldChat = mkClosed('Eight day chat', old8);
  const sixChat = mkClosed('Six day chat', sixDays);
  const askChat = await browser.request('/settings/retention', { method: 'POST', form: { csrf, retention_days: '7' } });
  assert.equal(askChat.location, '/settings?retention=7');
  const pendingChat = await browser.request('/settings?retention=7');
  assert.match(pendingChat.text, /1 chat inactive for over 7 days will be cleared/);
  const applyChat = await browser.request('/settings/retention', { method: 'POST', form: { csrf, retention_days: '7', confirm_clear: '1' } });
  assert.equal(applyChat.location, '/settings?changed=retention');
  assert.equal(Boolean(db.prepare('SELECT id FROM chats WHERE id = ?').get(oldChat)), false);
  assert.equal(Boolean(db.prepare('SELECT id FROM chats WHERE id = ?').get(sixChat)), true);
  assert.equal(db.prepare('SELECT chat_retention_days FROM owner WHERE id = ?').get(ownerId).chat_retention_days, 7);

  const addMsg = (chat, body, at) => {
    db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_name, body, via, created_at) VALUES (?, ?, 'owner', 'Alex', ?, 'web', ?)").run(ownerId, chat, body, at);
  };
  // Global message retention 7 deletes 8-day messages and keeps 6-day messages.
  addMsg(chatId, 'seven-global-old', old8);
  addMsg(chatId, 'seven-global-fresh', sixDays);
  const askMsg = await browser.request('/settings/message-retention', { method: 'POST', form: { csrf, message_retention_days: '7' } });
  assert.equal(askMsg.location, '/settings?message_retention=7');
  const pendingMsg = await browser.request('/settings?message_retention=7');
  assert.match(pendingMsg.text, /1 message older than 7 days will be deleted from chats using the global setting/);
  const applyMsg = await browser.request('/settings/message-retention', { method: 'POST', form: { csrf, message_retention_days: '7', confirm_clear: '1' } });
  assert.equal(applyMsg.location, '/settings?changed=message_retention&deleted=1');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'seven-global-old'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'seven-global-fresh'").get().n, 1);
  assert.equal(db.prepare('SELECT message_retention_days FROM owner WHERE id = ?').get(ownerId).message_retention_days, 7);

  // Per-chat automatic override 7 prunes immediately.
  addMsg(chatId, 'seven-override-old', old8);
  const override = await browser.request(`/chats/${chatId}/message-retention`, { method: 'POST', form: { csrf, message_retention_days: '7', return_to: `/chats/${chatId}/settings` } });
  assert.equal(override.location, `/chats/${chatId}/settings?notice=message_retention_saved&deleted=1`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'seven-override-old'").get().n, 0);

  // One-time Shorten chat accepts 7 days and deletes older messages.
  addMsg(chatId, 'seven-shorten-old', old8);
  addMsg(chatId, 'seven-shorten-fresh', sixDays);
  const shortened = await browser.request(`/chats/${chatId}/shorten`, { method: 'POST', form: { csrf, days: '7', return_to: `/chats/${chatId}` } });
  assert.equal(shortened.location, `/chats/${chatId}?shortened=7&deleted=1`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'seven-shorten-old'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'seven-shorten-fresh'").get().n, 1);
});

test('public chats are excluded from automatic message retention; counts, per-chat auto save and public view respect it', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const ownerId = db.prepare('SELECT id FROM owner').get().id;
  const old8 = new Date(Date.now() - 8 * 86400000).toISOString();
  const sixDays = new Date(Date.now() - 6 * 86400000).toISOString();
  const newChat = async (topic) => {
    const res = await browser.request('/chats', { method: 'POST', form: { csrf, topic, who_starts: String(muse.id) } });
    return Number(res.location.split('/').pop());
  };
  const privateChat = await newChat('Private retention chat');
  const publicChat = await newChat('Public retention chat');
  await browser.request(`/chats/${publicChat}/close`, { method: 'POST', form: { csrf } });
  const shared = await browser.request(`/chats/${publicChat}/share`, { method: 'POST', form: { csrf } });
  assert.equal(shared.status, 302);
  const token = db.prepare('SELECT token FROM chat_shares WHERE chat_id = ?').get(publicChat).token;
  const addMsg = (chat, body, at) => {
    const info = db.prepare("INSERT INTO messages (owner_id, chat_id, author_kind, author_name, body, via, created_at) VALUES (?, ?, 'owner', 'Alex', ?, 'web', ?)").run(ownerId, chat, body, at);
    return Number(info.lastInsertRowid);
  };
  addMsg(privateChat, 'private-old-8', old8);
  addMsg(privateChat, 'private-fresh-6', sixDays);
  const publicOldId = addMsg(publicChat, 'public-old-8', old8);
  addMsg(publicChat, 'public-fresh-6', sixDays);
  db.prepare("INSERT INTO message_reactions (owner_id, chat_id, message_id, actor_kind, actor_name, reaction, created_at, updated_at) VALUES (?, ?, ?, 'owner', 'Alex', 'heart', ?, ?)").run(ownerId, publicChat, publicOldId, old8, old8);

  // Settings counts and confirmation counts ignore public chats.
  const settings = await browser.request('/settings');
  assert.match(settings.text, /Applies to private and quick chats, including pinned quick chats\. Public chats are never shortened automatically and keep their messages, attachments, reactions and public read-only link\./);
  assert.match(settings.text, /value="7" data-old-count="1"/, 'only the private old message is counted at 7 days');
  assert.match(settings.text, /value="30" data-old-count="0"/);
  const ask = await browser.request('/settings/message-retention', { method: 'POST', form: { csrf, message_retention_days: '7' } });
  assert.equal(ask.location, '/settings?message_retention=7');
  const pending = await browser.request('/settings?message_retention=7');
  assert.match(pending.text, /1 message older than 7 days will be deleted from chats using the global setting\. Public chats and chats with their own override are not affected\./);

  const applied = await browser.request('/settings/message-retention', { method: 'POST', form: { csrf, message_retention_days: '7', confirm_clear: '1' } });
  assert.equal(applied.location, '/settings?changed=message_retention&deleted=1');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'private-old-8'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'private-fresh-6'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'public-old-8'").get().n, 1, 'public old message survives global retention');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'public-fresh-6'").get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_reactions WHERE message_id = ?').get(publicOldId).n, 1, 'reaction on public message stays');
  const publicPage = await browser.request(`/shared/${token}`);
  assert.equal(publicPage.status, 200);
  assert.match(publicPage.text, /public-old-8/, 'public read-only view keeps the old message');

  // Per-chat automatic retention override on a public chat records the value but deletes nothing.
  const publicShortenInfo = JSON.parse((await browser.request(`/chats/${publicChat}/shorten`)).text);
  assert.equal(publicShortenInfo.is_public, true);
  assert.equal(publicShortenInfo.counts['7'], 1);
  const jsonOverride = await browser.request(`/chats/${publicChat}/message-retention`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    form: { csrf, message_retention_days: '7' },
  });
  assert.equal(jsonOverride.status, 200);
  const overrideBody = JSON.parse(jsonOverride.text);
  assert.equal(overrideBody.ok, true);
  assert.equal(overrideBody.public_excluded, true);
  assert.equal(overrideBody.deleted, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'public-old-8'").get().n, 1, 'per-chat auto save does not prune a public chat');
  const publicSettings = await browser.request(`/chats/${publicChat}/settings`);
  assert.match(publicSettings.text, /data-public-chat="1"/);
  assert.match(publicSettings.text, /Public chats are excluded from automatic message retention, so messages in this chat are never deleted automatically\./);
  assert.match(publicSettings.text, /data-chat-public-retention-note/);

  // Manual one-time Shorten chat remains an explicit option and works on the public chat.
  const manual = await browser.request(`/chats/${publicChat}/shorten`, { method: 'POST', form: { csrf, days: '7', return_to: `/chats/${publicChat}` } });
  assert.equal(manual.location, `/chats/${publicChat}?shortened=7&deleted=1`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'public-old-8'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'public-fresh-6'").get().n, 1);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /function chatSettingsPane\(\{[^}]*isPublic = false/);
  assert.match(views, /data-shorten-public-note hidden/);
  assert.match(js, /modal\._relayPublic = Boolean\(data\.is_public\);/);
  assert.match(js, /form\.getAttribute\('data-public-chat'\) === '1'/);
  assert.match(js, /Public chats and chats with their own override are not affected\./);
});

test('retention glance covers every period, inherit/override/off, pinned and public wording', () => {
  const { retentionGlance } = require('./views');
  const chat = (extra = {}) => ({ pinned: 0, message_retention_days: null, ...extra });
  assert.deepEqual(retentionGlance({ chat: chat() }), { chatRetention: 'Indefinite', messageRetention: 'Settings default (Off)' });
  for (const [days, label] of [[7, '7 days'], [30, '30 days'], [60, '60 days'], [180, '6 months'], [365, '1 year']]) {
    assert.deepEqual(retentionGlance({ chat: chat(), chatRetentionDays: days, messageRetentionDays: null }), {
      chatRetention: label,
      messageRetention: 'Settings default (Off)',
    });
    assert.equal(retentionGlance({ chat: chat(), messageRetentionDays: days }).messageRetention, `Settings default (${label})`);
    assert.equal(retentionGlance({ chat: chat({ message_retention_days: days }), messageRetentionDays: null }).messageRetention, `${label} (this chat)`);
  }
  assert.equal(retentionGlance({ chat: chat({ message_retention_days: 0 }), messageRetentionDays: 30 }).messageRetention, 'Off (this chat)');
  assert.equal(retentionGlance({ chat: chat({ pinned: 1 }), chatRetentionDays: 30 }).chatRetention, 'Exempt (pinned)');
  assert.equal(retentionGlance({ chat: chat({ pinned: 1 }), chatRetentionDays: null, messageRetentionDays: 30 }).messageRetention, 'Settings default (30 days)');
  assert.deepEqual(retentionGlance({ chat: chat({ pinned: 1, message_retention_days: 7 }), shareToken: 'tok', chatRetentionDays: 30, messageRetentionDays: 30 }), {
    chatRetention: 'Exempt (public chat)',
    messageRetention: 'Never (public chat)',
  });
  assert.equal(retentionGlance({ chat: chat({ message_retention_days: 'bogus' }), messageRetentionDays: 999 }).messageRetention, 'Settings default (Off)', 'invalid stored values fall back safely');
});

test('chat actions menu shows this chat retention values and updates with settings, chats, pin and public state', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const newChat = async (topic) => {
    const res = await browser.request('/chats', { method: 'POST', form: { csrf, topic, mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] } });
    return Number(res.location.split('/').pop());
  };
  const first = await newChat('Glance one');
  const second = await newChat('Glance two');
  const glanceRows = (html) => [...html.matchAll(/<div class="menu-item chat-glance-row" role="note" aria-label="([^"]+)">([\s\S]*?)<\/div>/g)].map((m) => ({ aria: m[1], body: m[2] }));
  const values = (html) => Object.fromEntries(glanceRows(html).map((row) => row.aria.split(': ')));

  let page = await browser.request(`/chats/${first}`);
  let rows = glanceRows(page.text);
  assert.equal(rows.length, 2);
  assert.deepEqual(values(page.text), { 'Chat retention': 'Indefinite', 'Message retention': 'Settings default (Off)' });
  for (const row of rows) {
    assert.match(row.body, /<svg[^>]*aria-hidden="true"/, 'uses an existing icon');
    assert.doesNotMatch(row.body, /<button|<a\b|tabindex=/i, 'read-only row is not interactive and has no tab stop');
  }
  const actionMenu = /<details class="menu chat-actions">[\s\S]*?<\/details>/.exec(page.text)[0];
  assert.match(actionMenu, /<div class="menu-panel menu-panel-up chat-actions-panel">[\s\S]*?<span>Chat settings<\/span><\/a><div class="menu-divider" aria-hidden="true"><\/div><div class="chat-glance-group" role="group" aria-label="Retention">/, 'glance group sits below Copy chat and Chat settings');
  assert.ok(actionMenu.indexOf('Chat settings') < actionMenu.indexOf('aria-label="Chat retention: Indefinite"'), 'glance rows follow actions inside this menu');

  // Global changes update the menu immediately (no cache/endpoint of its own).
  const chatRet = await browser.request('/settings/retention', { method: 'POST', form: { csrf, retention_days: '30' } });
  assert.equal(chatRet.location, '/settings?changed=retention');
  const msgRet = await browser.request('/settings/message-retention', { method: 'POST', form: { csrf, message_retention_days: '7' } });
  assert.equal(msgRet.location, '/settings?changed=message_retention&deleted=0');
  page = await browser.request(`/chats/${first}`);
  assert.deepEqual(values(page.text), { 'Chat retention': '30 days', 'Message retention': 'Settings default (7 days)' });

  // Per-chat override off/period, and switching chats shows each chat's own values.
  await browser.request(`/chats/${second}/message-retention`, { method: 'POST', form: { csrf, message_retention_days: '0', return_to: `/chats/${second}/settings` } });
  page = await browser.request(`/chats/${second}`);
  assert.deepEqual(values(page.text), { 'Chat retention': '30 days', 'Message retention': 'Off (this chat)' });
  await browser.request(`/chats/${first}/message-retention`, { method: 'POST', form: { csrf, message_retention_days: '30', return_to: `/chats/${first}/settings` } });
  page = await browser.request(`/chats/${first}`);
  assert.deepEqual(values(page.text), { 'Chat retention': '30 days', 'Message retention': '30 days (this chat)' });

  // Live fragment carries the fresh menu too.
  const live = JSON.parse((await browser.request(`/chats/${first}/live`)).text);
  assert.deepEqual(values(live.mainHtml), { 'Chat retention': '30 days', 'Message retention': '30 days (this chat)' });
  await browser.request(`/settings/retention`, { method: 'POST', form: { csrf, retention_days: '7', confirm_clear: '1' } });
  await browser.request(`/settings/message-retention`, { method: 'POST', form: { csrf, message_retention_days: '60' } });
  const live2 = JSON.parse((await browser.request(`/chats/${first}/live`)).text);
  assert.deepEqual(values(live2.mainHtml), { 'Chat retention': '7 days', 'Message retention': '30 days (this chat)' }, 'live fragment updates global retention while keeping this chat override');

  // Pinned chat is honest about chat-retention exemption; message retention still applies (not overridden -> inherits 60 days if reset).
  await browser.request(`/chats/${first}/message-retention`, { method: 'POST', form: { csrf, message_retention_days: 'inherit', return_to: `/chats/${first}/settings` } });
  await browser.request(`/chats/${first}/pin`, { method: 'POST', form: { csrf, pinned: '1', return_to: `/chats/${first}` } });
  page = await browser.request(`/chats/${first}`);
  assert.deepEqual(values(page.text), { 'Chat retention': 'Exempt (pinned)', 'Message retention': 'Settings default (60 days)' });

  // Closed private chat gets the menu too; public chat shows exemptions from chat and message retention.
  const third = await newChat('Glance public');
  await browser.request(`/chats/${third}/close`, { method: 'POST', form: { csrf } });
  let closed = await browser.request(`/chats/${third}`);
  assert.match(closed.text, /<details class="menu chat-actions">/, 'closed private chat keeps the actions menu');
  assert.deepEqual(values(closed.text), { 'Chat retention': '7 days', 'Message retention': 'Settings default (60 days)' });
  await browser.request(`/chats/${third}/message-retention`, { method: 'POST', form: { csrf, message_retention_days: '30', return_to: `/chats/${third}/settings` } });
  await browser.request(`/chats/${third}/share`, { method: 'POST', form: { csrf } });
  closed = await browser.request(`/chats/${third}`);
  assert.deepEqual(values(closed.text), { 'Chat retention': 'Exempt (public chat)', 'Message retention': 'Never (public chat)' });
  assert.match(closed.text, /class="pill pill-quiet share-trigger"/, 'Share button stays alongside the closed chat menu');
  assert.match(closed.text, /<span class="move-status-actions">/);

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(views, /function retentionGlance\(/);
  assert.match(views, /function retentionGlanceGroup\(/);
  assert.match(views, /function threadPane\(\{[\s\S]*?chatRetentionDays = null, messageRetentionDays = null/);
  assert.match(app, /chatRetentionDays: req\.owner\.chat_retention_days \?\? null,/);
  assert.match(app, /messageRetentionDays: req\.owner\.message_retention_days \?\? null,/);
  assert.match(app, /publish\('retention', null, originOf\(req\), req\.owner\.id\);/);
  assert.match(css, /\.chat-glance-value \{[^}]*margin-left:\s*auto;[^}]*font-weight:\s*600;[^}]*color:\s*var\(--text\);/s);
  assert.match(css, /\.chat-glance-row:hover \{ background:\s*transparent; color:\s*var\(--text-2\); \}/);
  assert.match(js, /function invalidateChatPaneCache\(\)/);
  assert.match(js, /if \(payload\.type === 'retention'\) invalidateChatPaneCache\(\);/);
});

test('push notifications skip all devices while any device is viewing that chat', async (t) => {
  const pushes = [];
  const fakePushFetch = async (endpoint) => {
    pushes.push(endpoint);
    return { ok: true, status: 201 };
  };
  const { base, db, app } = await startAppWith(t, { fetch: fakePushFetch });
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const crypto = require('node:crypto');
  const { generateVapidKeys } = require('./push');
  const clientKeys = generateVapidKeys();
  const clientAuth = crypto.randomBytes(16).toString('base64url');
  const endpointA = 'https://fcm.googleapis.com/fcm/send/device-a';
  const endpointB = 'https://updates.push.services.mozilla.com/wpush/v2/device-b';
  for (const endpoint of [endpointA, endpointB]) {
    const enabled = await browser.request('/settings/notifications', {
      method: 'POST',
      json: { csrf, enabled: true, subscription: { endpoint, keys: { p256dh: clientKeys.publicKey, auth: clientAuth } } },
    });
    assert.equal(enabled.status, 200);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM push_subscriptions WHERE owner_id = 1').get().n, 2);

  const newChat = async (topic) => {
    const res = await browser.request('/chats', { method: 'POST', form: { csrf, topic, mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] } });
    return Number(res.location.split('/').pop());
  };
  const chatA = await newChat('Viewed chat');
  const chatB = await newChat('Other chat');
  const postAgent = async (chatId, body) => {
    const response = await fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Active chat', body }),
    });
    assert.equal(response.status, 201);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await Promise.all([...app.locals.pendingPush]);
  };
  const setPresence = async (payload) => {
    const res = await browser.request('/api/active-chat', { method: 'POST', json: { client: 'phone', ...payload } });
    assert.equal(res.status, 200);
  };
  const baseline = pushes.length;
  assert.equal(baseline, 0);

  // No active view yet: every reply pushes to both devices.
  await postAgent(chatA, 'First message');
  assert.equal(pushes.length, 2);

  // Viewing chat A on the phone suppresses all subscriptions (phone + desktop).
  await setPresence({ chatId: chatA, visible: true, focused: true });
  await postAgent(chatA, 'While viewed');
  assert.equal(pushes.length, 2, 'no push for any device while one device is visibly viewing that chat');

  // A different chat still notifies normally.
  await postAgent(chatB, 'Other chat message');
  assert.equal(pushes.length, 4, 'other chats still push');

  // Backgrounded/hidden, blurred, or chat id null stop suppressing.
  await setPresence({ chatId: chatA, visible: false, focused: true });
  await postAgent(chatA, 'While hidden');
  assert.equal(pushes.length, 6);
  await setPresence({ chatId: chatA, visible: true, focused: false });
  await postAgent(chatA, 'While blurred');
  assert.equal(pushes.length, 8);
  await setPresence({ chatId: chatA, visible: true, focused: true });
  await setPresence({ chatId: null, visible: true, focused: true });
  await postAgent(chatA, 'No active chat');
  assert.equal(pushes.length, 10);

  // Presence from another account does not suppress this owner's pushes.
  const other = await registerUser(base, 'other-viewer');
  await other.browser.request('/api/active-chat', { method: 'POST', json: { client: 'other', chatId: chatA, visible: true, focused: true } });
  await setPresence({ chatId: chatA, visible: true, focused: true });
  await postAgent(chatA, 'Suppressed');
  assert.equal(pushes.length, 10);
  const bad = await browser.request('/api/active-chat', { method: 'POST', json: { client: 'phone', chatId: 'not-a-number', visible: true, focused: true } });
  assert.equal(bad.status, 400);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(js, /var ACTIVE_CHAT_HEARTBEAT_MS = 20000;/);
  assert.match(js, /function syncActiveChatPresence\(force, opts\)/);
  assert.match(js, /fetch\('\/api\/active-chat', \{/);
  assert.match(js, /document\.addEventListener\('visibilitychange'/);
  assert.match(js, /window\.addEventListener\('pagehide', clearActiveChatPresenceForPageHide\);/);
  assert.match(sw, /var suppress = false;/);
  assert.match(sw, /client\.focused/);
});

test('jump to latest is centred as a bare glyph', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.jump-latest,\s*\.main\.has-thread-close \.jump-latest\s*\{[^}]*left:\s*50%;[^}]*transform:\s*translateX\(-50%\);[^}]*background:\s*transparent;[^}]*border:\s*0;[^}]*box-shadow:\s*none;/s);
  assert.doesNotMatch(css, /\.jump-latest\s*\{[^}]*background:\s*var\(--elev\)/s, 'no circular pill blocking text');
  assert.doesNotMatch(css, /\.main\.has-thread-close \.jump-latest\s*\{[^}]*background:\s*var\(--elev\)/s, 'no circular pill blocking text for chats with the close button');
});

test('jump to latest scrolls without focusing the composer', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const start = js.indexOf('function setupJumpLatest()'); const handler = js.slice(start, js.indexOf('window.requestAnimationFrame(syncJumpLatest)', start));
  assert.match(handler, /scrollTo/);
  assert.doesNotMatch(handler, /composer-input|\.focus\(/);
});

test('no rubber-band scroll and attachment survives live refresh', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /html, body \{ overscroll-behavior: none; \}/);
  assert.match(css, /\.thread[^{]*\{ overscroll-behavior: contain; \}/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /attachPickerGuardUntil/);
  assert.match(js, /data-attach-status\]:not\(\[hidden\]\)/);
  assert.doesNotMatch(js, /attachment: attachment|draft\.attachment\.token/, 'removed dead captureDraft attachment snapshot code');
  const patchThreadMain = /function patchThreadMain\(oldMain, newMain, finalUrl, opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(patchThreadMain, /var oldPendingNodes = oldThreadEl\s*\? Array\.prototype\.slice\.call\(oldThreadEl\.querySelectorAll\(':scope > \[data-attach-status\], :scope > \[data-attach-error\]'\)\)/s);
  assert.match(patchThreadMain, /newPendingNodes\[p\]\.replaceWith\(oldPendingNodes\[p\]\);/, 'live fragment refresh carries the pending upload DOM node into the fresh thread');
  assert.match(js, /var topic = document\.querySelector\('\.topic-input'\);\s*if \(topic && topic\.value\.trim\(\) !== ''\) return false;/, 'unsent topic drafts block live refresh instead of relying on a snapshot');
});

test('staging a second file replaces the first, status validates, no invisible orphans', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Replace staged', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const stage = async (filename, buffer) => {
    const res = await browser.request('/attachments/stage', {
      method: 'POST',
      formData: uploadForm({ csrf, chat_id: chatId }, { filename, mime: 'text/plain', buffer }),
    });
    assert.equal(res.status, 200);
    return JSON.parse(res.text);
  };
  const first = await stage('one.txt', TXT_BYTES);
  const firstRow = db.prepare('SELECT * FROM staged_attachments WHERE token = ?').get(first.token);
  const second = await stage('two.txt', TXT_BYTES);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM staged_attachments').get().n, 1);
  assert.ok(!fs.existsSync(path.join(uploadsDir, firstRow.stored_name)));
  const status = await browser.request(`/attachments/stage/${second.token}/status`);
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(status.text).filename, 'two.txt');
  const gone = await browser.request(`/attachments/stage/${first.token}/status`);
  assert.equal(gone.status, 404);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /relay-attach:/);
  assert.match(js, /\/status/);
});

test('new chat topic draft survives live refresh and blocks it while unsent', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /querySelectorAll\('\.composer-input, \.topic-input'\)/);
  assert.match(js, /var topic = document\.querySelector\('\.topic-input'\);\s*if \(topic && topic\.value\.trim\(\) !== ''\) return false;/);
});

test('new chat topic box auto-grows to a capped height', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /querySelectorAll\('\.composer-input, \.topic-input'\)\.forEach\(setupComposer\)/);
  assert.match(js, /window\.innerHeight \* 0\.4/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.topic-input \{ max-height: 40dvh; overflow-y: auto; \}/);
});

test('chat list shows title then muted number and time, header shows number', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Numbered chat', who_starts: String(muse.id) },
  });
  const chatId = created.location.split('/').pop();
  const list = await browser.request('/start');
  assert.match(list.text, new RegExp(`chat-title">Numbered chat</span>\\s*<span class="chat-meta"><span class="chat-id">#${chatId}</span>`));
  assert.doesNotMatch(list.text, /chat-preview/);
  const thread = await browser.request(`/chats/${chatId}`);
  assert.doesNotMatch(thread.text, /chat-id-head/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.sidebar \{ width: min\(92vw, 360px\); \}/);
});

test('chat meta line is regular weight with even row spacing and a solid pin', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-meta \{ margin-top: 0; font-weight: 400;/);
  assert.match(css, /\.sidebar \.chat-row \{ gap: 1px; padding-top: 10px; padding-bottom: 10px; \}/);
  assert.match(css, /\.chat-meta \.chat-pin svg \{ width: 14px; height: 14px; \}/);
});

test('mobile landing is the chat list with a New chat button, /new opens composer', async (t) => {
  const { base } = await startAppWith(t);
  const { browser } = await signedIn(base, t);
  const start = await browser.request('/start');
  assert.match(start.text, /body class="[^"]*view-list/);
  assert.doesNotMatch(start.text, /new-chat-cta/);
  assert.match(start.text, /href="\/new" data-new-chat-link aria-label="New chat"/);
  const fresh = await browser.request('/new');
  assert.match(fresh.text, /body class="[^"]*view-new/);
  assert.match(fresh.text, /data-new-chat-heading/);
  const legacy = await browser.request('/chats?new=1');
  assert.equal(legacy.location, '/new');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /body\.view-list \.sidebar \{/);
  assert.match(css, /body\.view-list \.main,/);
});

test('phones have no drawer: Chats and back go to the list page', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Back to list', who_starts: String(muse.id) },
  });
  const thread = await browser.request(created.location);
  assert.match(thread.text, /class="icon-btn only-mobile" href="\/start" aria-label="Back to chats"/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /navigateTo\('\/start'\);/);
  assert.doesNotMatch(js, /openDrawer\(openChats\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /body:not\(\.view-list\) \.sidebar,/);
});

test('dark theme sets color-scheme and drops invisible shadows', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /:root \{\n  color-scheme: light;/);
  assert.equal((css.match(/color-scheme: dark;/g) || []).length, 2);
  assert.match(css, /:root\[data-theme="dark"\] \.modal-card,/);
  assert.match(css, /:root:not\(\[data-theme="light"\]\) \.sidebar \{ box-shadow: none; \}/);
});

test('sidebar header carries the Menu icon on all widths and opens the full sidebar menu view', async (t) => {
  const { base } = await startAppWith(t);
  const { browser } = await signedIn(base, t);
  const start = await browser.request('/start');
  assert.match(start.text, /<button type="button" class="icon-btn sidebar-menu-toggle" data-action="open-sidebar-menu" aria-label="Menu" title="Menu" aria-expanded="false" aria-controls="sidebar-menu">/);
  assert.match(start.text, /<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu aria-hidden="true" inert>/);
  assert.match(start.text, /<h2 class="pane-title sidebar-menu-title">Menu<\/h2>/);
  assert.match(start.text, /data-action="close-sidebar-menu" aria-label="Close menu"/);
  assert.match(start.text, /href="\/settings"/);
  assert.doesNotMatch(start.text, /class="list-menu"|class="menu app-menu"/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.list-menu\b|\.app-menu\b/);
  assert.match(css, /\.sidebar-menu-view\s*\{[^}]*position:\s*absolute;[^}]*inset:\s*0;[^}]*clip-path:\s*inset\(0 0 0 100%\);[^}]*transition:\s*clip-path 0\.22s ease, opacity 0\.16s ease/s);
  assert.match(css, /\.sidebar-menu-view\.open\s*\{[^}]*clip-path:\s*inset\(0\);[^}]*pointer-events:\s*auto;/s);
  assert.match(css, /\.sidebar\s*\{[^}]*flex:\s*0 0 var\(--sidebar-width, 352px\);[^}]*width:\s*var\(--sidebar-width, 352px\);/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.sidebar-menu-view,\s*\.sidebar-menu-view\.open\s*\{\s*transition:\s*none;\s*\}/s);
  assert.match(css, /body\.view-list \.sidebar\s*\{\s*position:\s*relative;\s*\}/s);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var SIDEBAR_DEFAULT_WIDTH = 352;/);
  assert.match(js, /function setSidebarMenuOpen\(open, options\)/);
  assert.match(js, /function closeSidebarMenu\(restoreFocus\)/);
  assert.match(js, /function setupSidebarMenu\(\)/);
  assert.match(js, /if \(setupSidebarMenu\._bound\) return;/);
  assert.match(js, /else\s*\{\s*menu\.classList\.remove\('open'\);\s*menu\.setAttribute\('aria-hidden', 'true'\);\s*menu\.setAttribute\('inert', ''\);\s*document\.body\.classList\.remove\('sidebar-menu-open'\);/s);
  assert.match(js, /function openSearch\(options\)\s*\{\s*options = options \|\| \{\};\s*closeSidebarMenu\(false\);/s);
  assert.match(js, /if \(document\.body\.classList\.contains\('sidebar-menu-open'\)\) return false;/);
  assert.match(js, /if \(closeSidebarMenu\(true\)\) \{\s*event\.preventDefault\(\);\s*return;\s*\}/s);
  assert.match(js, /setupMenus\(\);\s*setupSidebarMenu\(\);/s);
});

test('initial navigation embeds no chat panes; focused live and sidebar fragments replace full-page refreshes', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const first = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Cached first topic', who_starts: String(muse.id) },
  });
  const firstId = Number(first.location.split('/').pop());
  const second = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Cached second topic', who_starts: String(muse.id) },
  });
  const secondId = Number(second.location.split('/').pop());

  const navStart = await browser.request('/start', { headers: { 'sec-fetch-dest': 'document' } });
  assert.equal(navStart.status, 200);
  assert.doesNotMatch(navStart.text, /pane-cache|data-relay-pane/, 'initial navigation does not bake hidden thread panes into HTML');
  assert.match(navStart.text, /Cached first topic/);
  assert.match(navStart.text, /Cached second topic/);

  const navThread = await browser.request(`/chats/${firstId}`, { headers: { 'sec-fetch-dest': 'document' } });
  assert.equal(navThread.status, 200);
  assert.doesNotMatch(navThread.text, /pane-cache|data-relay-pane/);
  assert.match(navThread.text, new RegExp(`<main class="main[^"]*" data-chat-id="${firstId}">`));

  const live = await browser.request(`/chats/${firstId}/live?return_to=/chats/${firstId}`);
  assert.equal(live.status, 200);
  assert.equal(live.headers.get('cache-control'), 'no-store');
  const liveJson = JSON.parse(live.text);
  assert.equal(liveJson.ok, true);
  assert.match(liveJson.mainHtml, new RegExp(`^<main class="main[^"]*" data-chat-id="${firstId}">`));
  assert.match(liveJson.sidebarHtml, /^<aside class="sidebar"/);
  assert.doesNotMatch(liveJson.mainHtml + liveJson.sidebarHtml, /data-app-skeleton|<script|class="app"/);

  const sidebar = await browser.request(`/api/owner/sidebar?return_to=/start`);
  assert.equal(sidebar.status, 200);
  assert.match(sidebar.text, /^<aside class="sidebar"/);
  assert.doesNotMatch(sidebar.text, /<main class="main"|data-app-skeleton/);
  assert.match(sidebar.text, /Cached second topic/);
  assert.match(sidebar.text, /Cached first topic/);
});

test('long chats render the newest 50 messages and load earlier pages without marking read', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Long history room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  for (let i = 1; i <= 60; i += 1) {
    const key = i % 2 ? muse : instinct;
    const res = await fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...(i === 1 ? { title: 'Long history room' } : {}), body: `history-message-${String(i).padStart(2, '0')}` }),
    });
    assert.equal(res.status, 201);
  }
  const total = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n;
  assert.equal(total, 61);

  const latest = await browser.request(`/chats/${chatId}`);
  assert.equal(latest.status, 200);
  assert.equal((latest.text.match(/<article class="msg/g) || []).length, 50, 'only the newest page of messages is rendered');
  assert.match(latest.text, /history-message-60/);
  assert.doesNotMatch(latest.text, /history-message-01/);
  assert.match(latest.text, new RegExp(`<span class="chat-number" title="Chat #${chatId}" aria-label="Chat #${chatId}">#${chatId}</span>`), 'chat header shows the chat number instead of the message count');
  assert.doesNotMatch(latest.text, /<span class="count">/, 'message count is no longer shown next to the chat title');
  assert.match(latest.text, /class="load-earlier"[^>]*href="\/chats\/\d+\?before=\d+"[^>]*data-load-earlier/);
  const boundary = Number(/data-load-earlier data-chat-id="\d+" data-before="(\d+)"/.exec(latest.text)[1]);

  const readBefore = db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id;
  const olderPage = await browser.request(`/chats/${chatId}?before=${boundary}`);
  assert.equal(olderPage.status, 200);
  assert.match(olderPage.text, /history-message-01/);
  assert.match(olderPage.text, /data-load-latest/);
  assert.equal(
    db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id,
    readBefore,
    'viewing an older page does not alter read state',
  );

  const pageRes = await browser.request(`/chats/${chatId}/messages?before=${boundary}`);
  assert.equal(pageRes.status, 200);
  assert.equal(pageRes.headers.get('cache-control'), 'no-store');
  const older = JSON.parse(pageRes.text);
  assert.equal(older.ok, true);
  assert.equal(older.hasOlder, false);
  assert.equal(older.oldestId, 1, 'the oldest loaded message id is reported even when no more pages remain');
  assert.match(older.html, /history-message-01/);
  assert.match(older.html, /data-starter/, 'the oldest page includes the starter card after the first message');

  const paneOlder = await browser.request(`/chats/${chatId}/pane?before=${boundary}`);
  assert.equal(paneOlder.status, 200);
  assert.match(paneOlder.text, /history-message-01/);
  assert.match(paneOlder.text, /data-load-latest/);
});

test('chat opening renders from the embedded local pane before refreshing, and sending keeps the composer node', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Local render room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const thread = await browser.request(`/chats/${chatId}`, { headers: { 'sec-fetch-dest': 'document' } });
  assert.match(thread.text, new RegExp(`<main class="main[^"]*" data-chat-id="${chatId}">`), 'thread main carries its chat id so live patches stay on the same chat');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function loadPaneCache\(\)/);
  assert.match(js, /template\[data-relay-pane\]/);
  assert.match(js, /paneCache\['chat-' \+ match\[1\]\]/);
  assert.match(js, /function openCachedChat\(url, opts\)/);
  assert.match(js, /function updateSidebarSelection\(chatId, path\)/);
  assert.match(js, /if \(openCachedChat\(url, \{ history: 'push', animateScreen: true \}\)\) \{/);
  assert.match(js, /if \(openCachedChat\(popUrl, \{ history: 'none', animateScreen: true, allowSamePath: true \}\)\) return;/);
  assert.match(js, /openChatByFetch\(url, \{ history: 'push', animateScreen: true \}\)/);
  assert.match(js, /async function openChatByFetch\(url, opts\)/);
  assert.match(js, /initMainDom\(\)/);
  assert.match(js, /scheduleLiveRefresh\(0\)/);
  assert.match(js, /function rememberPaneFromDoc\(doc, finalUrl\)/);
  assert.match(js, /rememberPaneFromDoc\(doc, finalUrl\);/);

  assert.match(js, /function patchThreadMain\(oldMain, newMain, finalUrl, opts\)/);
  assert.match(js, /function syncComposerForm\(oldForm, newForm\)/);
  assert.match(js, /var keepComposer = Boolean\(oldComposer && newComposer\);/);
  assert.match(js, /var keepPaste = Boolean\(oldPaste && newPaste && \(opts\.keepPaste \|\| !oldPaste\.hidden\)\);/);
  assert.match(js, /oldInput\.value = newInput\.value;/);
  assert.match(js, /function releaseFormAfterSend\(form\)/);
  assert.match(js, /function resetComposerAttachmentUi\(form\)/);
  assert.match(js, /var keepsKeyboard = isComposerForm \|\| isPasteForm \|\| isNewChatForm;/);
  assert.match(js, /lockFormForSubmit\(form, keepsKeyboard\)/);
  assert.match(js, /if \(keepFocus\) grow\(field\);\s*else field\.readOnly = true;/);
  assert.match(js, /swapOpts\.transferFocus = \{ selector: '\.composer-row \.composer-input', value: nextValue \};/);
  assert.match(js, /transferredField\.focus\(\{ preventScroll: true \}\);/);
  assert.match(js, /\.composer-row \.send-btn, \.paste-form button\[type="submit"\]/);
  assert.match(js, /if \(seq !== requestSeq\) return;/);
});

test('phone list-to-chat push keeps the list snapshot underneath while the chat slides in', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const list = await browser.request('/start');
  assert.match(list.text, /<body class="[^"]*view-list/);
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Push animation room', who_starts: String(muse.id) },
  });
  const thread = await browser.request(created.location);
  assert.match(thread.text, /<body class="[^"]*view-thread/);
  assert.match(thread.text, /class="icon-btn only-mobile" href="\/start" aria-label="Back to chats"/);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function screenSnapshot\(selector, zIndex\)/);
  assert.match(js, /clone\.classList\.add\('nav-snapshot'\)/);
  assert.match(js, /clone\.querySelectorAll\('\[id\]'\)\.forEach/);
  assert.match(js, /clone\.inert = true/);
  assert.match(js, /clone\.setAttribute\('aria-hidden', 'true'\)/);
  assert.match(js, /clone\.style\.display = 'flex'/);
  assert.match(js, /clone\.style\.zIndex = String\(zIndex\)/);
  assert.match(js, /var fromList = document\.body\.classList\.contains\('view-list'\);/);
  assert.match(js, /var toList = doc\.body\.classList\.contains\('view-list'\);/);
  assert.match(js, /var push = animate && fromList && !toList;/);
  assert.match(js, /if \(push\) snapshot = screenSnapshot\('\.sidebar', 20\);/);
  assert.match(js, /swapPage\(doc, finalUrl, opts \|\| \{\}\);\s*if \(snapshot\) \{\s*mountScreenSnapshot\(snapshot\);\s*animateScreenTransition\(push, snapshot\);/);
  assert.match(js, /function animateScreenTransition\(push, snapshot\)/);
  assert.match(js, /var duration = 260;/);
  assert.match(js, /main\.classList\.add\('nav-incoming'\)/);
  assert.match(js, /\[\{ transform: 'translateX\(100%\)' \}, \{ transform: 'none' \}\]/);
  assert.match(js, /cubic-bezier\(0\.22, 1, 0\.36, 1\)/);
  assert.match(js, /function finishNavAnimation\(\)/);
  assert.match(js, /activeNavSnapshot = null;/);
  assert.match(js, /snapshot\.remove\(\)/);
  assert.match(js, /document\.body\.classList\.remove\('nav-animating'\)/);
  assert.match(js, /var scrolls = \{ lists: \[\], sidebar: 0, thread: 0, pane: 0 \};/);
  assert.match(js, /cloneLists\[i\]\.scrollTop = scrolls\.lists\[i\];/);
  assert.match(js, /if \(cloneThread\) cloneThread\.scrollTop = scrolls\.thread;/);
  assert.match(js, /mountScreenSnapshot\(snapshot\);/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.nav-snapshot\s*\{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*pointer-events:\s*none/s);
  assert.match(css, /html body \.nav-snapshot\.sidebar,\s*html body \.nav-snapshot\.main\s*\{[^}]*display:\s*flex !important;[^}]*visibility:\s*visible !important;/s);
  assert.match(css, /html body \.nav-snapshot\.sidebar\s*\{[^}]*background:\s*var\(--bg\)/s, 'list snapshot keeps the phone list background');
  assert.match(css, /\.main\.nav-incoming\s*\{[^}]*position:\s*relative;[^}]*z-index:\s*30/s);
  assert.match(css, /body\.nav-animating \.app\s*\{[^}]*pointer-events:\s*none/s);
  assert.doesNotMatch(css, /\.list-menu\b/);
  assert.match(css, /html body \.nav-snapshot\.sidebar\s*\{[^}]*overflow:\s*hidden;/s, 'snapshot clips the sidebar menu view');
});

test('phone chat-to-list pop slides the chat snapshot above the live list via back, swipe and browser back', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Pop animation room', who_starts: String(muse.id) },
  });
  const thread = await browser.request(created.location);
  assert.match(thread.text, /href="\/start" aria-label="Back to chats"/);
  const threadHead = /<header class="pane-head thread-head">([\s\S]*?)<\/header>/.exec(thread.text)[1];
  assert.doesNotMatch(threadHead, /data-action="open-chats"|data-action="open-sidebar-menu"|app-menu|data-sidebar-menu/, 'phone chat header has back but no hamburger/menu');
  assert.match(threadHead, /class="icon-btn sidebar-toggle"/, 'desktop sidebar toggle stays in the thread header');
  const list = await browser.request('/start');
  assert.match(list.text, /<body class="[^"]*view-list/);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function popToPhoneList\(opts\)/);
  assert.match(js, /if \(!isPhoneViewport\(\) \|\| document\.body\.classList\.contains\('view-list'\)\) return false;/);
  assert.match(js, /var snapshot = reduced \? null : screenSnapshot\('\.main', 35\);/);
  assert.match(js, /if \(main\) \{\s*pruneUnreadAnchorOnLeave\(main\.getAttribute\('data-chat-id'\) \|\| ''\);\s*main\.remove\(\);\s*\}/s);
  assert.match(js, /document\.body\.className = 'view-list';/);
  assert.match(js, /document\.title = 'Relay';/);
  assert.match(js, /history\.pushState\(\{\}, '', '\/start'\)/);
  assert.match(js, /if \(snapshot\) \{\s*mountScreenSnapshot\(snapshot\);\s*animateScreenTransition\(false, snapshot\);\s*\}/);
  assert.match(js, /snapshot\.animate\(\s*\[\{ transform: 'none' \}, \{ transform: 'translateX\(100%\)' \}\],\s*\{ duration: duration, easing: easing \}/);
  assert.match(js, /:\s*'cubic-bezier\(0\.4, 0, 0\.2, 1\)';/);
  assert.match(js, /if \(!popToPhoneList\(\{ history: 'push' \}\)\) navigateTo\('\/start'\);/);
  assert.match(js, /if \(location\.pathname === '\/start' && popToPhoneList\(\{ history: 'none' \}\)\) return;/);
  assert.match(js, /url\.pathname === '\/start' \|\| \(url\.pathname === '\/chats' && !url\.search\)\) && popToPhoneList\(\{ history: 'push' \}\)/);
  assert.match(js, /var pop = animate && !fromList && toList;/);
  assert.match(js, /else if \(pop\) snapshot = screenSnapshot\('\.main', 35\);/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /body\.view-list \.sidebar\s*\{[^}]*z-index:\s*auto;/s, 'live list sits below the fixed chat snapshot during pop');
});

test('phone swipe right anywhere in a chat or new chat triggers the Workspace pop without dragging', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var SWIPE_THRESHOLD = 40;/);
  assert.match(js, /function setupPhoneSwipe\(\)/);
  const swipeFn = js.slice(js.indexOf('function setupPhoneSwipe()'), js.indexOf('// ---- layered navigation, live refresh', js.indexOf('function setupPhoneSwipe()')));
  assert.match(swipeFn, /function canSwipe\(target\)/);
  assert.match(swipeFn, /if \(!isPhoneViewport\(\)\) return false;/);
  assert.match(swipeFn, /if \(document\.body\.classList\.contains\('view-list'\)\) return false;/);
  assert.match(swipeFn, /document\.querySelector\('\.app > \.sidebar'\)/, 'chat and new-chat pages both have the list DOM ready for local pop');
  assert.match(swipeFn, /target\.closest\('\.participant-rail, \.menu-panel, \.modal-backdrop, \.share-sheet-backdrop'\)/);
  assert.doesNotMatch(swipeFn, /view-thread/, 'new chat and other detail screens can be swiped back too');
  assert.doesNotMatch(swipeFn, /swipe-back|style\.transform|completeSwipe|snapBack|SWIPE_SNAP_DURATION/, 'the screen does not follow the finger all the way like a live drag');
  assert.match(swipeFn, /Math\.abs\(dy\) > 12 && Math\.abs\(dy\) >= Math\.abs\(dx\)\) swipe = null;/);
  assert.match(swipeFn, /if \(dx < SWIPE_THRESHOLD \|\| dx <= Math\.abs\(dy\) \* 1\.2\) return;/);
  assert.match(swipeFn, /suppressClickUntil = Date\.now\(\) \+ 500;/);
  assert.match(swipeFn, /if \(!popToPhoneList\(\{ history: 'push' \}\)\) navigateTo\('\/start'\);/);
  assert.match(swipeFn, /if \(Date\.now\(\) >= suppressClickUntil\) return;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);/);
  assert.match(css, /body\.view-thread \.thread-head,\s*body\.view-thread \.thread-shell,\s*body\.view-thread \.composer\s*\{[^}]*touch-action:\s*pan-y pinch-zoom;/s, 'vertical scrolling stays native on chat content');
  assert.doesNotMatch(css, /body\.swipe-back|\.swipe-back/, 'no live-drag fixed sidebar layer remains to mis-composite on mobile Safari');
});

test('phone screen transitions respect prefers-reduced-motion and desktop stays unaffected', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /function prefersReducedMotion\(\) \{\s*return Boolean\(window\.matchMedia && window\.matchMedia\('\(prefers-reduced-motion: reduce\)'\)\.matches\);/);
  assert.match(js, /var animate = Boolean\(opts\.animateScreen\) && isPhoneViewport\(\) && !prefersReducedMotion\(\);/);
  const popToPhoneList = /function popToPhoneList\(opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(popToPhoneList, /var reduced = prefersReducedMotion\(\);/);
  assert.match(popToPhoneList, /var snapshot = reduced \? null : screenSnapshot\('\.main', 35\);/);
  assert.match(popToPhoneList, /if \(snapshot\) \{\s*mountScreenSnapshot\(snapshot\);\s*animateScreenTransition\(false, snapshot\);\s*\}/);
  assert.match(js, /function isPhoneViewport\(\) \{\s*return Boolean\(window\.matchMedia && window\.matchMedia\('\(max-width: 720px\)'\)\.matches\);/);
  const liveRefresh = /async function runLiveRefresh\(force\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(liveRefresh, /'\/chats\/' \+ chatId \+ '\/live' \+ location\.search/, 'chat live refresh uses the focused live fragment endpoint');
  assert.match(liveRefresh, /'\/api\/owner\/sidebar\?return_to=' \+ encodeURIComponent\(returnTo\)/, 'list live refresh only refreshes the sidebar');
  assert.doesNotMatch(liveRefresh, /loadPage\(/, 'live refresh never swaps a whole SSR page');
  assert.doesNotMatch(liveRefresh, /animateScreen/);
  const loadWithStatus = /async function loadWithStatus\(url, opts = \{\}\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(loadWithStatus, /var animateScreen = opts\.animateScreen !== false;/);
  assert.match(loadWithStatus, /await loadPage\(url, Object\.assign\(\{\}, opts, \{ animateScreen: animateScreen \}\)\);/);
  assert.doesNotMatch(js, /function captureDraft\(\)|function restoreDraft\(draft\)|function restoreFocus\(draft\)/, 'dead whole-page draft snapshot code is gone; fragment refreshes preserve live DOM nodes instead');
  const navCssIndex = css.indexOf('.nav-snapshot');
  const phoneMediaIndex = css.lastIndexOf('@media (max-width: 720px)', navCssIndex);
  assert.ok(phoneMediaIndex > 0, 'snapshot transition styles live inside the phone breakpoint');
  assert.doesNotMatch(css.slice(0, navCssIndex), /\.main\.nav-incoming\s*\{/, 'desktop has no incoming-screen rules');
});

test('navigation dismisses editable focus so the mobile keyboard cannot stick across views', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(js, /function dismissEditableFocus\(scope\)/);
  assert.match(js, /if \(!isOpen\) dismissEditableFocus\('\[data-sidebar-search\]'\);/);
  assert.match(js, /dismissEditableFocus\('\.app details\[open\]'\);/);
  const popToPhoneList = /function popToPhoneList\(opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(popToPhoneList, /dismissEditableFocus\(\);/);
  const openCached = /function openCachedChat\(url, opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(openCached, /dismissEditableFocus\(\);/);
  const swapPage = /function swapPage\(doc, finalUrl, opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(swapPage, /if \(!\(opts && opts\.keepEditableFocus\)\) dismissEditableFocus\(\);/);
  const submitAjax = /async function submitFormAjax\(form, url, submitter\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(submitAjax, /if \(keepsKeyboard\) swapOpts\.keepEditableFocus = true;/);
  assert.match(submitAjax, /var keepsKeyboard = isComposerForm \|\| isPasteForm \|\| isNewChatForm;/);
  const loadPage = /async function loadPage\(url, opts = \{\}\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(loadPage, /dismissEditableFocus\(\);/);
  const resetHeader = /function resetMobileChatHeaderUi\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(resetHeader, /classList\.remove\('chat-composer-open', 'keyboard-open'\)/);
  assert.match(resetHeader, /style\.removeProperty\('--relay-visual-height'\);/);
  assert.match(resetHeader, /style\.removeProperty\('--relay-visual-top'\);/);
  assert.match(views, /<span class="chat-unread" title="\$\{esc\(unreadText\)\} new message/);
});

test('hamburger menu stays open across live refresh and deferred sidebar catch-up runs on close', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function sidebarMenuOpen\(\) \{\s*var menu = document\.querySelector\('\[data-sidebar-menu\]'\);\s*return Boolean\(document\.body\.classList\.contains\('sidebar-menu-open'\) \|\| \(menu && menu\.classList\.contains\('open'\)\)\);\s*\}/s);
  const safe = /function liveRefreshSafe\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(safe, /if \(sidebarMenuOpen\(\)\) return false;/);
  const resume = /function runResumeRefresh\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(resume, /if \(sidebarMenuOpen\(\)\) \{\s*liveState\.pending = true;\s*return;\s*\}/s);
  const replace = /async function replaceSidebarHtml\(html(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.ok((replace.match(/if \(sidebarMenuOpen\(\)\) \{\s*liveState\.pending = true;\s*return false;\s*\}/g) || []).length >= 2, 'sidebar replacement defers before and after waiting for scroll idle');
  const fragments = /async function applyLiveChatFragments\(finalUrl, data, chatId, seq\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.ok((fragments.match(/if \(sidebarNeeds && sidebarMenuOpen\(\)\) \{\s*liveState\.pending = true;\s*return false;\s*\}/g) || []).length >= 2, 'live chat fragments defer sidebar swap while menu open');
  const setOpen = /function setSidebarMenuOpen\(open, options\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(setOpen, /if \(wasOpen\) resumePendingLiveRefresh\(\);/);
});

test('sidebar menu has no Chats item and the thread header has no hamburger', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const start = await browser.request('/start');
  const menu = /<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu[\s\S]*?<div class="chat-select-bar"/.exec(start.text)[0];
  assert.doesNotMatch(menu, /data-action="open-chats"|<span>Chats<\/span>/);
  assert.match(menu, /href="\/settings"/);
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Menu chats item', who_starts: String(muse.id) },
  });
  const thread = await browser.request(created.location);
  const threadHead = /<header class="pane-head thread-head">([\s\S]*?)<\/header>/.exec(thread.text)[1];
  assert.doesNotMatch(threadHead, /app-menu|menu-toggle|data-action="open-chats"|data-action="open-sidebar-menu"/);
  assert.match(threadHead, /data-action="toggle-sidebar"/);
  assert.match(thread.text, /class="icon-btn only-mobile" href="\/start" aria-label="Back to chats"/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.doesNotMatch(js, /data-action="open-chats"|var openChats/);
  assert.match(js, /if \(!popToPhoneList\(\{ history: 'push' \}\)\) navigateTo\('\/start'\);/);
});

test('pinned chat icon is a polished slanted pushpin aligned with the chat meta line', async (t) => {
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(render, /pin: '<g transform="rotate\(38 12 12\)"><path d="M12 17v5"\/><path d="M9 10\.76a2 2 0 0 1-1\.11 1\.79l-1\.78\.9A2 2 0 0 0 5 15\.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-\.76a2 2 0 0 0-1\.11-1\.79l-1\.78-\.9A2 2 0 0 1 15 10\.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"\/><\/g>'/);
  assert.doesNotMatch(render, /pin: '<path d="M9 4\.5h6/, 'old unpolished pin path is gone');
  assert.match(css, /\.chat-meta \{[^}]*display:\s*flex;[^}]*align-items:\s*center;/s);
  assert.match(css, /\.chat-meta \.chat-pin \{[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*align-self:\s*center;[^}]*justify-content:\s*center;[^}]*height:\s*14px;[^}]*line-height:\s*0;/s);
  assert.match(css, /\.chat-meta \.chat-pin svg \{ width: 14px; height: 14px; \}/);

  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Pinned icon room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  await browser.request(`/chats/${chatId}/pin`, { method: 'POST', form: { csrf, pinned: '1', return_to: '/start' } });
  const list = await browser.request('/start');
  const row = new RegExp(`chat-meta"><span class="chat-id">#${chatId}<\\/span><time[^>]*>[^<]+<\\/time><span class="chat-pin"[^>]*><svg[^>]*><g transform="rotate\\(38 12 12\\)"`).exec(list.text);
  assert.ok(row, 'pinned chat row renders the slanted pin inside the meta line after the time');
});

test('Chats menu icon is a clean bubble without dots and shortcut hint is desktop-web only', () => {
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const chatIcon = /chat: '([^']+)'/.exec(render)[1];
  assert.doesNotMatch(chatIcon, /<circle|currentColor/, 'the hamburger Chats bubble has no three dots');
  assert.match(chatIcon, /^<path d="M12 3\.5c4\.7 0 8\.5 3\.4/);
  assert.match(css, /@media \(hover: none\) and \(pointer: coarse\) \{\s*\.new-chat-setup \.shortcut-hint \{ display: none; \}\s*\}/, 'coarse-pointer phones/tablets never show keyboard shortcut hint');
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.new-chat-setup \.shortcut-hint \{ display: none; \}/, 'phone width also hides the shortcut hint');
});

test('hamburger menu lives in the sidebar with identical items on list, chat and app pages', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Menu parity room', who_starts: String(muse.id) },
  });
  const chatPath = created.location;
  function menuRows(html) {
    const rows = [...html.matchAll(/<span>([^<]+)<\/span>/g)].map((match) => match[1]);
    if (/class="storage-menu"/.test(html)) rows.push('Storage');
    return rows;
  }
  function sidebarMenu(html) {
    const match = /<div class="sidebar-menu-view" id="sidebar-menu" data-sidebar-menu[\s\S]*?<div class="chat-select-bar"/.exec(html);
    return match ? match[0] : '';
  }
  const start = await browser.request('/start');
  const listRows = menuRows(sidebarMenu(start.text));
  assert.ok(listRows.includes('Admin'), 'admin account sees Admin in the sidebar menu');
  assert.ok(listRows.includes('Storage'), 'sidebar menu shows Storage usage');
  assert.ok(!listRows.includes('Chats'), 'sidebar menu has no Chats item');

  const thread = await browser.request(chatPath);
  const threadHead = /<header class="pane-head thread-head">([\s\S]*?)<\/header>/.exec(thread.text)[1];
  assert.doesNotMatch(threadHead, /app-menu|menu-toggle/, 'open-chat thread header has no hamburger');
  assert.deepEqual(menuRows(sidebarMenu(thread.text)), listRows, 'sidebar menu on an open chat matches the list menu exactly');

  // Other app pages rendered into the sidebar also carry the same admin/storage menu.
  for (const path of [`${chatPath}/settings`, '/settings', '/keys', '/admin']) {
    const page = await browser.request(path);
    assert.equal(page.status, 200, path);
    const rows = menuRows(sidebarMenu(page.text));
    assert.deepEqual(rows, listRows, `${path} sidebar menu matches the list menu`);
    assert.ok(rows.includes('Admin'), `${path} sidebar menu includes Admin`);
    assert.ok(rows.includes('Storage'), `${path} sidebar menu includes Storage`);
  }
});

test('chat list shows an unread badge counting new agent replies until the chat is opened', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Unread badge room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const post = (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });

  let list = await browser.request('/start');
  assert.doesNotMatch(list.text, /class="chat-row-shell[^"]*has-unread"/, 'owner opening message is already read');
  assert.doesNotMatch(list.text, /class="chat-unread"/);

  const first = await post(muse, 'First unread agent reply.', { title: 'Unread badge room' });
  assert.equal(first.status, 201);
  list = await browser.request('/start');
  assert.match(list.text, new RegExp(`class="chat-row-shell[^"]*has-unread"[\\s\\S]*?href="/chats/${chatId}"[\\s\\S]*?<span class="chat-unread" title="1 new message" aria-label="1 new message">1<\\/span>\\s*<\\/a>\\s*<details class="chat-row-menu">`));

  const second = await post(instinct, 'Second unread agent reply.');
  assert.equal(second.status, 201);
  list = await browser.request('/start');
  assert.match(list.text, /<span class="chat-unread" title="2 new messages" aria-label="2 new messages">2<\/span>/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND author_kind = ?').get(chatId, 'agent').n, 2);
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, 0, 'chat has not been opened yet');

  const opened = await browser.request(`/chats/${chatId}`);
  assert.equal(opened.status, 200);
  assert.match(opened.text, /First unread agent reply\./);
  assert.match(opened.text, /Second unread agent reply\./);
  const maxId = db.prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(chatId).id;
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, maxId, 'opening the chat marks every message read');
  list = await browser.request('/start');
  assert.doesNotMatch(list.text, /class="chat-row-shell[^"]*has-unread"/);
  assert.doesNotMatch(list.text, /class="chat-unread"/);

  const third = await post(muse, 'Third unread agent reply.');
  assert.equal(third.status, 201);
  list = await browser.request('/start');
  assert.match(list.text, /<span class="chat-unread" title="1 new message" aria-label="1 new message">1<\/span>/);
});

test('opening a chat marks unread agent replies for highlight and Mark as unread restores the previous batch', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Unread restore room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  await browser.request(`/chats/${chatId}`);
  const ownerMessage = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, ownerMessage.id);

  let list = await browser.request('/start');
  assert.doesNotMatch(list.text, /action="\/chats\/\d+\/unread"/, 'no unread toggle for a chat with no agent messages');

  const post = (key, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });
  const first = await post(muse, 'First unread agent reply.', { title: 'Unread restore room' });
  assert.equal(first.status, 201);
  const firstAgentId = (await first.json()).message.id;
  const second = await post(instinct, 'Second unread agent reply.');
  assert.equal(second.status, 201);
  const secondAgentId = (await second.json()).message.id;
  await post(muse, 'Third agent reply in the unread batch.');
  const thirdAgentId = db.prepare('SELECT MAX(id) AS id FROM messages WHERE chat_id = ?').get(chatId).id;

  list = await browser.request('/start');
  assert.match(list.text, /action="\/chats\/\d+\/unread"[\s\S]*?name="unread" value="0"[\s\S]*?data-busy-label="Marking…"[\s\S]*?<span>Mark as read<\/span>/);
  assert.match(list.text, /<span class="chat-unread"[^>]*>3<\/span>/);

  let opened = await browser.request(`/chats/${chatId}`);
  let marked = [...opened.text.matchAll(/<article class="msg[^"]*"[^>]*data-unread-message[^>]*data-message-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(marked, [firstAgentId, secondAgentId, thirdAgentId], 'new agent replies are tagged for the unread highlight');
  assert.equal(db.prepare('SELECT owner_prev_read_message_id FROM chats WHERE id = ?').get(chatId).owner_prev_read_message_id, ownerMessage.id, 'opening saved the previous read boundary');
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, thirdAgentId);

  list = await browser.request('/start');
  assert.doesNotMatch(list.text, /class="chat-row-shell[^"]*has-unread"/);
  assert.match(list.text, /action="\/chats\/\d+\/unread"[\s\S]*?name="unread" value="1"[\s\S]*?<span>Mark as unread<\/span>/);

  const markUnread = await browser.request(`/chats/${chatId}/unread`, {
    method: 'POST',
    form: { csrf, unread: '1', return_to: '/start' },
  });
  assert.equal(markUnread.status, 302);
  assert.equal(markUnread.location, '/start');
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, ownerMessage.id, 'Mark as unread restores the previous batch');
  list = await browser.request('/start');
  assert.match(list.text, /<span class="chat-unread"[^>]*>3<\/span>/);
  opened = await browser.request(`/chats/${chatId}`);
  marked = [...opened.text.matchAll(/<article class="msg[^"]*"[^>]*data-unread-message[^>]*data-message-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(marked, [firstAgentId, secondAgentId, thirdAgentId], 'the restored batch highlights the same replies again');

  const markRead = await browser.request(`/chats/${chatId}/unread`, {
    method: 'POST',
    form: { csrf, unread: '0', return_to: '/start' },
  });
  assert.equal(markRead.location, '/start');
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, thirdAgentId);
  list = await browser.request('/start');
  assert.doesNotMatch(list.text, /class="chat-row-shell[^"]*has-unread"/);

  const activeUnread = await browser.request(`/chats/${chatId}/unread`, {
    method: 'POST',
    form: { csrf, unread: '1', return_to: `/chats/${chatId}` },
  });
  assert.equal(activeUnread.location, '/start', 'marking the open chat unread returns to the list');
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, ownerMessage.id);

  // Legacy migration safety / fallback: when there is no valid previous boundary, mark only the newest agent reply unread.
  await browser.request(`/chats/${chatId}`);
  const readRow = db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId);
  db.prepare('UPDATE chats SET owner_prev_read_message_id = owner_last_read_message_id WHERE id = ?').run(chatId);
  assert.equal(readRow.owner_last_read_message_id, thirdAgentId);
  const fallback = await browser.request(`/chats/${chatId}/unread`, {
    method: 'POST',
    form: { csrf, unread: '1', return_to: '/start' },
  });
  assert.equal(fallback.location, '/start');
  assert.equal(db.prepare('SELECT owner_last_read_message_id FROM chats WHERE id = ?').get(chatId).owner_last_read_message_id, secondAgentId, 'fallback boundary is the message just before the newest agent reply');
  list = await browser.request('/start');
  assert.match(list.text, /<span class="chat-unread"[^>]*>1<\/span>/);
  opened = await browser.request(`/chats/${chatId}`);
  marked = [...opened.text.matchAll(/<article class="msg[^"]*"[^>]*data-unread-message[^>]*data-message-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.deepEqual(marked, [thirdAgentId], 'the fallback highlights only the newest agent reply');
});

test('group sections sort alphabetically with natural numbers while pinned chats stay on top', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const createGroup = async (name, createdTab = 'private') => {
    const res = await browser.request('/groups', {
      method: 'POST',
      form: { csrf, name, created_tab: createdTab, return_to: '/start' },
    });
    assert.equal(res.status, 302, `group ${name} created`);
    const start = await browser.request('/start');
    const match = new RegExp(`<section class="chat-group" data-group-id="(\\d+)"[^>]*>[\\s\\S]*?<span class="chat-group-name">${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</span>`).exec(start.text);
    assert.ok(match, `group ${name} rendered`);
    return Number(match[1]);
  };
  const panelSlice = (html, panel, next) => {
    const start = html.indexOf(`id="panel-${panel}"`);
    assert.ok(start >= 0, `panel ${panel} present`);
    const end = next ? html.indexOf(`id="panel-${next}"`, start) : -1;
    return html.slice(start, end > start ? end : undefined);
  };
  const groupNames = (html) => [...html.matchAll(/<span class="chat-group-name">([^<]+)<\/span>/g)].map((m) => m[1]);

  // Create out of alphabetical order; numbers must sort naturally before letters.
  const zebra = await createGroup('Zebra');
  await createGroup('10 Later');
  await createGroup('2 Second');
  const first = await createGroup('1 First');
  await createGroup('alpha');
  await createGroup('Beta');
  await createGroup('Zulu public', 'public');
  await createGroup('Alpha public', 'public');

  // A chat gives us the Move to group menus too; pin it to confirm the Pinned section remains first.
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Sort groups room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  await browser.request(`/chats/${chatId}/pin`, { method: 'POST', form: { csrf, pinned: '1', return_to: '/start' } });

  let start = await browser.request('/start');
  const privatePanel = panelSlice(start.text, 'private', 'public');
  const publicPanel = panelSlice(start.text, 'public', 'docs');
  const expectedPrivate = ['1 First', '2 Second', '10 Later', 'alpha', 'Beta', 'Zebra'];
  assert.deepEqual(groupNames(privatePanel), expectedPrivate, 'private groups sort A→Z with natural numeric order');
  assert.deepEqual(groupNames(publicPanel), ['Alpha public', 'Zulu public'], 'public groups use the same alphabetical order');
  assert.ok(privatePanel.indexOf('data-pinned-section') > 0, 'pinned section is present');
  assert.doesNotMatch(privatePanel, /data-group-toolbar|chat-panel-toolbar|chat-group-create/, 'old New group toolbar row is gone');
  assert.doesNotMatch(publicPanel, /data-group-toolbar|chat-panel-toolbar|chat-group-create/, 'public panel has no New group toolbar row');
  assert.ok(privatePanel.indexOf('class="chat-list"') < privatePanel.indexOf('data-pinned-section'), 'Pinned section is the first content inside the scrolling chat list');
  assert.ok(privatePanel.indexOf('data-pinned-section') < privatePanel.indexOf('<section class="chat-group" data-group-id="'), 'pinned chats stay above all group sections');

  const moveNames = (html) => [...html.matchAll(/<button class="menu-item[^"]*" type="submit" data-busy-label="Moving…">[\s\S]*?<span>([^<]+)<\/span><\/button>/g)].map((m) => m[1]);
  const rawMoveNames = moveNames(privatePanel);
  assert.equal(rawMoveNames[0], 'No group');
  assert.deepEqual(rawMoveNames.slice(1), ['1 First', '2 Second', '10 Later', 'alpha', 'Alpha public', 'Beta', 'Zebra', 'Zulu public'], 'Move to group options follow the same alphabetical order');

  // Renaming immediately re-sorts in both the panel and the move menu.
  const rename = (id, name) => browser.request(`/groups/${id}/rename`, { method: 'POST', form: { csrf, name, return_to: '/start' } });
  assert.equal((await rename(zebra, 'Aardvark')).status, 302);
  assert.equal((await rename(first, 'Zzz Last')).status, 302);
  start = await browser.request('/start');
  assert.deepEqual(groupNames(panelSlice(start.text, 'private', 'public')), ['2 Second', '10 Later', 'Aardvark', 'alpha', 'Beta', 'Zzz Last']);
  assert.deepEqual(moveNames(panelSlice(start.text, 'private', 'public')).slice(1), ['2 Second', '10 Later', 'Aardvark', 'alpha', 'Alpha public', 'Beta', 'Zulu public', 'Zzz Last']);

  // Scan the sidebar source for the shared alphabetical comparator; it must not rely on client-side sorting.
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /new Intl\.Collator\('en', \{ sensitivity: 'base', numeric: true \}\)/);
  assert.match(views, /function sortGroupsAlphabetically\(groups = \[\]\)/);
  assert.match(views, /return groups\.slice\(\)\.sort/);
});

test('collapsed groups show aggregate unread badges on the header, and message bubbles show their number next to the time', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'Ops', created_tab: 'private', return_to: '/start' },
  });
  const groupId = db.prepare("SELECT id FROM chat_groups WHERE name = 'Ops'").get().id;
  const makeGroupChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: {
        csrf,
        topic,
        mode: 'free',
        who_starts: String(muse.id),
        participants_submitted: '1',
        participants: [String(muse.id)],
        group_id: String(groupId),
      },
    });
    assert.match(res.location, /^\/chats\/\d+$/);
    return Number(res.location.split('/').pop());
  };
  const chatOne = await makeGroupChat('Ops chat one');
  const chatTwo = await makeGroupChat('Ops chat two');
  const postAgent = (chatId, body, extra = {}) =>
    fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });
  const firstReply = await postAgent(chatOne, 'First unread update.', { title: 'Ops chat one' });
  assert.equal(firstReply.status, 201);
  const firstReplyBody = await firstReply.json();
  const secondReply = await postAgent(chatOne, 'Second unread update.');
  assert.equal(secondReply.status, 201);
  const secondReplyBody = await secondReply.json();
  const thirdReply = await postAgent(chatTwo, 'Third unread update.', { title: 'Ops chat two' });
  assert.equal(thirdReply.status, 201);
  const thirdReplyBody = await thirdReply.json();

  const list = await browser.request('/start');
  const priv = list.text.slice(list.text.indexOf('id="panel-private"'), list.text.indexOf('id="panel-public"'));
  const groupSection = new RegExp(`<section class="chat-group" data-group-id="${groupId}"[\\s\\S]*?</section>`).exec(priv)[0];
  assert.match(
    groupSection,
    /<span class="chat-group-unread" data-group-unread="3" aria-label="3 new messages in this group" title="3 new messages in this group" hidden>3<\/span>/,
    'group header carries the aggregate unread total, hidden while expanded',
  );
  assert.doesNotMatch(groupSection, /chat-group-count/, 'group header no longer shows the chat-count pill');
  assert.equal((groupSection.match(/class="chat-unread"/g) || []).length, 2, 'individual chats keep their own unread badges');

  // The app bubble shows the message number next to the time, and shared pages do too.
  const opened = await browser.request(`/chats/${chatOne}`);
  const firstMessageHtml = new RegExp(`<article[^>]*data-message-id="${firstReplyBody.message.id}"[\\s\\S]*?</article>`).exec(opened.text)[0];
  assert.match(
    firstMessageHtml,
    new RegExp(`<time[^>]*>[^<]+<\\/time>\\s*<span class="msg-dot">·<\\/span><span class="msg-number" title="Message #${firstReplyBody.message.id}">#${firstReplyBody.message.id}<\\/span>`),
    'message #id appears next to the time',
  );
  assert.match(firstMessageHtml, new RegExp(`data-message-id="${firstReplyBody.message.id}"`));
  assert.match(new RegExp(`<article[^>]*data-message-id="${secondReplyBody.message.id}"[\\s\\S]*?</article>`).exec(opened.text)[0], new RegExp(`class="msg-number" title="Message #${secondReplyBody.message.id}">#${secondReplyBody.message.id}<`));

  await browser.request(`/chats/${chatOne}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatOne}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatOne}`);
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.match(shared.text, new RegExp(`data-message-id="${firstReplyBody.message.id}"[\\s\\S]*?<span class="msg-number" title="Message #${firstReplyBody.message.id}">#${firstReplyBody.message.id}<\\/span>`), 'shared messages show the same message number');
  const landing = await client(base).request('/');
  assert.doesNotMatch(landing.text, /class="msg-number"/, 'landing sample messages have no message number');
  assert.ok(thirdReplyBody.message.id > secondReplyBody.message.id);

  // Collapsing a group shows the aggregate badge; expanding hides it again.
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var unread = group\.querySelector\('\[data-group-unread\]'\);/);
  assert.match(js, /if \(unread\) unread\.hidden = !collapsed;/);
  assert.match(css, /\.msg-number\s*\{[^}]*flex:\s*none;[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.match(css, /\.chat-group-unread\s*\{[^}]*min-width:\s*20px;[^}]*height:\s*20px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--send\);[^}]*color:\s*var\(--send-ink\);/s);
});

test('warm message highlight, send glide, smooth scroll and delete FLIP hooks are wired', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(css, /--highlight-wash:\s*rgba\(207,\s*146,\s*58,\s*0\.26\);/);
  assert.equal((css.match(/--highlight-wash:\s*rgba\(255,\s*214,\s*153,\s*0\.11\);/g) || []).length, 2, 'both dark-theme declarations use the muted warm charcoal wash');
  assert.match(css, /\.msg-body p \+ p,\s*\.msg-body ul \+ p,\s*\.msg-body ol \+ p\s*\{\s*margin-top:\s*10px;\s*\}/s, 'paragraph spacing after lists matches paragraph spacing');
  assert.match(css, /\.msg\.is-collapsible\.is-collapsed \.msg-body\s*\{[^}]*-webkit-mask-image:\s*linear-gradient\(to bottom, #000 calc\(100% - 3em\), transparent\);[^}]*mask-image:\s*linear-gradient\(to bottom, #000 calc\(100% - 3em\), transparent\);[^}]*\}/s);
  assert.doesNotMatch(css, /\.msg\.is-collapsible\.is-collapsed \.msg-body::after\s*\{/s, 'collapsed fade uses a transparent mask, not a solid surface-colour gradient');
  assert.doesNotMatch(css, /\.msg\.is-mine\.is-collapsible\.is-collapsed \.msg-body::after/s);
  assert.match(css, /\.msg\.is-doc-target::before,\s*\.msg\.is-search-target::before,\s*\.msg\.is-unread-highlight::before\s*\{\s*animation:\s*msg-highlight-fade 3\.2s ease-out var\(--highlight-delay, 0ms\) both;\s*\}/s);
  assert.match(css, /@keyframes msg-highlight-fade\s*\{\s*0% \{ opacity: 0; \}\s*8% \{ opacity: 1; \}\s*42% \{ opacity: 1; \}\s*100% \{ opacity: 0; \}\s*\}/s);
  assert.doesNotMatch(css, /\.msg\.is-doc-target\s*\{[^}]*outline/s);
  assert.match(css, /\.msg\.is-entering\s*\{\s*opacity:\s*0;\s*\}/s);
  assert.match(css, /\.flip-moving\s*\{\s*will-change:\s*transform;\s*\}/s);
  assert.match(js, /function flashMessage\(message, className, duration, startedAt\)/);
  assert.match(js, /function syncUnreadHighlights\(\)/);
  assert.match(js, /function animateEnteringMessage\(message\)/);
  assert.match(js, /function captureLayoutSnapshot\(\)/);
  assert.match(js, /function animateLayoutSnapshot\(snapshot\)/);
  assert.doesNotMatch(js, /scrollTo\(\{\s*top: newThread\.scrollHeight,\s*behavior:\s*'smooth'\s*\}\)/, 'sending never smooth-scrolls the whole thread');
  assert.doesNotMatch(js, /smoothNewMessages/);
  assert.match(js, /if \(sameThreadScroll\) \{\s*if \(oldScroll\.nearBottom\) \{\s*newThread\.scrollTop = newThread\.scrollHeight;/);
  assert.match(js, /if \(hasNewMessages\) enteredMessages\.forEach\(animateEnteringMessage\);/);
  assert.match(js, /if \(isMessageDelete\) swapOpts\.preserveScroll = true;/);
  assert.match(js, /if \(layoutBefore\) swapOpts\.layoutBefore = layoutBefore;/);
  assert.match(js, /if \(opts\.layoutBefore\) animateLayoutSnapshot\(opts\.layoutBefore\);/);
  assert.match(views, /data-busy-label="Moving…"/);
  assert.match(views, /data-unread-message/);
  assert.match(views, /action="\/chats\/\$\{chat\.id\}\/unread"/);
});

test('unread badge sits before a vertically centred three-dot control on the whole chat row', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-row-more\s*\{[^}]*top:\s*50%;[^}]*transform:\s*translateY\(-50%\);[^}]*\}/s, 'three-dot menu is centred against the whole two-line row');
  assert.match(css, /\.chat-unread\s*\{[^}]*position:\s*absolute;[^}]*top:\s*50%;[^}]*right:\s*44px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--send\);[^}]*transform:\s*translateY\(-50%\);/s);
  assert.match(css, /\.chat-row-shell\.has-unread \.chat-row\s*\{[^}]*padding-right:\s*80px;/s);
  assert.match(css, /@media \(max-width: 720px\) \{[\s\S]*?\.chat-row-shell\.has-unread \.chat-row,\s*\.chat-unread-chats \.chat-unread-row\s*\{\s*padding-right:\s*84px;[^}]*\}[\s\S]*?\.chat-unread\s*\{\s*right:\s*48px;/s);
});

test('long messages collapse with See more / See less inside chats, while shared pages stay full size', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Long message room', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const longBody = Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: this is a long message line that keeps going to test collapsing.`).join('\n\n');
  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Long message room', body: longBody }),
  });
  assert.equal(reply.status, 201);

  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<article class="msg" data-collapsible(?: data-unread-message)? data-message-id="\d+">/);
  assert.match(thread.text, /<button type="button" class="msg-toggle" data-msg-toggle aria-expanded="false" hidden>See more<\/button>/);
  assert.match(thread.text, /Paragraph 30: this is a long message/);

  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const token = new RegExp(`/shared/([A-Za-z0-9_-]+)`).exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.equal(shared.status, 200);
  assert.match(shared.text, /Paragraph 30: this is a long message/);
  assert.doesNotMatch(shared.text, /data-collapsible|data-msg-toggle|class="msg-toggle"|>See more</, 'shared chat bubbles stay full size with no collapse control');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupMessageCollapse\(\)/);
  assert.match(js, /message\.classList\.add\('is-collapsible', 'is-collapsed'\)/);
  assert.match(js, /var overflows = body\.scrollHeight > body\.clientHeight \+ 1;/);
  assert.match(js, /toggle\.textContent = 'See less';/);
  assert.match(js, /toggle\.textContent = 'See more';/);
  assert.match(js, /toggle\.setAttribute\('aria-expanded', 'true'\);/);
  assert.match(js, /toggle\.setAttribute\('aria-expanded', 'false'\);/);
  assert.match(js, /expandedMessageIds\[key\] = true;/);
  assert.match(js, /window\.addEventListener\('resize'/);
  assert.match(js, /setupMessageCollapse\(\);\s*setupStarterCollapse\(\);\s*setupSearch\(\);/);
  assert.doesNotMatch(js, /setupFocus\(\)|data-action="focus-topic"/, 'removed the unreachable focus-topic button handler');

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg\.is-collapsible\.is-collapsed \.msg-body\s*\{\s*max-height:\s*60em;\s*overflow:\s*hidden;\s*-webkit-mask-image:\s*linear-gradient\(to bottom, #000 calc\(100% - 3em\), transparent\);\s*mask-image:\s*linear-gradient\(to bottom, #000 calc\(100% - 3em\), transparent\);\s*\}/s, 'desktop limit is much higher and fades via transparent mask');
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.msg\.is-collapsible\.is-collapsed \.msg-body\s*\{\s*max-height:\s*12em;\s*\}/s, 'phone limit collapses much earlier');
  assert.ok(css.indexOf('.msg.is-collapsible.is-collapsed .msg-body {') < css.lastIndexOf('.msg.is-collapsible.is-collapsed .msg-body {'), 'phone override comes after the desktop limit');
  assert.doesNotMatch(css, /\.msg\.is-collapsible\.is-collapsed \.msg-body::after\s*\{/s, 'no solid-colour fade block paints over highlighted bubbles');
  assert.match(css, /\.msg-toggle\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*flex-start;[^}]*width:\s*100%;[^}]*min-height:\s*36px;[^}]*padding:\s*8px 0;[^}]*text-align:\s*left;/s, 'whole See more/See less footer row is the clickable toggle');
  assert.match(css, /@media \(max-width: 720px\)\s*\{\s*\.msg\.is-collapsible\.is-collapsed \.msg-body\s*\{\s*max-height:\s*12em;\s*\}\s*\.msg\.is-collapsible\s*\{\s*padding-bottom:\s*10px;\s*\}\s*\.msg-toggle\s*\{\s*min-height:\s*44px;\s*padding:\s*10px 0;\s*\}\s*\.msg \.msg-toggle\s*\{\s*min-height:\s*30px;\s*padding:\s*5px 0;\s*margin-top:\s*0;\s*\}\s*\}/s, 'phone message See more row is compact (30px row + 10px bubble padding = 2 rows) while the starter toggle stays 44px');
});

test('chat groups live in Private and Public, rename/move/delete without deleting chats, and collapse state is stored locally', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const alpha = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Alpha ungrouped', who_starts: String(muse.id) },
  });
  const beta = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Beta grouped', who_starts: String(muse.id) },
  });
  const alphaId = Number(alpha.location.split('/').pop());
  const betaId = Number(beta.location.split('/').pop());

  const created = await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: '  Research  ', created_tab: 'private', return_to: '/start' },
  });
  assert.equal(created.status, 302);
  assert.equal(created.location, '/start');
  const group = db.prepare("SELECT * FROM chat_groups WHERE name = 'Research'").get();
  assert.ok(group);
  assert.equal(group.created_tab, 'private');

  const blank = await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: '   ', created_tab: 'private', return_to: '/start' },
  });
  assert.equal(blank.location, '/start?error=group_name');
  const dup = await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'research', created_tab: 'private', return_to: '/start' },
  });
  assert.equal(dup.location, '/start?error=group_exists');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_groups').get().n, 1);

  const pubGroupRes = await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'Public ideas', created_tab: 'public', return_to: '/start' },
  });
  assert.equal(pubGroupRes.status, 302);
  const pubGroup = db.prepare("SELECT * FROM chat_groups WHERE name = 'Public ideas'").get();
  assert.equal(pubGroup.created_tab, 'public');

  let page = await browser.request('/start');
  let priv = page.text.slice(page.text.indexOf('id="panel-private"'), page.text.indexOf('id="panel-public"'));
  let pub = page.text.slice(page.text.indexOf('id="panel-public"'), page.text.indexOf('id="panel-docs"'));
  assert.match(priv, new RegExp(`<section class="chat-group" data-group-id="${group.id}"`));
  assert.match(priv, /<span class="chat-group-name">Research<\/span>/);
  assert.doesNotMatch(priv, /chat-group-count/);
  assert.doesNotMatch(pub, /chat-group-name">Research</);
  assert.match(pub, new RegExp(`data-group-id="${pubGroup.id}"`));
  assert.match(pub, /<span class="chat-group-name">Public ideas<\/span>/);
  assert.doesNotMatch(priv, new RegExp(`data-group-id="${pubGroup.id}"`));
  assert.doesNotMatch(priv, /chat-group-name">Public ideas</);
  assert.doesNotMatch(priv, /class="chat-group-create"|data-group-toolbar/);
  const sidebarHead = /<header class="pane-head sidebar-head">([\s\S]*?)<\/header>/.exec(page.text)[1];
  assert.match(sidebarHead, /<details class="menu new-group-menu" data-new-group-menu>/);
  assert.match(sidebarHead, /data-new-group-menu[\s\S]*?action="\/groups"[\s\S]*?name="created_tab" value="private" data-new-group-tab[\s\S]*?name="name"[\s\S]*?>Create<\/button>/);

  const moved = await browser.request(`/chats/${betaId}/group`, {
    method: 'POST',
    form: { csrf, group_id: String(group.id), return_to: '/start' },
  });
  assert.equal(moved.status, 302);
  assert.equal(moved.location, '/start');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(betaId).group_id, group.id);
  page = await browser.request('/start');
  priv = page.text.slice(page.text.indexOf('id="panel-private"'), page.text.indexOf('id="panel-public"'));
  const groupSection = new RegExp(`<section class="chat-group" data-group-id="${group.id}"[\\s\\S]*?</section>`).exec(priv)[0];
  assert.doesNotMatch(groupSection, /chat-group-count/);
  assert.match(groupSection, /<span class="chat-title">Beta grouped<\/span>/);
  assert.doesNotMatch(groupSection, /Alpha ungrouped/);
  assert.ok(priv.indexOf(`data-group-id="${group.id}"`) < priv.indexOf('Alpha ungrouped'), 'ungrouped chats come after groups');

  const renamed = await browser.request(`/groups/${group.id}/rename`, {
    method: 'POST',
    form: { csrf, name: 'Planning', return_to: '/start' },
  });
  assert.equal(renamed.location, '/start');
  assert.equal(db.prepare('SELECT name FROM chat_groups WHERE id = ?').get(group.id).name, 'Planning');
  const clash = await browser.request(`/groups/${group.id}/rename`, {
    method: 'POST',
    form: { csrf, name: 'public ideas', return_to: '/start' },
  });
  assert.equal(clash.location, '/start?error=group_exists');
  assert.equal(db.prepare('SELECT name FROM chat_groups WHERE id = ?').get(group.id).name, 'Planning');

  const ideasCreated = await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'Ideas', created_tab: 'private', return_to: '/start' },
  });
  assert.equal(ideasCreated.location, '/start');
  const ideas = db.prepare("SELECT * FROM chat_groups WHERE name = 'Ideas'").get();
  assert.ok(ideas);
  assert.equal(ideas.created_tab, 'private');

  const moveIdeas = await browser.request(`/chats/${alphaId}/group`, {
    method: 'POST',
    form: { csrf, group_id: String(ideas.id), return_to: '/start' },
  });
  assert.equal(moveIdeas.location, '/start');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(alphaId).group_id, ideas.id);

  const missing = await browser.request(`/chats/${alphaId}/group`, {
    method: 'POST',
    form: { csrf, group_id: '999999', return_to: '/start' },
  });
  assert.equal(missing.location, '/start?error=group_missing');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(alphaId).group_id, ideas.id);

  await browser.request(`/chats/${alphaId}/group`, {
    method: 'POST',
    form: { csrf, group_id: '', return_to: '/start' },
  });
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(alphaId).group_id, null);

  // The old picker new_group path is gone: it creates no group and no group_name error.
  const legacy = await browser.request(`/chats/${alphaId}/group`, {
    method: 'POST',
    form: { csrf, new_group: 'Legacy picker', return_to: '/start' },
  });
  assert.equal(legacy.status, 302);
  assert.equal(legacy.location, '/start');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_groups WHERE name = 'Legacy picker'").get().n, 0);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(alphaId).group_id, null);

  page = await browser.request('/start');
  priv = page.text.slice(page.text.indexOf('id="panel-private"'), page.text.indexOf('id="panel-public"'));
  assert.match(priv, /<span class="chat-group-name">Ideas<\/span>/);
  assert.doesNotMatch(priv, /chat-group-count/);
  assert.doesNotMatch(page.text, /name="new_group"|chat-move-new-form/);

  const removed = await browser.request(`/groups/${group.id}/delete`, {
    method: 'POST',
    form: { csrf, return_to: '/start' },
  });
  assert.equal(removed.location, '/start');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_groups WHERE id = ?').get(group.id).n, 0);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(betaId).group_id, null);
  page = await browser.request('/start');
  assert.match(page.text, /Beta grouped/);
  assert.doesNotMatch(page.text, /chat-group-name">Planning</);

  const other = await registerUser(base, 'other');
  const hijack = await other.browser.request(`/groups/${ideas.id}/rename`, {
    method: 'POST',
    form: { csrf: other.csrf, name: 'Hijacked', return_to: '/start' },
  });
  assert.equal(hijack.status, 302);
  assert.match(hijack.location, /error=group_missing/);
  assert.equal(db.prepare('SELECT name FROM chat_groups WHERE id = ?').get(ideas.id).name, 'Ideas');
  const hijackDelete = await other.browser.request(`/groups/${ideas.id}/delete`, {
    method: 'POST',
    form: { csrf: other.csrf, return_to: '/start' },
  });
  assert.equal(hijackDelete.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_groups WHERE id = ?').get(ideas.id).n, 1);
  const noCsrf = await browser.request('/groups', { method: 'POST', form: { name: 'No token' } });
  assert.equal(noCsrf.status, 403);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /return 'relay-collapsed-groups' \+ \(owner \? ':' \+ owner : ''\);/);
  assert.match(js, /window\.localStorage\.setItem\(groupStorageKey\(\), JSON\.stringify\(Array\.from\(collapsed\)\)\)/);
  assert.match(js, /function setupChatGroups\(\)/);
  assert.match(js, /function setGroupCollapsed\(id, collapsed, collapsedSet\)/);
  assert.match(js, /toggle\.setAttribute\('aria-expanded', collapsed \? 'false' : 'true'\);/);
  assert.match(js, /chats\.hidden = collapsed;/);
  assert.match(js, /recordsByParent\.forEach\(function \(parentRecords, parent\)/);
  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.doesNotMatch(appJs, /new_group/);
  const viewsJs = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.doesNotMatch(viewsJs, /name="new_group"|chat-move-new-form/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-group-toggle\[aria-expanded="false"\] \.chat-group-chevron\s*\{\s*transform:\s*rotate\(-90deg\);\s*\}/);
  assert.match(css, /\.chat-group-chats \.chat-row-shell \.chat-row,\s*\.chat-pinned-chats \.chat-row-shell \.chat-row\s*\{\s*padding-left:\s*18px;\s*\}/s);
  assert.match(css, /\.chat-move-menu\[open\] > summary svg:last-child\s*\{\s*transform:\s*rotate\(0deg\);\s*\}/);
  assert.doesNotMatch(css, /\.chat-move-new-form/);
});

test('group header + starts a new chat in that group and main New chat stays ungrouped', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'Research', created_tab: 'private', return_to: '/start' },
  });
  const group = db.prepare("SELECT * FROM chat_groups WHERE name = 'Research'").get();

  const start = await browser.request('/start');
  const priv = start.text.slice(start.text.indexOf('id="panel-private"'), start.text.indexOf('id="panel-public"'));
  const groupSection = new RegExp(`<section class="chat-group" data-group-id="${group.id}"[\\s\\S]*?</section>`).exec(priv)[0];
  assert.match(
    groupSection,
    new RegExp(`<a class="chat-group-add" href="/new\\?group=${group.id}" aria-label="New chat in Research" title="New chat in Research">`),
    'group header has a New chat plus link',
  );

  const mainNew = await browser.request('/new');
  const mainForm = mainNew.text.slice(mainNew.text.indexOf('<form class="new-chat-form"'), mainNew.text.indexOf('</form>', mainNew.text.indexOf('<form class="new-chat-form"')));
  assert.doesNotMatch(mainNew.text, /data-new-chat-group/, 'main New chat shows no Group label');
  assert.doesNotMatch(mainForm, /name="group_id"/, 'main New chat submits no group_id');

  const groupNew = await browser.request(`/new?group=${group.id}`);
  assert.match(groupNew.text, /<p class="new-chat-group" data-new-chat-group>[\s\S]*?<span>Group: <strong>Research<\/strong><\/span><\/p>/);
  assert.match(groupNew.text, new RegExp(`<input type="hidden" name="group_id" value="${group.id}">`));

  const unknown = await browser.request('/new?group=999999');
  assert.match(unknown.text, /That group does not exist\./);
  assert.doesNotMatch(unknown.text, /data-new-chat-group/);

  const other = await registerUser(base, 'other-group-user');
  await other.browser.request('/groups', {
    method: 'POST',
    form: { csrf: other.csrf, name: 'Private to other', created_tab: 'private', return_to: '/start' },
  });
  const otherGroup = db.prepare("SELECT * FROM chat_groups WHERE name = 'Private to other'").get();
  const foreign = await browser.request(`/new?group=${otherGroup.id}`);
  assert.match(foreign.text, /That group does not exist\./);
  assert.doesNotMatch(foreign.text, /Private to other/);
  assert.doesNotMatch(foreign.text, /data-new-chat-group/);

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Grouped from plus', group_id: String(group.id), who_starts: String(muse.id) },
  });
  assert.match(created.location, /^\/chats\/\d+$/);
  const chatId = Number(created.location.split('/').pop());
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(chatId).group_id, group.id);
  const after = await browser.request('/start');
  const afterPriv = after.text.slice(after.text.indexOf('id="panel-private"'), after.text.indexOf('id="panel-public"'));
  const afterSection = new RegExp(`<section class="chat-group" data-group-id="${group.id}"[\\s\\S]*?</section>`).exec(afterPriv)[0];
  assert.doesNotMatch(afterSection, /chat-group-count/);
  assert.match(afterSection, /Grouped from plus/);

  const ungrouped = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Ungrouped main', who_starts: String(muse.id) },
  });
  const ungroupedId = Number(ungrouped.location.split('/').pop());
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(ungroupedId).group_id, null);

  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM chats').get().n;
  const invalid = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Missing group', group_id: '999999', who_starts: String(muse.id) },
  });
  assert.equal(invalid.location, '/new?error=group_missing');
  const foreignPost = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Foreign group', group_id: String(otherGroup.id), who_starts: String(muse.id) },
  });
  assert.equal(foreignPost.location, '/new?error=group_missing');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats').get().n, countBefore, 'invalid group creates no chat');

  const refused = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'One participant in group',
      group_id: String(group.id),
      who_starts: String(muse.id),
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(muse.id)],
    },
  });
  assert.equal(refused.location, `/new?group=${group.id}&error=need_two_keys`, 'validation errors keep the group context');
  const refusedPage = await browser.request(refused.location);
  assert.match(refusedPage.text, new RegExp(`<input type="hidden" name="group_id" value="${group.id}">`));

  const viewsJs = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(viewsJs, /class="chat-group-add" href="\/new\?group=\$\{group\.id\}"/);
  assert.match(viewsJs, /data-new-chat-group/);
});

test('deep sweep: group button mobile hit area, attachment download links and partial update chrome refresh', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: 'Research', created_tab: 'private', return_to: '/start' },
  });
  const group = (await browser.request('/start')).text.match(/data-group-id="(\d+)"/);
  assert.ok(group);
  await browser.request('/groups', {
    method: 'POST',
    form: { csrf, name: group[1], created_tab: 'private', return_to: '/start' },
  });
  const numericNamed = await browser.request(`/new?group=${group[1]}`);
  assert.match(numericNamed.text, /Group: <strong>Research<\/strong>/, 'numeric group query prefers the group id used by the + link over a group named with that number');
  assert.doesNotMatch(numericNamed.text, new RegExp(`Group: <strong>${group[1]}</strong>`));
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Deep sweep chat', who_starts: String(muse.id), group_id: group[1] },
  });
  const chatId = Number(created.location.split('/').pop());
  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}` },
    body: uploadForm({ title: 'Deep sweep chat', body: 'Here is the file.' }, { filename: 'deep.txt', mime: 'text/plain', buffer: TXT_BYTES }),
  });
  assert.equal(reply.status, 201);
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<a class="msg-attachment" href="\/chats\/\d+\/attachments\/\d+" download title="Download deep\.txt">/, 'thread attachment links download directly instead of going through AJAX navigation');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function appChromeKey\(node\)/);
  assert.match(js, /function syncAppChrome\(oldApp, newApp\)/);
  assert.match(js, /syncAppChrome\(oldApp, newApp\);/);
  assert.match(js, /oldApp\.classList\.remove\('drawer-open'\);/);
  assert.match(js, /var newHasComposer = Boolean\(newMain\.querySelector\(':scope > \.composer > \.composer-row'\)\);/);
  assert.match(js, /if \(newHasComposer && oldPendingNodes\.length\) \{/);
  assert.match(js, /document\.querySelectorAll\('\.modal-backdrop input\[name="return_to"\]'\)\.forEach\(function \(input\) \{\s*input\.value = '\/start';/);
  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(appJs, /if \(typeof value === 'string' \|\| typeof value === 'number'\) return String\(value\)\.trim\(\) !== '';\s*return true;/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(
    css,
    /\.chat-group-add svg\s*\{[^}]*\}\s*@media \(hover: none\), \(max-width: 720px\)\s*\{\s*\.chat-group-add\s*\{\s*width:\s*38px;\s*height:\s*38px;\s*\}\s*\.chat-group-head \.chat-row-more\s*\{\s*right:\s*46px;\s*opacity:\s*1;\s*\}\s*\}/s,
    'mobile group + hit area rule comes after the base rule so it wins',
  );
});

test('Select and bulk delete remove multiple docs and chats, warn about shared chats and leave tombstones', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const newChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id) },
    });
    return Number(res.location.split('/').pop());
  };
  const c1 = await newChat('Bulk doc chat one');
  const c2 = await newChat('Bulk doc chat two');
  const c3 = await newChat('Bulk shared chat three');
  const c4 = await newChat('Bulk keep chat four');

  await browser.request(`/chats/${c1}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Doc one attached.', client_token: 'bulk-1' },
      { filename: 'one.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  await browser.request(`/chats/${c2}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Doc two attached.', client_token: 'bulk-2' },
      { filename: 'two.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const doc1 = db.prepare("SELECT * FROM attachments WHERE filename = 'one.txt'").get();
  const doc2 = db.prepare("SELECT * FROM attachments WHERE filename = 'two.txt'").get();
  assert.ok(doc1 && doc2);

  await browser.request(`/chats/${c3}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${c3}/share`, { method: 'POST', form: { csrf } });
  const c3Thread = await browser.request(`/chats/${c3}`);
  assert.match(c3Thread.text, /\/shared\//);

  const page = await browser.request('/start');
  assert.match(page.text, /data-chat-select-bar hidden/);
  assert.match(page.text, /data-chat-select-all>Select all<\/button>/);
  assert.match(page.text, /data-chat-select-cancel>Cancel<\/button>/);
  assert.match(page.text, /data-chat-select-actions hidden/);
  assert.match(page.text, /Includes a shared chat — deleting it will stop its public link\./);
  assert.match(page.text, /data-chat-select-form method="post" hidden/);
  assert.match(page.text, /data-select-item data-select-type="chats" data-select-id="\d+"/);
  assert.match(page.text, /data-select-item data-select-type="docs" data-select-id="\d+"/);
  assert.match(page.text, new RegExp(`data-chat-id="${c3}" data-shared="true"`));
  assert.match(page.text, new RegExp(`data-chat-id="${c1}" data-shared="false"`));

  const docsGone = await browser.request('/docs/bulk-delete', {
    method: 'POST',
    form: { csrf, doc_ids: [String(doc1.id), String(doc2.id)], return_to: '/start' },
  });
  assert.equal(docsGone.status, 302);
  assert.equal(docsGone.location, '/start');
  for (const doc of [doc1, doc2]) {
    const row = db.prepare('SELECT * FROM attachments WHERE id = ?').get(doc.id);
    assert.ok(row && row.deleted_at && row.deleted_by_name === 'Alex');
    assert.equal(fs.existsSync(path.join(uploadsDir, doc.stored_name)), false);
  }
  const docsPage = await browser.request('/start');
  const docsPanel = docsPage.text.slice(docsPage.text.indexOf('id="panel-docs"'), docsPage.text.indexOf('id="panel-search"'));
  assert.doesNotMatch(docsPanel, /one\.txt|two\.txt/);
  assert.match(docsPage.text, />Docs<\/span>/);
  for (const [chatId, filename] of [[c1, 'one.txt'], [c2, 'two.txt']]) {
    const thread = await browser.request(`/chats/${chatId}`);
    assert.match(thread.text, /class="msg-attachment is-readonly is-deleted"/);
    assert.match(thread.text, new RegExp(`<span class="msg-attachment-name">${filename.replace('.', '\\.')}</span>`));
    assert.match(thread.text, /Deleted by Alex/);
  }

  const chatsGone = await browser.request('/chats/bulk-delete', {
    method: 'POST',
    form: { csrf, chat_ids: [String(c1), String(c2), String(c3)], return_to: '/start' },
  });
  assert.equal(chatsGone.status, 302);
  assert.equal(chatsGone.location, '/start');
  for (const id of [c1, c2, c3]) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(id).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE chat_id = ?').get(id).n, 0);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(c4).n, 1);
  const after = await browser.request('/start');
  assert.match(after.text, /Bulk keep chat four/);
  assert.doesNotMatch(after.text, /Bulk doc chat one|Bulk doc chat two|Bulk shared chat three/);

  const other = await registerUser(base, 'other');
  const c5 = await newChat('Bulk protected chat');
  await browser.request(`/chats/${c5}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Protected doc attached.', client_token: 'bulk-5' },
      { filename: 'protected.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const doc5 = db.prepare("SELECT * FROM attachments WHERE filename = 'protected.txt'").get();
  assert.ok(doc5);
  const otherDeleteChats = await other.browser.request('/chats/bulk-delete', {
    method: 'POST',
    form: { csrf: other.csrf, chat_ids: [String(c5)] },
  });
  assert.equal(otherDeleteChats.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(c5).n, 1);
  const otherDeleteDocs = await other.browser.request('/docs/bulk-delete', {
    method: 'POST',
    form: { csrf: other.csrf, doc_ids: [String(doc5.id)] },
  });
  assert.equal(otherDeleteDocs.status, 302);
  assert.equal(db.prepare('SELECT deleted_at FROM attachments WHERE id = ?').get(doc5.id).deleted_at, null);
  const noCsrf = await browser.request('/chats/bulk-delete', { method: 'POST', form: { chat_ids: [String(c5)] } });
  assert.equal(noCsrf.status, 403);
  const noCsrfDocs = await browser.request('/docs/bulk-delete', { method: 'POST', form: { doc_ids: ['1'] } });
  assert.equal(noCsrfDocs.status, 403);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var chatSelection = \{ active: false, type: null, ids: new Set\(\), armed: false, timer: null \};/);
  assert.match(js, /function enterChatSelection\(type, id\)/);
  assert.match(js, /function syncChatSelectionUi\(\)/);
  assert.match(js, /document\.body\.classList\.add\('chat-selection-mode'\)/);
  assert.match(js, /selectAllButton\.textContent = allSelected \? 'Clear all' : 'Select all'/);
  assert.match(js, /deleteButton\.textContent = 'Confirm';/);
  assert.match(js, /form\.setAttribute\('action', type === 'docs' \? '\/docs\/bulk-delete' : '\/chats\/bulk-delete'\);/);
  assert.match(js, /input\.name = type === 'docs' \? 'doc_ids' : 'chat_ids';/);
  assert.match(js, /hasShared = true/);
  assert.match(js, /warning\.hidden = !hasShared;/);
  assert.match(js, /event\.stopImmediatePropagation\(\);/);
  assert.match(js, /event\.target\.closest\('\[data-select-item\], \.chat-row-menu'\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /body\.chat-selection-mode \.chat-row-shell \.selection-check,\s*body\.chat-selection-mode \.doc-row-shell \.selection-check\s*\{\s*display:\s*grid;\s*\}/s);
  assert.match(css, /body\.chat-selection-mode \.chat-row-shell\.is-picked \.selection-check,\s*body\.chat-selection-mode \.doc-row-shell\.is-picked \.selection-check\s*\{[^}]*background:\s*var\(--text\);/s);
  assert.match(css, /\.chat-select-actions\s*\{[^}]*position:\s*absolute;[^}]*left:\s*50%;[^}]*bottom:\s*calc\(12px \+ env\(safe-area-inset-bottom\)\);[^}]*transform:\s*translateX\(-50%\);[^}]*border:\s*1px solid var\(--line\);[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--elev\);[^}]*box-shadow:/s, 'bulk actions float as a Workspace-style pill bar');
  assert.match(css, /\.chat-select-delete\s*\{[^}]*width:\s*auto;[^}]*min-height:\s*34px;[^}]*padding:\s*0 14px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--red\);[^}]*color:\s*#fff;[^}]*font-size:\s*13px;[^}]*font-weight:\s*600;/s, 'bulk delete is a compact Workspace-style pill');
  assert.match(css, /\.chat-select-warning\s*\{[^}]*color:\s*var\(--red\);/s);
});

test('Shorten chat deletes older messages and attachments in one sweep from the chat menu modal', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');

  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Shorten sweep chat', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const opening = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND author_kind = 'owner' ORDER BY id ASC LIMIT 1").get(chatId);
  const daysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
  db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(daysAgo(100), opening.id);

  await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Old message with doc.', client_token: 'shorten-old' },
      { filename: 'old-doc.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: 'Recent message with doc.', client_token: 'shorten-new' },
      { filename: 'new-doc.txt', mime: 'text/plain', buffer: TXT_BYTES },
    ),
  });
  const oldDoc = db.prepare("SELECT * FROM attachments WHERE filename = 'old-doc.txt'").get();
  const newDoc = db.prepare("SELECT * FROM attachments WHERE filename = 'new-doc.txt'").get();
  assert.ok(oldDoc && newDoc);
  db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run(daysAgo(40), oldDoc.message_id);
  assert.ok(fs.existsSync(path.join(uploadsDir, oldDoc.stored_name)));
  assert.ok(fs.existsSync(path.join(uploadsDir, newDoc.stored_name)));

  const countsRes = await browser.request(`/chats/${chatId}/shorten`);
  assert.equal(countsRes.status, 200);
  const counts = JSON.parse(countsRes.text);
  assert.equal(counts.title, 'Shorten sweep chat');
  assert.equal(counts.counts['30'], 2, 'opening + old doc are older than 30 days');
  assert.equal(counts.counts['60'], 1, 'only opening is older than 60 days');
  assert.equal(counts.counts['180'], 0);
  assert.equal(counts.counts['365'], 0);
  assert.equal(counts.message_retention_days, null);
  assert.equal(counts.global_days, null);

  const start = await browser.request('/start');
  assert.match(start.text, new RegExp(`<button type="button" class="menu-item" data-shorten-chat="${chatId}" data-chat-title="Shorten sweep chat">`));
  assert.match(start.text, /<span>Shorten chat<\/span>/);
  assert.match(start.text, /data-shorten-modal/);
  assert.match(start.text, /data-shorten-days/);
  assert.match(start.text, /data-shorten-auto-select/);
  assert.match(start.text, /Use Settings default \(Off\)/);
  assert.match(start.text, /Delete messages older than/);
  assert.match(start.text, /Automatic shortening in this chat/);
  assert.match(start.text, /“Use Settings default” follows the global setting if it changes\. “Off” overrides it and keeps this chat exempt even when the global setting is turned on\./);
  assert.match(start.text, /data-shorten-save-status role="status" hidden/);
  assert.match(start.text, /data-shorten-auto-form[\s\S]*?data-busy-label="Saving…">Save<\/button>/);
  const shortenStart = start.text.indexOf('data-shorten-modal');
  const shortenModal = start.text.slice(shortenStart, start.text.indexOf('role="dialog"', start.text.indexOf('shorten-card', shortenStart)) + 2000);
  assert.match(shortenModal, /data-shorten-close aria-label="Close" title="Close"/);
  assert.doesNotMatch(shortenModal, /data-shorten-cancel|>Cancel<\/button>/, 'shorten modal uses the header close X only');
  assert.doesNotMatch(start.text, /Save automatic setting/);

  const swept = await browser.request(`/chats/${chatId}/shorten`, {
    method: 'POST',
    form: { csrf, days: '30', return_to: '/start' },
  });
  assert.equal(swept.status, 302);
  assert.equal(swept.location, '/start?shortened=30&deleted=2');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, 1, 'only the recent message remains');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = ?').get(chatId, 'Old message with doc.').n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = ?').get(chatId, 'Recent message with doc.').n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM attachments WHERE id = ?').get(oldDoc.id).n, 0);
  assert.equal(fs.existsSync(path.join(uploadsDir, oldDoc.stored_name)), false, 'old attachment file is removed');
  assert.ok(fs.existsSync(path.join(uploadsDir, newDoc.stored_name)), 'recent attachment file stays');
  const noticePage = await browser.request('/start?shortened=30&deleted=2');
  assert.match(noticePage.text, /Deleted 2 messages older than 30 days\./);
  const docsPanel = noticePage.text.slice(noticePage.text.indexOf('id="panel-docs"'), noticePage.text.indexOf('id="panel-search"'));
  assert.match(docsPanel, /new-doc\.txt/);
  assert.doesNotMatch(docsPanel, /old-doc\.txt/);
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /Recent message with doc\./);
  assert.doesNotMatch(thread.text, /Old message with doc\./);

  const none = await browser.request(`/chats/${chatId}/shorten`, {
    method: 'POST',
    form: { csrf, days: '365', return_to: '/start' },
  });
  assert.equal(none.location, '/start?shortened=365&deleted=0');
  const nonePage = await browser.request('/start?shortened=365&deleted=0');
  assert.match(nonePage.text, /No messages older than 1 year to delete\./);

  const bad = await browser.request(`/chats/${chatId}/shorten`, {
    method: 'POST',
    form: { csrf, days: '45', return_to: '/start' },
  });
  assert.equal(bad.location, '/start?error=bad_retention');
  const noCsrf = await browser.request(`/chats/${chatId}/shorten`, { method: 'POST', form: { days: '30' } });
  assert.equal(noCsrf.status, 403);

  // A chat whose messages are all old shows the empty thread note after shortening.
  const emptyCreated = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'All old chat', who_starts: String(muse.id) },
  });
  const emptyId = Number(emptyCreated.location.split('/').pop());
  db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(daysAgo(40), emptyId);
  const emptied = await browser.request(`/chats/${emptyId}/shorten`, {
    method: 'POST',
    form: { csrf, days: '30', return_to: `/chats/${emptyId}` },
  });
  assert.equal(emptied.location, `/chats/${emptyId}?shortened=30&deleted=1`);
  const emptyThread = await browser.request(`/chats/${emptyId}?shortened=30&deleted=1`);
  assert.match(emptyThread.text, /Deleted 1 message older than 30 days\./);
  assert.match(emptyThread.text, /No messages remain in this chat\./);

  // Another account cannot inspect or shorten this owner's chat.
  const other = await registerUser(base, 'other');
  const otherCounts = await other.browser.request(`/chats/${chatId}/shorten`);
  assert.equal(otherCounts.status, 404);
  const otherSweep = await other.browser.request(`/chats/${chatId}/shorten`, {
    method: 'POST',
    form: { csrf: other.csrf, days: '30', return_to: '/start' },
  });
  assert.equal(otherSweep.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, 1);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupShortenChat\(\)/);
  assert.match(js, /function openShortenModal\(modal, trigger\)/);
  assert.match(js, /function updateShortenCount\(modal\)/);
  assert.match(js, /function updateShortenAutoHint\(modal\)/);
  assert.match(js, /fetch\('\/chats\/' \+ encodeURIComponent\(chatId\) \+ '\/shorten'/);
  assert.match(js, /form\.setAttribute\('action', '\/chats\/' \+ chatId \+ '\/shorten'\);/);
  assert.match(js, /autoForm\.setAttribute\('action', '\/chats\/' \+ chatId \+ '\/message-retention'\);/);
  assert.match(js, /modal\._relayAutoTouched = false;/);
  assert.match(js, /if \(autoSelect && !modal\._relayAutoTouched\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.shorten-card\s*\{[^}]*max-height:\s*min\(90vh,\s*780px\);[^}]*overflow-y:\s*auto;/s);
  assert.match(css, /\.shorten-form \+ \.shorten-form\s*\{[^}]*border-top:\s*1px solid var\(--line-soft\);/s);
  assert.match(css, /\.thread-empty-note\s*\{/);
});

test('automatic message retention supports global default, per-chat override, confirmation and immediate pruning', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const ownerId = db.prepare('SELECT id FROM owner').get().id;
  const newChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id) },
    });
    return Number(res.location.split('/').pop());
  };
  const chatA = await newChat('Override thirty chat');
  const chatB = await newChat('Inherit global chat');
  const chatC = await newChat('Override off chat');
  const addMsg = (chatId, body, daysOld) => {
    const iso = new Date(Date.now() - daysOld * 86400000).toISOString();
    db.prepare(
      "INSERT INTO messages (owner_id, chat_id, author_kind, author_name, body, via, created_at) VALUES (?, ?, 'owner', 'Alex', ?, 'web', ?)",
    ).run(ownerId, chatId, body, iso);
  };
  for (const chatId of [chatA, chatB, chatC]) {
    addMsg(chatId, `old-100-${chatId}`, 100);
    addMsg(chatId, `old-40-${chatId}`, 40);
    addMsg(chatId, `fresh-5-${chatId}`, 5);
  }
  const countBodies = (chatId, prefix) =>
    db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body LIKE ?').get(chatId, `${prefix}%`).n;

  // Per-chat override off keeps every message and records the override server-side.
  const offC = await browser.request(`/chats/${chatC}/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: '0', return_to: `/chats/${chatC}/settings` },
  });
  assert.equal(offC.location, `/chats/${chatC}/settings?notice=message_retention_saved&deleted=0`);
  assert.equal(db.prepare('SELECT message_retention_days FROM chats WHERE id = ?').get(chatC).message_retention_days, 0);
  assert.equal(countBodies(chatC, 'old-'), 2);

  // Per-chat override 30 immediately prunes only that chat.
  const setA = await browser.request(`/chats/${chatA}/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: '30', return_to: `/chats/${chatA}/settings` },
  });
  assert.equal(setA.location, `/chats/${chatA}/settings?notice=message_retention_saved&deleted=2`);
  assert.equal(db.prepare('SELECT message_retention_days FROM chats WHERE id = ?').get(chatA).message_retention_days, 30);
  assert.equal(countBodies(chatA, 'old-'), 0);
  assert.equal(countBodies(chatA, 'fresh-'), 1);
  assert.equal(countBodies(chatB, 'old-'), 2, 'other chats unaffected by per-chat override');

  const settingsA = await browser.request(`/chats/${chatA}/settings?notice=message_retention_saved&deleted=2`);
  assert.match(settingsA.text, /Automatic message shortening saved\. Deleted 2 old messages now\./);
  assert.match(settingsA.text, /Overridden for this chat: 30 days\. The Settings default \(Off\) does not apply here\./);
  assert.match(settingsA.text, new RegExp(`<option value="30" selected>30 days</option>`));
  const settingsB = await browser.request(`/chats/${chatB}/settings`);
  assert.match(settingsB.text, /Using Settings default: Off\./);
  assert.match(settingsB.text, /<option value="inherit" selected>Use Settings default \(Off\)<\/option>/);
  const settingsC = await browser.request(`/chats/${chatC}/settings`);
  assert.match(settingsC.text, /Overridden for this chat: Off\. The Settings default \(Off\) does not apply here\./);
  assert.match(settingsC.text, /<option value="0" selected>Off — keep all messages in this chat<\/option>/);
  assert.match(settingsA.text, /Change global setting/);
  assert.match(settingsA.text, /“Use Settings default” follows the global setting if it changes\. “Off” overrides it and keeps this chat exempt even when the global setting is turned on\./);
  assert.match(settingsA.text, /data-busy-label="Saving…">Save<\/button>/);
  assert.doesNotMatch(settingsA.text, /Save automatic setting/);

  // Settings global card counts only chats that inherit the global setting.
  const settings = await browser.request('/settings');
  assert.match(settings.text, /<h2 class="card-title">Message retention<\/h2>/);
  assert.match(settings.text, /Applies to private and quick chats, including pinned quick chats\. Public chats are never shortened automatically and keep their messages, attachments, reactions and public read-only link\. A chat can override this in <strong>Chat settings<\/strong> or <strong>Shorten chat<\/strong>/);
  assert.match(settings.text, /value="30" data-old-count="2"/);
  assert.match(settings.text, /value="60" data-old-count="1"/);

  // Global 30 asks for confirmation when it would delete inherited old messages.
  const ask = await browser.request('/settings/message-retention', {
    method: 'POST',
    form: { csrf, message_retention_days: '30' },
  });
  assert.equal(ask.location, '/settings?message_retention=30');
  assert.equal(db.prepare('SELECT message_retention_days FROM owner WHERE id = ?').get(ownerId).message_retention_days, null);
  assert.equal(countBodies(chatB, 'old-'), 2);
  const pending = await browser.request('/settings?message_retention=30');
  assert.match(pending.text, /data-message-retention-modal/);
  assert.match(pending.text, /2 messages older than 30 days will be deleted from chats using the global setting\. Public chats and chats with their own override are not affected\./);

  const applied = await browser.request('/settings/message-retention', {
    method: 'POST',
    form: { csrf, message_retention_days: '30', confirm_clear: '1' },
  });
  assert.equal(applied.location, '/settings?changed=message_retention&deleted=2');
  assert.equal(db.prepare('SELECT message_retention_days FROM owner WHERE id = ?').get(ownerId).message_retention_days, 30);
  assert.equal(countBodies(chatB, 'old-'), 0, 'inherited chat pruned by global default');
  assert.equal(countBodies(chatB, 'fresh-'), 1);
  assert.equal(countBodies(chatA, 'fresh-'), 1);
  assert.equal(countBodies(chatC, 'old-'), 2, 'per-chat Off overrides the global default');
  const saved = await browser.request('/settings?changed=message_retention&deleted=2');
  assert.match(saved.text, /Message retention saved\. Deleted 2 old messages now\./);
  assert.match(saved.text, /value="30" data-old-count="0" selected/);

  // Global setting now shows as the default in the shorten modal and per-chat settings.
  const pageAfter = await browser.request('/start');
  assert.match(pageAfter.text, /data-global-label="30 days"/);
  assert.match(pageAfter.text, /Use Settings default \(30 days\)/);

  // Returning a chat to "Use Settings default" applies the global 30 days immediately.
  const inheritC = await browser.request(`/chats/${chatC}/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: 'inherit', return_to: `/chats/${chatC}/settings` },
  });
  assert.equal(inheritC.location, `/chats/${chatC}/settings?notice=message_retention_saved&deleted=2`);
  assert.equal(db.prepare('SELECT message_retention_days FROM chats WHERE id = ?').get(chatC).message_retention_days, null);
  assert.equal(countBodies(chatC, 'old-'), 0);

  // A longer per-chat override keeps 45-day messages even while the global default is 30.
  addMsg(chatA, 'override-45', 45);
  const setA60 = await browser.request(`/chats/${chatA}/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: '60', return_to: `/chats/${chatA}/settings` },
  });
  assert.equal(setA60.location, `/chats/${chatA}/settings?notice=message_retention_saved&deleted=0`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = 'override-45'").get(chatA).n, 1);
  const backA30 = await browser.request(`/chats/${chatA}/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: '30', return_to: `/chats/${chatA}/settings` },
  });
  assert.equal(backA30.location, `/chats/${chatA}/settings?notice=message_retention_saved&deleted=1`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND body = 'override-45'").get(chatA).n, 0);

  // JSON save path used by the shorten modal returns state and updated counts without a redirect.
  const jsonSave = await browser.request(`/chats/${chatA}/message-retention`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    form: { csrf, message_retention_days: 'inherit' },
  });
  assert.equal(jsonSave.status, 200);
  const jsonBody = JSON.parse(jsonSave.text);
  assert.equal(jsonBody.ok, true);
  assert.equal(jsonBody.message_retention_days, null);
  assert.equal(jsonBody.global_days, 30);
  assert.equal(typeof jsonBody.deleted, 'number');
  assert.equal(typeof jsonBody.counts['30'], 'number');
  assert.equal(db.prepare('SELECT message_retention_days FROM chats WHERE id = ?').get(chatA).message_retention_days, null);
  const jsonBad = await browser.request(`/chats/${chatA}/message-retention`, {
    method: 'POST',
    headers: { accept: 'application/json' },
    form: { csrf, message_retention_days: '45' },
  });
  assert.equal(jsonBad.status, 400);
  assert.equal(JSON.parse(jsonBad.text).error, 'bad_retention');

  // Invalid range and CSRF are refused; turning global retention off is allowed.
  const bad = await browser.request(`/settings/message-retention`, {
    method: 'POST',
    form: { csrf, message_retention_days: '45' },
  });
  assert.equal(bad.location, '/settings?error=bad_retention');
  const noCsrf = await browser.request(`/settings/message-retention`, {
    method: 'POST',
    form: { message_retention_days: '30' },
  });
  assert.equal(noCsrf.status, 403);
  const off = await browser.request('/settings/message-retention', {
    method: 'POST',
    form: { csrf, message_retention_days: '' },
  });
  assert.equal(off.location, '/settings?changed=message_retention&deleted=0');
  assert.equal(db.prepare('SELECT message_retention_days FROM owner WHERE id = ?').get(ownerId).message_retention_days, null);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupMessageRetention\(\)/);
  assert.match(js, /data-message-retention-desc/);
  assert.match(js, /data-message-retention-confirm-days/);
});

test('automatic message retention sweeps old messages on startup and respects overrides', async (t) => {
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-db-'));
  const dbFile = path.join(dbDir, 'relay.db');
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
  const { base, db, uploadsDir } = await startAppWith(t, { dbPath: dbFile });
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const ownerId = db.prepare('SELECT id FROM owner').get().id;
  const newChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id) },
    });
    return Number(res.location.split('/').pop());
  };
  const inheritChat = await newChat('Startup inherit');
  const offChat = await newChat('Startup off');
  const longerChat = await newChat('Startup longer');
  db.prepare('UPDATE owner SET message_retention_days = 30 WHERE id = ?').run(ownerId);
  db.prepare('UPDATE chats SET message_retention_days = 0 WHERE id = ?').run(offChat);
  db.prepare('UPDATE chats SET message_retention_days = 60 WHERE id = ?').run(longerChat);
  const addMsg = (chatId, body, daysOld) => {
    const iso = new Date(Date.now() - daysOld * 86400000).toISOString();
    db.prepare(
      "INSERT INTO messages (owner_id, chat_id, author_kind, author_name, body, via, created_at) VALUES (?, ?, 'owner', 'Alex', ?, 'web', ?)",
    ).run(ownerId, chatId, body, iso);
  };
  addMsg(inheritChat, 'startup-inherit-old', 100);
  addMsg(inheritChat, 'startup-inherit-fresh', 5);
  addMsg(offChat, 'startup-off-old', 100);
  addMsg(longerChat, 'startup-longer-70', 70);
  addMsg(longerChat, 'startup-longer-45', 45);

  const reopened = createApp({ dbPath: dbFile, uploadsDir });
  reopened.db.close();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'startup-inherit-old'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'startup-inherit-fresh'").get().n, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'startup-off-old'").get().n, 1, 'per-chat Off survives automatic sweep');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'startup-longer-70'").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE body = 'startup-longer-45'").get().n, 1, 'longer override keeps 45-day message');
});

test('pinned chats render in a top Pinned section once, with group label in the meta row, and return to groups when unpinned', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const make = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, who_starts: String(muse.id) },
    });
    return Number(res.location.split('/').pop());
  };
  const pin = (id, value) => browser.request(`/chats/${id}/pin`, {
    method: 'POST',
    form: { csrf, pinned: value, return_to: '/start' },
  });
  const move = (id, groupId) => browser.request(`/chats/${id}/group`, {
    method: 'POST',
    form: { csrf, group_id: groupId == null ? '' : String(groupId), return_to: '/start' },
  });
  const setUpdated = (id, iso) => db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(iso, id);
  const rowCount = (html, id) => (html.match(new RegExp(`data-chat-id="${id}"`, 'g')) || []).length;

  const pGrouped = await make('Pinned grouped plan');
  const pUngrouped = await make('Pinned ungrouped plan');
  const pSolo = await make('Pinned solo plan');
  const u1 = await make('Ungrouped chat one');
  const g1 = await make('Group chat one');
  const g2 = await make('Group chat two');
  const pubPinned = await make('Public pinned plan');
  const pubUngrouped = await make('Public ungrouped plan');
  await browser.request(`/chats/${pubPinned}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${pubPinned}/share`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${pubUngrouped}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${pubUngrouped}/share`, { method: 'POST', form: { csrf } });

  for (const [name, tab] of [['Research', 'private'], ['Solo', 'private'], ['Cross', 'public']]) {
    const res = await browser.request('/groups', {
      method: 'POST',
      form: { csrf, name, created_tab: tab, return_to: '/start' },
    });
    assert.equal(res.location, '/start');
  }
  const research = db.prepare("SELECT * FROM chat_groups WHERE name = 'Research'").get();
  const solo = db.prepare("SELECT * FROM chat_groups WHERE name = 'Solo'").get();
  const cross = db.prepare("SELECT * FROM chat_groups WHERE name = 'Cross'").get();
  assert.ok(research && solo && cross);

  await move(pGrouped, research.id);
  await move(g1, research.id);
  await move(g2, research.id);
  await move(pSolo, solo.id);
  await move(pubPinned, cross.id);
  await pin(pGrouped, '1');
  await pin(pUngrouped, '1');
  await pin(pSolo, '1');
  await pin(pubPinned, '1');

  setUpdated(pUngrouped, '2026-12-19T12:00:00.000Z');
  setUpdated(pGrouped, '2026-12-19T11:00:00.000Z');
  setUpdated(pSolo, '2026-12-19T10:00:00.000Z');
  setUpdated(u1, '2026-12-18T12:00:00.000Z');
  setUpdated(g1, '2026-12-17T12:00:00.000Z');
  setUpdated(g2, '2026-12-16T12:00:00.000Z');
  setUpdated(pubPinned, '2026-12-19T09:00:00.000Z');
  setUpdated(pubUngrouped, '2026-12-18T09:00:00.000Z');

  const page = await browser.request('/start');
  const priv = page.text.slice(page.text.indexOf('id="panel-private"'), page.text.indexOf('id="panel-public"'));
  const pub = page.text.slice(page.text.indexOf('id="panel-public"'), page.text.indexOf('id="panel-docs"'));
  const pinnedSection = /<section class="chat-group chat-system-section chat-pinned-section"[^>]*data-pinned-section>[\s\S]*?<\/section>/.exec(priv)[0];
  assert.ok(pinnedSection, 'private panel has a Pinned section');
  const pinnedTitles = [...pinnedSection.matchAll(/class="chat-title">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(pinnedTitles, ['Pinned ungrouped plan', 'Pinned grouped plan', 'Pinned solo plan'], 'pinned chats keep pinned order and ignore group order');
  assert.ok(priv.indexOf('class="chat-list"') < priv.indexOf('data-pinned-section'), 'Pinned section is first content inside the scrolling chat list');
  assert.ok(priv.indexOf('data-pinned-section') < priv.indexOf(`data-group-id="${research.id}"`), 'Pinned section sits above real groups in the private panel');
  assert.ok(priv.indexOf('data-pinned-section') < priv.indexOf('Ungrouped chat one'), 'Pinned section sits above ungrouped chats');
  assert.ok(priv.indexOf(`data-group-id="${research.id}"`) < priv.indexOf('Ungrouped chat one'), 'ungrouped chats stay below groups');
  assert.match(pinnedSection, /data-group-id="system-pinned-private"/, 'Pinned section is collapsible like a group');

  for (const id of [pGrouped, pUngrouped, pSolo, u1, g1, g2]) {
    assert.equal(rowCount(priv, id), 1, `chat ${id} appears exactly once in the private panel`);
  }
  const pGroupedStart = pinnedSection.indexOf(`data-chat-id="${pGrouped}"`);
  const pGroupedEnd = pinnedSection.indexOf('data-chat-id="', pGroupedStart + 1);
  const pGroupedRow = pinnedSection.slice(pGroupedStart, pGroupedEnd === -1 ? undefined : pGroupedEnd);
  assert.match(pGroupedRow, /<span class="chat-title">Pinned grouped plan<\/span>/);
  assert.match(pGroupedRow, /<span class="chat-meta"><span class="chat-id">#\d+<\/span><time[^>]*>[^<]+<\/time><span class="chat-pin"[^>]*>[\s\S]*?<\/span><span class="chat-group-label" title="Research">Research<\/span><\/span>/, 'group label sits in the second meta row after the pin icon');
  assert.doesNotMatch(pGroupedRow, /<span class="chat-title">[^<]*Research/, 'group label is not next to the title');

  const pUngroupedStart = pinnedSection.indexOf(`data-chat-id="${pUngrouped}"`);
  const pUngroupedEnd = pinnedSection.indexOf('data-chat-id="', pUngroupedStart + 1);
  const pUngroupedRow = pinnedSection.slice(pUngroupedStart, pUngroupedEnd);
  assert.doesNotMatch(pUngroupedRow, /chat-group-label/, 'ungrouped pinned chat has no group label');
  assert.match(pinnedSection, /<span class="chat-group-label" title="Solo">Solo<\/span>/, 'pinned chat in a pinned-only group shows its group label');

  const researchSection = new RegExp(`<section class="chat-group" data-group-id="${research.id}"[\\s\\S]*?</section>`).exec(priv)[0];
  assert.doesNotMatch(researchSection, /chat-group-count/, 'group headers no longer show a chat count pill');
  assert.match(researchSection, /Group chat one/);
  assert.match(researchSection, /Group chat two/);
  assert.match(researchSection, new RegExp(`<div class="chat-pinned-ghost" data-pinned-ghost="${pGrouped}" aria-hidden="true">`), 'pinned chat appears as a faded ghost row in its group');
  assert.match(researchSection, /<span class="chat-title">Pinned grouped plan<\/span>[\s\S]*?<span class="chat-pinned-note">Pinned above<\/span>/);
  assert.doesNotMatch(researchSection, new RegExp(`data-chat-id="${pGrouped}"`), 'ghost row is not an interactive duplicate');
  assert.equal(rowCount(researchSection, pGrouped), 0);
  const soloSection = new RegExp(`<section class="chat-group" data-group-id="${solo.id}"[\\s\\S]*?</section>`).exec(priv)[0];
  assert.match(soloSection, /<span class="chat-group-name">Solo<\/span>/);
  assert.match(soloSection, new RegExp(`<div class="chat-pinned-ghost" data-pinned-ghost="${pSolo}" aria-hidden="true">`), 'pinned-only group shows a faded ghost row below its header');
  assert.match(soloSection, /Pinned solo plan[\s\S]*?Pinned above/);
  assert.doesNotMatch(soloSection, /data-chat-id=/, 'pinned chat is not repeated as an interactive row inside the group');

  const pubPinnedSection = /<section class="chat-group chat-system-section chat-pinned-section"[^>]*data-pinned-section>[\s\S]*?<\/section>/.exec(pub)[0];
  assert.ok(pubPinnedSection, 'public panel has its own Pinned section');
  const pubPinnedTitles = [...pubPinnedSection.matchAll(/class="chat-title">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(pubPinnedTitles, ['Public pinned plan'], 'public Pinned section only shows public pinned chats');
  assert.doesNotMatch(pub, /Pinned ungrouped plan|Pinned grouped plan|Pinned solo plan/);
  assert.match(pubPinnedSection, /<span class="chat-group-label" title="Cross">Cross<\/span>/);
  assert.equal(rowCount(pub, pubPinned), 1, 'public pinned chat appears once');
  assert.equal(rowCount(priv, pubPinned), 0, 'public pinned chat is not in the private panel');
  const crossSection = new RegExp(`<section class="chat-group" data-group-id="${cross.id}"[\\s\\S]*?</section>`).exec(pub)[0];
  assert.doesNotMatch(crossSection, /chat-group-count/);
  assert.match(crossSection, new RegExp(`<div class="chat-pinned-ghost" data-pinned-ghost="${pubPinned}" aria-hidden="true">`), 'public pinned-only group shows a faded ghost row below its header');
  assert.match(crossSection, /Public pinned plan[\s\S]*?Pinned above/);
  assert.doesNotMatch(crossSection, /data-chat-id=/, 'public pinned-only group has no interactive duplicate row');
  assert.ok(pub.indexOf('data-pinned-section') < pub.indexOf('Public ungrouped plan'));
  assert.ok(pub.indexOf(`data-group-id="${cross.id}"`) < pub.indexOf('Public ungrouped plan'));

  // Unpinning the grouped pinned chat returns it to its group rows and removes the label.
  await pin(pGrouped, '0');
  let after = await browser.request('/start');
  let afterPriv = after.text.slice(after.text.indexOf('id="panel-private"'), after.text.indexOf('id="panel-public"'));
  let afterPinned = /<section class="chat-group chat-system-section chat-pinned-section"[^>]*data-pinned-section>[\s\S]*?<\/section>/.exec(afterPriv)[0];
  assert.deepEqual([...afterPinned.matchAll(/class="chat-title">([^<]+)</g)].map((m) => m[1]), ['Pinned ungrouped plan', 'Pinned solo plan']);
  const afterResearch = new RegExp(`<section class="chat-group" data-group-id="${research.id}"[\\s\\S]*?</section>`).exec(afterPriv)[0];
  assert.doesNotMatch(afterResearch, /chat-group-count/);
  assert.match(afterResearch, /Pinned grouped plan/);
  assert.doesNotMatch(afterResearch, new RegExp(`data-pinned-ghost="${pGrouped}"`), 'ghost row disappears after unpinning');
  assert.equal(rowCount(afterPriv, pGrouped), 1);
  const unpinnedGroupedRow = afterResearch.slice(afterResearch.indexOf(`data-chat-id="${pGrouped}"`));
  assert.doesNotMatch(unpinnedGroupedRow.slice(0, 700), /chat-group-label/, 'group rows below do not repeat the meta label');

  // Unpinning every private pinned chat removes the private Pinned section; public keeps its own.
  await pin(pUngrouped, '0');
  await pin(pSolo, '0');
  after = await browser.request('/start');
  afterPriv = after.text.slice(after.text.indexOf('id="panel-private"'), after.text.indexOf('id="panel-public"'));
  const afterPub = after.text.slice(after.text.indexOf('id="panel-public"'), after.text.indexOf('id="panel-docs"'));
  assert.doesNotMatch(afterPriv, /data-pinned-section/, 'private Pinned section disappears when none are pinned');
  assert.doesNotMatch(afterPriv, /class="chat-group-label"/);
  assert.match(afterPub, /data-pinned-section/, 'public Pinned section stays when private pinned list is empty');
  assert.match(afterPriv, /Pinned ungrouped plan/);
  assert.match(afterPriv, /Pinned solo plan/);
  const afterSolo = new RegExp(`<section class="chat-group" data-group-id="${solo.id}"[\\s\\S]*?</section>`).exec(afterPriv)[0];
  assert.match(afterSolo, /Pinned solo plan/);
  assert.doesNotMatch(afterSolo, /chat-group-count/);

  // A group split across Private and Public keeps its own header, count and pinned label per panel.
  const splitPrivate = await make('Split private chat');
  await move(splitPrivate, cross.id);
  const splitPage = await browser.request('/start');
  const splitPriv = splitPage.text.slice(splitPage.text.indexOf('id="panel-private"'), splitPage.text.indexOf('id="panel-public"'));
  const splitPub = splitPage.text.slice(splitPage.text.indexOf('id="panel-public"'), splitPage.text.indexOf('id="panel-docs"'));
  const splitPrivCross = new RegExp(`<section class="chat-group" data-group-id="${cross.id}"[\\s\\S]*?</section>`).exec(splitPriv)[0];
  assert.doesNotMatch(splitPrivCross, /chat-group-count/);
  assert.match(splitPrivCross, /Split private chat/);
  assert.equal(rowCount(splitPriv, splitPrivate), 1);
  const splitPubCross = new RegExp(`<section class="chat-group" data-group-id="${cross.id}"[\\s\\S]*?</section>`).exec(splitPub)[0];
  assert.doesNotMatch(splitPubCross, /chat-group-count/);
  assert.match(splitPubCross, new RegExp(`<div class="chat-pinned-ghost" data-pinned-ghost="${pubPinned}" aria-hidden="true">`));
  assert.doesNotMatch(splitPubCross, /data-chat-id=/, 'public pinned chat has no interactive duplicate in public group rows');
  assert.match(splitPub, /<span class="chat-group-label" title="Cross">Cross<\/span>/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(css, /\.chat-system-section\s*\{/);
  assert.match(css, /\.chat-pinned-title\s*\{[^}]*height:\s*30px;[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*12\.5px;[^}]*font-weight:\s*600;[^}]*letter-spacing:\s*0;[^}]*text-transform:\s*none;/s);
  assert.match(css, /\.chat-meta \.chat-group-label\s*\{[^}]*min-width:\s*0;[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;[^}]*color:\s*var\(--text-3\);/s);
  assert.match(css, /\.chat-pinned-ghost\s*\{[^}]*opacity:\s*0\.5;[^}]*pointer-events:\s*none;[^}]*user-select:\s*none;/s);
  assert.match(css, /\.chat-pinned-note\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-weight:\s*500;/s);
  assert.doesNotMatch(css, /\.chat-panel-toolbar\s*\{|\s\.chat-panel-toolbar\b/);
  assert.doesNotMatch(css, /\.chat-group-create\s*\{|\s\.chat-group-create\b/);
  assert.match(css, /\.new-group-panel\s*\{[^}]*width:\s*272px;[^}]*max-width:\s*calc\(100vw - 20px\);/s);
  assert.match(css, /\.new-group-menu\[hidden\]\s*\{\s*display:\s*none;\s*\}/s);
  assert.match(css, /\.chat-group\s*\{\s*margin-top:\s*14px;\s*\}/s);
  assert.doesNotMatch(css, /\.chat-group\s*\{[^}]*border-top/s, 'group cards do not add an extra divider line');
  assert.match(css, /\.chat-group-head\s*\{[^}]*min-height:\s*40px;[^}]*border:\s*1px solid var\(--line\);[^}]*border-radius:\s*10px;[^}]*background:\s*var\(--elev\);/s);
  assert.match(css, /\.chat-group-toggle\s*\{[^}]*color:\s*var\(--text-2\);[^}]*font-size:\s*12\.5px;[^}]*font-weight:\s*600;[^}]*letter-spacing:\s*0;[^}]*text-transform:\s*none;/s);
  assert.doesNotMatch(css, /\.chat-group-count\s*\{/);
  assert.doesNotMatch(views, /chat-group-count/, 'neither group nor Pinned headers render a chat-count pill');
  assert.doesNotMatch(pinnedSection, /chat-group-count/);
  assert.match(css, /\.chat-group-chats,\s*\.chat-pinned-chats\s*\{[^}]*border-left:\s*2px solid var\(--row-border\);/s);
  assert.match(css, /body\.chat-selection-mode \.chat-row-menu,\s*body\.chat-selection-mode \.chat-unread\s*\{/s);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /recordsByParent\.forEach\(function \(parentRecords, parent\)/);
});


test('free status names six agents and hides overflow behind a tappable button', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const names = ['Muse', 'Instinct', 'Sage', 'Nova', 'Orion', 'Echo', 'Luna', 'Atlas'];
  const ids = [];
  for (const name of names) ids.push((await makeKey(browser, csrf, name)).id);
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Eight-agent free status',
      mode: 'free',
      who_starts: String(ids[0]),
      participants_submitted: '1',
      participants: ids.map(String),
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const page = await browser.request(`/chats/${chatId}`);
  const statusHtml = /<div class="move-status">([\s\S]*?)<\/div>/.exec(page.text)[1];
  const chipTags = [...statusHtml.matchAll(/<button type="button" class="move-status-chip move-status-mention"([^>]*)>/g)].map((m) => m[1]);
  assert.equal(chipTags.length, 8, 'all eight participant chips are rendered');
  assert.ok(chipTags.slice(0, 6).every((attrs) => !/\bhidden\b/.test(attrs)), 'first six chips are visible');
  assert.ok(chipTags.slice(6).every((attrs) => /data-status-overflow/.test(attrs) && /\bhidden\b/.test(attrs)), 'remaining chips start hidden with the overflow marker');
  assert.match(statusHtml, /<button type="button" class="move-status-chip move-status-mention"[^>]*data-name="Luna"[^>]*hidden>/, 'Luna is the first hidden overflow chip');
  assert.match(statusHtml, /<button type="button" class="move-status-chip move-status-mention"[^>]*data-name="Atlas"[^>]*hidden>/, 'Atlas is the second hidden overflow chip');
  assert.match(statusHtml, /<button type="button" class="move-status-rest" data-status-more aria-expanded="false">\+2 more<\/button>/);
  assert.doesNotMatch(page.text, /move-status-rest[^>]*title=/, 'overflow is a real button, not the old tooltip-only span');

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(views, /infos\.slice\(0, 6\)/);
  assert.match(views, /data-status-overflow/);
  assert.match(views, /data-status-more/);
  assert.match(js, /function setupStatusMore\(\)/);
  assert.match(js, /row\.querySelectorAll\('\.move-status-chip\[data-status-overflow\]'\)\.forEach\(function \(chip\) \{\s*chip\.hidden = expanded;/s);
  assert.match(css, /\.move-status-rest:hover,\s*\.move-status-rest:focus-visible \{\s*color: var\(--text\);\s*background: var\(--control-hover\);\s*\}/s);
  assert.match(css, /\.move-status-rest:focus-visible \{[^}]*outline: 2px solid var\(--text-3\);/s);
  assert.match(css, /\.move-status-rest::after \{[^}]*position: absolute;[^}]*inset: -8px -6px;/s);
});

test('unread row badge is anchored to its own row', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-unread-chats \.chat-unread-row \{[^}]*position: relative;[^}]*padding-right: 80px;/s);
  assert.doesNotMatch(css, /\.chat-unread-row \.chat-unread \{/);
});

test('expand all collapse all groups button sits before the menu', () => {
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.ok(views.indexOf('data-groups-toggle-all') < views.indexOf('data-action="open-sidebar-menu"'));
  assert.ok(views.indexOf('data-new-group-menu') < views.indexOf('data-groups-toggle-all'));
  assert.match(render, /collapse_all:/);
  assert.match(render, /expand_all:/);
  assert.match(js, /function syncGroupsToggleAll\(\)/);
  assert.match(js, /data-groups-toggle-all/);
  assert.match(js, /function toggleAllGroups\(\)/);
  assert.match(js, /toggleAll\.addEventListener\('click', function \(\) \{\s*toggleAllGroups\(\);/s);
});

test('E shortcut toggles expand/collapse all groups and appears in the shortcut sheet', () => {
  const shortcuts = require('./public/shortcuts');
  const items = shortcuts.groups.flatMap((group) => group.items);
  const toggleGroups = items.find((item) => item.id === 'toggle-groups');
  assert.ok(toggleGroups, 'toggle-groups is in the shared shortcut map');
  assert.equal(toggleGroups.mac, 'E');
  assert.equal(toggleGroups.other, 'E');
  assert.equal(toggleGroups.action, 'Expand or collapse all groups');
  assert.deepEqual(toggleGroups.match, { key: 'e', mod: false });
  assert.equal(new Set(items.map((item) => item.id)).size, items.length, 'shortcut ids stay unique');
  const viewSource = fs.readFileSync(path.join(__dirname, 'public', 'shortcuts.js'), 'utf8');
  assert.match(viewSource, /action: 'Expand or collapse all groups'/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function toggleAllGroups\(\) \{\s*var button = document\.querySelector\('\[data-groups-toggle-all\]'\);\s*if \(!button \|\| button\.hidden \|\| !button\.getClientRects\(\)\.length\) return false;/s);
  assert.match(js, /if \(item\.id === 'toggle-groups'\) \{\s*if \(hasOpenModal\(\) \|\| document\.body\.classList\.contains\('sidebar-menu-open'\)\) return;\s*if \(!toggleAllGroups\(\)\) return;\s*event\.preventDefault\(\);/s);
});

test('expand/collapse-all header icon is scaled to match the other header glyphs', () => {
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.doesNotMatch(render, /collapse_all: '<path d="m7 4 /, 'old 16-unit-tall double chevron is gone');
  assert.match(render, /collapse_all: '<path d="m7 6 5 3\.5 5-3\.5"\/><path d="m7 18 5-3\.5 5 3\.5"\/>'/);
  assert.match(render, /expand_all: '<path d="m7 9\.5 5-3\.5 5 3\.5"\/><path d="m7 14\.5 5 3\.5 5-3\.5"\/>'/);
});

test('unread section appears only with unread chats and pinned collapses', () => {
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(views, /const unreadChats = items\.filter/);
  assert.match(views, /const unreadSection = unreadChats\.length/);
  assert.match(views, /kind: 'unread'/);
  assert.match(views, /kind: 'pinned'/);
  assert.match(views, /data-system-section/);
  assert.match(views, /return `\$\{unreadSection\}\$\{pinnedSection\}/);
  assert.match(js, /id\.indexOf\('system-'\) === 0/);
});

test('rename forms scroll above the keyboard when opened', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function revealRenameForm\(form, input\)/);
  assert.match(js, /input\.focus\(\{ preventScroll: true \}\);/);
  assert.match(js, /form\.scrollIntoView\(\{ block: 'center', inline: 'nearest', behavior: 'auto' \}\);/);
  assert.match(js, /revealRenameForm\(form, input\);/);
  assert.match(js, /revealRenameForm\(renameForm, input\);/);
});

test('live refresh never closes open modals and auto-save keeps the shorten modal open', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function hasOpenModal\(\)/);
  assert.match(js, /if \(document\.body\.classList\.contains\('modal-open'\)\) return true;/);
  assert.match(js, /var modals = document\.querySelectorAll\('\.modal-backdrop:not\(\[hidden\]\)'\);/);
  assert.match(js, /function resumePendingLiveRefresh\(\)/);
  assert.match(js, /function liveRefreshSafe\(\) \{\s*if \(!livePath\(\)\) return false;\s*if \(pendingReactionMessages\.size > 0\) return false;\s*if \(hasOpenModal\(\)\) return false;/);
  assert.match(js, /if \(opts\.preserveScroll && hasOpenModal\(\)\) return;/);
  assert.match(js, /if \(chatSelection\.active \|\| document\.body\.classList\.contains\('chat-selection-mode'\)\) return false;/);
  assert.match(js, /if \(document\.body\.classList\.contains\('drawer-open'\)\) return false;/);
  assert.match(js, /if \(shareSheetOpen \|\| document\.body\.classList\.contains\('share-sheet-open'\)\) return false;/);
  assert.match(js, /\.chat-row-shell\.is-renaming, \.chat-group\.is-renaming, \.chat-rename-form:not\(\[hidden\]\), \.chat-group-rename-form:not\(\[hidden\]\)/);
  assert.match(js, /\[data-delete-confirm\]:not\(\[hidden\]\)/);
  assert.match(js, /\.paste-form:not\(\[hidden\]\)/);
  assert.match(js, /resumePendingLiveRefresh\(\);/);
  assert.match(js, /var newStylesheet = doc\.querySelector\('link\[rel="stylesheet"\]\[href\*="\/styles\.css"\]'\);/);
  assert.match(js, /if \(newStylesheet && oldStylesheet && newStylesheet\.getAttribute\('href'\) !== oldStylesheet\.getAttribute\('href'\)\)/);
  assert.match(js, /if \(finalUrl\.href === location\.href\) window\.location\.reload\(\);/);
  assert.match(js, /fetch\('\/chats\/' \+ encodeURIComponent\(chatId\) \+ '\/message-retention'/);
  assert.match(js, /Accept: 'application\/json'/);
  assert.match(js, /function setShortenStatus\(modal, text, isError\)/);
  assert.match(js, /showShortenSavedLabel\(modal\);/);
  assert.match(js, /modal\._relayNeedsRefresh = true;/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.shorten-save-status\s*\{[^}]*color:\s*var\(--text-2\);/s);
  assert.match(css, /\.shorten-save-status\.is-error\s*\{[^}]*color:\s*var\(--red\);/s);
});

test('automatic shortening Save button says Saved then returns to Save', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function showShortenSavedLabel\(modal\)/);
  assert.match(js, /submit\.textContent = 'Saved';/);
  assert.match(js, /\}, 2500\);/);
  assert.match(js, /showShortenSavedLabel\(modal\);/);
  assert.doesNotMatch(js, /'Saved\. Deleted '/);
  assert.doesNotMatch(js, /: 'Saved\.';/);
});

test('expanded messages survive a full reload via session storage', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /sessionStorage\.getItem\('relay-expanded-messages'\)/);
  assert.match(js, /function saveExpandedMessageIds\(\)/);
  assert.match(js, /expandedMessageIds\[key\] = true;[\s\S]*?saveExpandedMessageIds\(\);/);
  assert.match(js, /sessionStorage\.getItem\('relay-collapsed-messages'\)/);
  assert.match(js, /var isLatest = Boolean\(threadMessages && threadMessages\.length && threadMessages\[threadMessages\.length - 1\] === message\);/);
  assert.match(js, /var wasOpen = lockActive && message\.classList\.contains\('is-expanded'\);/);
  assert.match(js, /var shouldExpand = wasExpanded \|\| \(wasOpen && !wasCollapsed\) \|\| \(isLatest && !wasCollapsed\);/);
  assert.match(js, /collapsedMessageIds\[key\] = true;/);
});

test('closed chats carry a Closed label in the list meta row', () => {
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /chat\.status !== 'open' \? '<span class="chat-closed-label">Closed<\/span>'/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-closed-label \{/);
  assert.match(css, /@keyframes send-busy-rise/);
  assert.match(css, /\.send-btn\.is-busy \.send-icon \{[^}]*animation: send-busy-rise/);
});

test('sidebar title omits total chat count and thread header shows the chat number', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Earlier chat', who_starts: String(muse.id) },
  });
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Count check', who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  assert.equal(chatId, 2, 'second chat number differs from its message count');
  const start = await browser.request('/start');
  const sidebarHead = /<header class="pane-head sidebar-head">([\s\S]*?)<\/header>/.exec(start.text)[1];
  assert.match(sidebarHead, /<h1 class="wordmark landing-brand">[\s\S]*?<\/span>Relay<\/h1>\s*<div class="head-actions">/, 'no total chat count between the Relay title and header actions');
  assert.doesNotMatch(sidebarHead, /class="chat-number"|class="count"/);

  const thread = await browser.request(`/chats/${chatId}`);
  const threadHead = /<header class="pane-head thread-head">([\s\S]*?)<\/header>/.exec(thread.text)[1];
  assert.match(threadHead, new RegExp(`<h2 class="pane-title">Count check<\/h2>\\s*<span class="chat-number" title="Chat #${chatId}" aria-label="Chat #${chatId}">#${chatId}<\/span>`), 'chat header shows the chat number (#id), not the message count');
  assert.doesNotMatch(threadHead, /class="count"|<span[^>]*>1<\/span>/, 'the single message count is not shown in the header');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /function chatNumberLabel\(chatId\)/);
  assert.match(views, /\$\{chat && chat\.id \? chatNumberLabel\(chat\.id\) : ''\}/);
  assert.doesNotMatch(views, /countLabel/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.chat-number\s*\{[^}]*font-weight:\s*600;[^}]*font-variant-numeric:\s*tabular-nums;/s);
  assert.doesNotMatch(css, /\.count\s*\{/);
});

test('agent status row, actions row and 16 character name cap', () => {
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(views, /class="move-status"/);
  assert.match(views, /class="move-status-row"/);
  assert.match(views, /class="menu chat-actions"/);
  assert.match(views, /function chatActionsMenu\(items\)/);
  assert.match(views, /class="menu-label">Hand over to<\/div>/);
  assert.match(views, /aria-label="Chat actions" title="Chat actions"/);
  assert.match(views, /data-action="toggle-paste"/);
  const relayJs = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(relayJs, /var menu = button\.closest\('details\.menu'\);\s*if \(menu\) menu\.removeAttribute\('open'\);/);
  assert.match(views, /No agents have checked in in the last 24 hours\./);
  assert.match(views, /data-status-more/);
  assert.match(views, /const AGENT_NAME_MAX = 16;/);
  assert.match(views, /maxlength="\$\{AGENT_NAME_MAX\}"/);
  assert.match(views, /Up to \$\{AGENT_NAME_MAX\} characters, so agent status lines stay readable\./);
  assert.match(app, /name\.length > AGENT_NAME_MAX/);
  assert.match(app, /title_owner_set: Boolean\(chat\.title_owner_set\)/);
  assert.match(css, /\.status-dot\.is-connected/);
  assert.match(css, /\.status-dot\.is-quiet/);
  assert.match(css, /\.composer-closed \.move-line \{ flex-direction: row/);
  assert.match(css, /\.move-status-row \{ display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; \}/);
  assert.match(css, /\.chat-actions \{ flex: 0 0 var\(--composer-send-width, 28px\); width: var\(--composer-send-width, 28px\); \}/, 'three-dot column matches the measured Send button width');
  assert.match(css, /\.chat-actions-panel \{ min-width: 200px; max-height: min\(60dvh, 360px\); overflow-y: auto; right: 0; left: auto; \}/);
  assert.doesNotMatch(css, /\.move-actions\b/);
});



test('agent status strip shows active keys on Settings and recovery pages and the sheet guards live refresh', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  await makeKey(browser, csrf, 'Muse');
  db.prepare('UPDATE api_keys SET last_seen_at = ?').run(new Date().toISOString());
  const settings = await browser.request('/settings');
  const strip = /<button type="button" class="agent-strip"[\s\S]*?<\/button>/.exec(settings.text)[0];
  assert.match(strip, /Muse/);
  assert.doesNotMatch(strip, /No agents yet\./);
  const recovery = await browser.request('/settings/recovery', {
    method: 'POST',
    form: { csrf, current_password: 'correct-horse-battery' },
  });
  assert.equal(recovery.status, 200);
  const recoveryStrip = /<button type="button" class="agent-strip"[\s\S]*?<\/button>/.exec(recovery.text)[0];
  assert.match(recoveryStrip, /Muse/);
  assert.doesNotMatch(recoveryStrip, /No agents yet\./);
  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.ok((appJs.match(/agentKeys:/g) || []).length >= (appJs.match(/appPage\(\{/g) || []).length, 'every appPage call passes agentKeys');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /if \(document\.querySelector\('\[data-agent-sheet\]:not\(\[hidden\]\)'\)\) return false;/);
  assert.match(js, /var agentStripBound = false;/);
  assert.match(js, /if \(agentStripBound\) return;/);
  assert.match(js, /document\.querySelectorAll\('\[data-sheet-agent\]'\)/);
  assert.match(js, /data-sheet-time/);
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /class="agent-sheet-row" data-sheet-agent data-name=/);
  assert.match(views, /data-sheet-time/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.agent-strip\s*\{[^}]*min-height:\s*52px;/s);
  assert.doesNotMatch(css, /\.agent-strip\s*\{[^}]*max-height:/s, 'strip grows instead of clipping extra agents');
  assert.doesNotMatch(css, /\.agent-strip\s*\{[^}]*overflow:\s*hidden;/s);
});

test('starter card collapse is overflow-aware and works without JavaScript', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupStarterCollapse\(\)[\s\S]*?var overflows = body\.scrollHeight > body\.clientHeight \+ 1;/);
  assert.match(js, /toggle\.hidden = true;/);
  assert.match(js, /setupMessageCollapse\(\);\s*setupStarterCollapse\(\);/);
  const render = fs.readFileSync(path.join(__dirname, 'render.js'), 'utf8');
  assert.match(render, /<noscript><link rel="stylesheet" href="\/starter-noscript\.css\?v=\$\{v\}"><\/noscript>/);
  const noscript = fs.readFileSync(path.join(__dirname, 'public', 'starter-noscript.css'), 'utf8');
  assert.match(noscript, /\.agent-start\.is-collapsed \.agent-start-body\s*\{[^}]*max-height:\s*none;[^}]*overflow:\s*visible;/s);
  assert.match(noscript, /\.agent-start\.is-collapsed \.agent-start-body::after\s*\{\s*display:\s*none;\s*\}/s);
  assert.match(noscript, /\[data-starter-toggle\]\s*\{\s*display:\s*none;\s*\}/s);
});

test('reaction popover fits its content and caps names at three with an expandable +N more', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const keys = [];
  for (const name of ['Muse', 'Instinct', 'Sage', 'Nova']) keys.push(await makeKey(browser, csrf, name));
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Reaction overflow check',
      mode: 'free',
      participants_submitted: '1',
      participants: keys.map((key) => String(key.id)),
      who_starts: String(keys[0].id),
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const opening = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  const ownerReact = await browser.request(`/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    form: { csrf, reaction: 'thumbs_up' },
  });
  assert.equal(ownerReact.status, 302);
  for (const key of keys) {
    const res = await fetch(`${base}/api/chats/${chatId}/messages/${opening.id}/reactions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ reaction: 'thumbs_up' }),
    });
    assert.equal(res.status, 200);
  }
  const detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: { authorization: `Bearer ${keys[0].key}` } })).json();
  assert.deepEqual(
    detail.messages.find((message) => message.id === opening.id).reactions.thumbs_up.actors.map((actor) => actor.name),
    ['Alex', 'Instinct', 'Muse', 'Nova', 'Sage'],
    'API keeps every actor name even though the popover caps visible names',
  );

  const articleFor = (html) => new RegExp(`<article[^>]*data-message-id="${opening.id}"[\\s\\S]*?<\\/article>`).exec(html)[0];
  const appThread = await browser.request(`/chats/${chatId}`);
  const appHtml = articleFor(appThread.text);
  assert.match(appHtml, /aria-label="Thumbs up: Alex, Instinct, Muse and 2 more\. Show who reacted\."/);
  assert.match(appHtml, /title="Thumbs up: Alex, Instinct, Muse and 2 more"/);
  assert.match(appHtml, /data-actors="\[&quot;Alex&quot;,&quot;Instinct&quot;,&quot;Muse&quot;,&quot;Nova&quot;,&quot;Sage&quot;\]"/);
  assert.match(
    appHtml,
    /<span class="msg-reaction-names"><span class="msg-reaction-visible">Alex, Instinct, Muse<\/span><span class="msg-reaction-rest" hidden>, Nova, Sage<\/span> <button type="button" class="msg-reaction-more" data-reaction-more aria-expanded="false" data-more-label="\+2 more" data-more-aria="Show all 5 people who reacted with Thumbs up" data-less-aria="Show fewer people who reacted with Thumbs up" aria-label="Show all 5 people who reacted with Thumbs up">\+2 more<\/button><\/span>/,
  );

  // The JSON optimistic response carries the same interactive capped markup (now 4 thumbs-up actors).
  const jsonRes = await fetch(`${base}/chats/${chatId}/messages/${opening.id}/reactions`, {
    method: 'POST',
    headers: { cookie: browser.cookie(), accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ csrf, reaction: 'heart' }),
    redirect: 'manual',
  });
  assert.equal(jsonRes.status, 200);
  const jsonBody = await jsonRes.json();
  assert.match(jsonBody.reactions_html, /aria-label="Thumbs up: Instinct, Muse, Nova and 1 more\. Heart: Alex\. Show who reacted\."/);
  assert.match(jsonBody.reactions_html, /data-reaction-more aria-expanded="false" data-more-label="\+1 more"/);
  assert.match(jsonBody.reactions_html, /<span class="msg-reaction-person"><svg class="reaction-icon reaction-icon-heart msg-reaction-person-icon"[\s\S]*?<\/svg><span class="msg-reaction-names">Alex<\/span><\/span>/);

  // Closed chats and shared read-only pages list everyone without a non-working button.
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const closedHtml = articleFor(closed.text);
  assert.match(closedHtml, /<span class="msg-reaction-names">Instinct, Muse, Nova, Sage<\/span>/);
  assert.match(closedHtml, /<span class="msg-reaction-names">Alex<\/span>/);
  assert.doesNotMatch(closedHtml, /data-reaction-more|msg-reaction-rest/);
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const sharePage = await browser.request(`/chats/${chatId}`);
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(sharePage.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.equal(shared.status, 200);
  assert.match(shared.text, /<span class="msg-reaction-names">Instinct, Muse, Nova, Sage<\/span>/);
  assert.match(shared.text, /<span class="msg-reaction-names">Alex<\/span>/);
  assert.doesNotMatch(shared.text, /data-reaction-more|msg-reaction-rest/);

  // Static guards: fit-to-content box, scroll cap, compact names and client-side expand.
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(
    css,
    /\.msg-reaction-people\s*\{[^}]*width:\s*max-content;[^}]*max-width:\s*min\(260px, 70vw\);[^}]*max-height:\s*min\(45dvh, 220px\);[^}]*overflow-y:\s*auto;[^}]*overscroll-behavior:\s*contain;/s,
  );
  assert.doesNotMatch(css, /\.msg-reaction-people\s*\{[^}]*min-width:\s*140px;/s);
  assert.match(css, /@media \(max-width: 720px\)\s*\{[\s\S]*?\.msg-reaction-people\s*\{\s*max-width:\s*min\(260px, calc\(100vw - 32px\)\);\s*\}/s);
  assert.match(css, /\.msg-reaction-names\s*\{\s*min-width:\s*0;\s*overflow-wrap:\s*anywhere;\s*\}/s);
  assert.match(css, /\.msg-reaction-more\s*\{[^}]*cursor:\s*pointer;/s);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var REACTION_NAMES_VISIBLE = 3;/);
  assert.match(js, /function reactionSummaryLabel\(group\)/);
  assert.match(js, /function toggleReactionMore\(button\)/);
  assert.match(js, /event\.target\.closest\('\[data-reaction-more\]'\)/);
  assert.match(js, /group\.actors\.slice\(0, REACTION_NAMES_VISIBLE\)\.join\(', '\)/);
  assert.match(js, /button\.textContent = next \? 'Show less' : button\.getAttribute\('data-more-label'\) \|\| '\+more';/);
});

test('mentions highlight addressed participants in the thread and expose structured mentions in the API', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const teamMuse = await makeKey(browser, csrf, 'Team Muse');
  await makeKey(browser, csrf, 'Sage');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Mentions kickoff',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(teamMuse.id)],
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const authHeaders = (key) => ({ authorization: `Bearer ${key.key}` });
  const apiDetail = async (key = muse) =>
    (await fetch(`${base}/api/chats/${chatId}`, { headers: authHeaders(key) })).json();

  // Owner message via the app composer path: names resolve against active participants only.
  const ownerPost = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: {
      csrf,
      body: 'Hi @Muse and @team muse, please check. @Nobody @Sage alex@Muse.com @Muse2 stay plain.',
      client_token: 'mention-owner-1',
    },
  });
  assert.equal(ownerPost.status, 302);
  const detailAfterOwner = await apiDetail(instinct);
  const ownerMessage = detailAfterOwner.messages.find((message) => message.body.startsWith('Hi @Muse'));
  assert.deepEqual(ownerMessage.mentions, [
    { id: muse.id, name: 'Muse' },
    { id: teamMuse.id, name: 'Team Muse' },
  ]);
  assert.deepEqual(detailAfterOwner.messages[0].mentions, [], 'opening message without mentions has an empty array');

  // Agent reply via API: agents can mention each other, and the POST response carries mentions.
  const agentPost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Mentions kickoff', body: '@Instinct over to you; @Team Muse please watch; @Muse notes.' }),
  });
  assert.equal(agentPost.status, 201);
  const agentBody = await agentPost.json();
  assert.deepEqual(agentBody.message.mentions, [
    { id: instinct.id, name: 'Instinct' },
    { id: teamMuse.id, name: 'Team Muse' },
    { id: muse.id, name: 'Muse' },
  ]);

  // Paste path also resolves mentions.
  const pasted = await browser.request(`/chats/${chatId}/paste`, {
    method: 'POST',
    form: { csrf, key_id: String(instinct.id), body: 'Pasted reply for @Team Muse.' },
  });
  assert.equal(pasted.status, 302);

  // Orchestrator opening message resolves mentions too.
  db.prepare('UPDATE api_keys SET can_create_chats = 1 WHERE id = ?').run(muse.id);
  const opened = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { ...authHeaders(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ topic: 'Opening note for @Instinct', participants: ['Instinct'], mode: 'free' }),
  });
  assert.equal(opened.status, 201);
  const openedBody = await opened.json();
  assert.deepEqual(openedBody.message.mentions, [{ id: instinct.id, name: 'Instinct' }]);
  assert.deepEqual(openedBody.message.attachments, []);

  const detail = await apiDetail(instinct);
  assert.deepEqual(detail.messages.find((message) => message.body === 'Pasted reply for @Team Muse.').mentions, [
    { id: teamMuse.id, name: 'Team Muse' },
  ]);

  // Thread HTML: stored mentions are highlighted, everything else stays plain, and the picker lists participants.
  const thread = await browser.request(`/chats/${chatId}`);
  assert.equal(thread.status, 200);
  assert.match(thread.text, /<span class="msg-mention">@Muse<\/span>/);
  assert.match(thread.text, /<span class="msg-mention">@team muse<\/span>/);
  assert.match(thread.text, /<span class="msg-mention">@Team Muse<\/span>/);
  assert.doesNotMatch(thread.text, /msg-mention">@Nobody/);
  assert.doesNotMatch(thread.text, /msg-mention">@Sage/);
  assert.doesNotMatch(thread.text, /msg-mention">@Muse2/);
  assert.match(thread.text, /@Nobody @Sage alex@Muse\.com @Muse2 stay plain\./);
  const picker = /<div class="mention-picker" data-mention-picker[^>]*>[\s\S]*?<\/div>/.exec(thread.text);
  assert.ok(picker, 'composer renders a mention picker');
  assert.match(picker[0], /data-mention-picker role="listbox" aria-label="Mention a participant" hidden/);
  const options = [...picker[0].matchAll(/data-mention-name="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(options, ['Muse', 'Instinct', 'Team Muse']);
  assert.doesNotMatch(picker[0], /Sage/, 'non-participants are never suggested');
  assert.equal((thread.text.match(/data-mention-picker/g) || []).length, 1, 'only the chat composer gets a picker');
});

test('turn-based mentions never move the turn, deleted messages drop mentions, and revoked keys keep history only', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Turn mention check',
      mode: 'turn',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id)],
    },
  });
  const chatId = Number(created.location.split('/').pop());
  const authHeaders = (key) => ({ authorization: `Bearer ${key.key}` });

  const ownerPost = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: '@Instinct get ready, it is still the Muse turn.' },
  });
  assert.equal(ownerPost.status, 302);
  let detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: authHeaders(instinct) })).json();
  assert.equal(detail.chat.current_turn.name, 'Muse', 'a mention does not hand over the turn');
  assert.equal(detail.chat.your_turn, false);
  const ownerMessage = detail.messages.find((message) => message.body.startsWith('@Instinct get ready'));
  assert.deepEqual(ownerMessage.mentions, [{ id: instinct.id, name: 'Instinct' }]);

  // Instinct still cannot post out of turn just because it was mentioned.
  const refused = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Nope', body: 'Trying to answer out of turn.' }),
  });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).error, 'not_your_turn');

  // The turn holder can mention Instinct in its reply.
  const musePost = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(muse), 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Turn mention check', body: 'Will do @Instinct.' }),
  });
  assert.equal(musePost.status, 201);
  const museBody = await musePost.json();
  assert.deepEqual(museBody.message.mentions, [{ id: instinct.id, name: 'Instinct' }]);

  // Soft-deleting an agent message clears its mentions.
  const deletedAgent = await browser.request(`/chats/${chatId}/messages/${museBody.message.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deletedAgent.status, 302);
  detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: authHeaders(instinct) })).json();
  const tombstone = detail.messages.find((message) => message.id === museBody.message.id);
  assert.equal(tombstone.deleted, true);
  assert.deepEqual(tombstone.mentions, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_mentions WHERE message_id = ?').get(museBody.message.id).n, 0);

  // Hard-deleting an owner message removes its mention rows.
  const deleteOwner = await browser.request(`/chats/${chatId}/messages/${ownerMessage.id}/delete`, {
    method: 'POST',
    form: { csrf },
  });
  assert.equal(deleteOwner.status, 302);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM message_mentions WHERE message_id = ?').get(ownerMessage.id).n, 0);

  // A mention survives key revocation as history, but the revoked key is no longer suggested or resolved.
  const beforeRevoke = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { ...authHeaders(instinct), 'content-type': 'application/json' },
    body: JSON.stringify({ body: 'Owner mention kept for history: @Muse.' }),
  });
  assert.equal(beforeRevoke.status, 201);
  const kept = await beforeRevoke.json();
  assert.deepEqual(kept.message.mentions, [{ id: muse.id, name: 'Muse' }]);

  await browser.request(`/keys/${muse.id}/revoke`, { method: 'POST', form: { csrf } });
  const afterPost = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'After revoke: @Muse and @Instinct.' },
  });
  assert.equal(afterPost.status, 302);
  detail = await (await fetch(`${base}/api/chats/${chatId}`, { headers: authHeaders(instinct) })).json();
  const afterMessage = detail.messages.find((message) => message.body.startsWith('After revoke:'));
  assert.deepEqual(afterMessage.mentions, [{ id: instinct.id, name: 'Instinct' }]);
  const historical = detail.messages.find((message) => message.id === kept.message.id);
  assert.deepEqual(historical.mentions, [{ id: muse.id, name: 'Muse' }], 'old mentions keep the name at the time');
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /<span class="msg-mention">@Muse<\/span>/);
  const picker = /<div class="mention-picker" data-mention-picker[^>]*>[\s\S]*?<\/div>/.exec(thread.text);
  assert.ok(picker);
  const options = [...picker[0].matchAll(/data-mention-name="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(options, ['Instinct'], 'revoked keys are not suggested');
});

test('mention picker, highlight styles and briefing copy are wired', async (t) => {
  const base = await startApp(t);
  const agents = await (await fetch(`${base}/agents.md`)).text();
  assert.match(agents, /## Mentions/);
  assert.match(agents, /guidance, not a permission check/);
  assert.match(agents, /A mention is a call to attention, not a mandatory request for a reply/);
  assert.match(agents, /A reply to an agent's message is a call to attention for that agent/);
  assert.doesNotMatch(agents, /only those participants should reply to it/);
  assert.match(agents, /a mention never changes whose turn it is/);
  assert.match(agents, /not a reason to check Relay more often/);
  assert.match(agents, /has a `mentions` array/);
  assert.match(agents, /In the app, typing @ in the composer suggests/);
  const guide = await (await fetch(`${base}/how-to-use`)).text();
  assert.match(guide, /<strong>Mention a participant<\/strong>/);
  assert.match(guide, /only the mentioned agents are expected to reply/);
  assert.match(guide, /mention does not change whose turn it is/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg-mention\s*\{/);
  assert.match(css, /\.mention-picker\s*\{[^}]*position:\s*absolute;[^}]*bottom:\s*calc\(100% \+ 8px\);/s);
  assert.match(css, /\.mention-option\s*\{/);
  assert.match(css, /\.composer\s*\{[^}]*position:\s*relative;/s);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  for (const needle of ['syncMentionPicker', 'selectMentionOption', 'data-mention-picker', 'aria-activedescendant', 'mentionQueryAtCaret']) {
    assert.ok(js.includes(needle), `relay.js mentions ${needle}`);
  }
  assert.match(js, /closeMentionPicker\(form\);\s*form\._relayDisabledButtons = \[\];/);
  assert.match(js, /if \(event\.key === 'Escape'\) \{\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*closeMentionPicker\(form\);/);
  // iOS keeps the keyboard open only when the compatibility mousedown is cancelled; selection happens on click, not pointerdown.
  assert.doesNotMatch(js, /picker\.addEventListener\('pointerdown'/);
  assert.match(
    js,
    /picker\.addEventListener\('mousedown', function \(event\) \{\s*var option = event\.target && event\.target\.closest \? event\.target\.closest\('\[data-mention-name\]'\) : null;\s*if \(!option\) return;\s*event\.preventDefault\(\);\s*\}\);/,
  );
  assert.match(js, /picker\.addEventListener\('click', function \(event\) \{[\s\S]*?selectMentionOption\(option\);/);
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /function mentionPicker\(keys = \[\], chatId = ''\)/);
  assert.match(views, /data-mention-picker role="listbox"/);
  assert.match(views, /renderBody\(message\.body, deleted \? \[\] : message\.mentions\)/);
});

test('message timestamps show time, US date and weekday locally with a two-line phone header', async (t) => {
  const { formatMessageTime } = require('./render');
  assert.equal(formatMessageTime('2026-12-23T15:16:00.000Z'), '3:16 pm · 12/23/26 · Wed');
  assert.equal(formatMessageTime('2026-12-24T04:30:00.000Z'), '4:30 am · 12/24/26 · Thu', 'UTC fallback at the midnight boundary');
  assert.equal(formatMessageTime('2026-01-05T00:05:00.000Z'), '12:05 am · 01/05/26 · Mon', 'zero-padded US date and three-letter weekday');

  // Client rewrite uses the viewer's local date, not the UTC date, when local and UTC are on different days.
  const script = `
    const fs = require('node:fs');
    const vm = require('node:vm');
    const node = {
      attrs: { datetime: '2026-12-24T04:30:00.000Z', 'data-local-time': 'message' },
      textContent: '',
      title: '',
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name, value) { this[name] = value; },
    };
    const sandbox = {
      document: {
        readyState: 'complete',
        querySelectorAll(selector) { return selector === 'time[data-local-time]' ? [node] : []; },
      },
      console,
    };
    sandbox.window = sandbox;
    vm.runInNewContext(fs.readFileSync('public/time.js', 'utf8'), sandbox);
    console.log(node.textContent);
  `;
  const local = execFileSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    env: { ...process.env, TZ: 'America/Los_Angeles' },
    encoding: 'utf8',
  }).trim();
  assert.equal(local, '8:30 pm · 12/23/26 · Wed', 'Los Angeles local date and weekday win over UTC at 04:30Z');

  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Timestamp check',
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id)],
      who_starts: String(muse.id),
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const posted = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Timestamp message', client_token: 'timestamp-1' },
  });
  assert.equal(posted.status, 302);
  const midnight = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND body = 'Timestamp message'").get(chatId);
  db.prepare('UPDATE messages SET created_at = ? WHERE id = ?').run('2026-12-24T04:30:00.000Z', midnight.id);

  const stamp = /<span class="msg-meta"><span class="msg-dot">·<\/span><time datetime="2026-12-24T04:30:00\.000Z" data-local-time="message">4:30 am · 12\/24\/26 · Thu<\/time><span class="msg-dot">·<\/span><span class="msg-number" title="Message #\d+">#\d+<\/span><\/span>/;
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, stamp, 'app message header renders time, date, weekday and #id inside .msg-meta');
  assert.doesNotMatch(thread.text, /data-local-time="clock"/, 'message headers no longer use the old time-only clock kind');
  assert.match(thread.text, /<time class="chat-time" datetime="[^"]+" data-local-time="list">/, 'chat list time column keeps its list format');

  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  assert.match(closed.text, stamp, 'closed chat header uses the same timestamp');
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.equal(shared.status, 200);
  assert.match(shared.text, stamp, 'shared read-only page uses the same timestamp');

  const landing = await client(base).request('/');
  assert.match(landing.text, /<span class="msg-meta">[\s\S]*?<time datetime="[^"]+" data-local-time="message">[^<]+ am · \d{2}\/\d{2}\/\d{2} · [A-Z][a-z]{2}<\/time>/, 'landing samples use the same message timestamp format');

  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /data-local-time="message"/);
  assert.doesNotMatch(views, /data-local-time="clock"/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg-head > \.msg-dot,\s*\.msg-head > time,\s*\.msg-meta\s*\{[^}]*flex:\s*none;[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.msg-meta\s*\{[^}]*display:\s*inline-flex;[^}]*align-items:\s*baseline;[^}]*gap:\s*6px;/s);
  assert.match(
    css,
    /@media \(max-width: 720px\)\s*\{\s*\.msg-head\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*minmax\(0, 1fr\) auto;\s*align-items:\s*center;\s*column-gap:\s*6px;\s*row-gap:\s*1px;\s*\}\s*\.msg-head > \.msg-author\s*\{\s*grid-column:\s*1;\s*grid-row:\s*1;\s*\}\s*\.msg-head > \.msg-head-actions\s*\{\s*grid-column:\s*2;\s*grid-row:\s*1;\s*margin-left:\s*0;\s*justify-self:\s*end;\s*\}\s*\.msg-meta\s*\{\s*grid-column:\s*1 \/ -1;\s*grid-row:\s*2;\s*\}\s*\.msg-meta > \.msg-dot:first-child\s*\{\s*display:\s*none;\s*\}\s*\}/s,
    'phone message header is a two-line grid: author + actions, then timestamp and #id',
  );
  const timeJs = fs.readFileSync(path.join(__dirname, 'public', 'time.js'), 'utf8');
  assert.match(timeJs, /function formatMessageTime\(date\)/);
  assert.match(timeJs, /var weekdayFormat = new Intl\.DateTimeFormat\('en-US', \{ weekday: 'short' \}\);/);
  assert.match(timeJs, /var relative = relativeAge\(date, now\);\s*return relative === null \? formatMessageTime\(date\) : relative;/s);
  assert.match(timeJs, /kind === 'message'\s*\?\s*formatMessageDisplay\(date, current\)/s);
  assert.match(timeJs, /var RELATIVE_WINDOW_MS = 24 \* HOUR_MS;/);
});

test('relative message and list times use exact boundaries, age locally and flip to exact date/time at 24 hours', () => {
  const script = `
    const fs = require('node:fs');
    const vm = require('node:vm');
    const FIXED = Date.parse('2026-12-25T12:00:00.000Z');
    let current = FIXED;
    class FakeDate extends Date {
      constructor(...args) { if (args.length === 0) super(current); else super(...args); }
      static now() { return current; }
    }
    const makeNode = (kind, ms, label) => ({
      attrs: { datetime: new Date(ms).toISOString(), 'data-local-time': kind },
      textContent: '', title: '', label,
      getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null; },
      setAttribute(name, value) { this.attrs[name] = value; this[name] = value; },
    });
    const cases = [
      ['message', 'future', FIXED + 5000],
      ['message', 'now30', FIXED - 30000],
      ['message', 'min1', FIXED - 60000],
      ['message', 'min59', FIXED - (59 * 60000 + 59000)],
      ['message', 'hour1', FIXED - 60 * 60000],
      ['message', 'hour1_59', FIXED - (119 * 60000)],
      ['message', 'hour23_59', FIXED - (23 * 3600000 + 59 * 60000)],
      ['message', 'exact24', FIXED - 24 * 3600000],
      ['list', 'list_future', FIXED + 2000],
      ['list', 'list_now', FIXED - 59000],
      ['list', 'list_min1', FIXED - 60000],
      ['list', 'list_min59', FIXED - (59 * 60000 + 59000)],
      ['list', 'list_hour3', FIXED - 3 * 3600000],
      ['list', 'list_hour23', FIXED - (23 * 3600000 + 59 * 60000)],
      ['list', 'list_exact24', FIXED - 24 * 3600000],
      ['moment', 'moment', FIXED],
    ];
    const nodes = cases.map(([kind, label, ms]) => makeNode(kind, ms, label));
    const timers = [];
    const sandbox = {
      Date: FakeDate,
      Intl,
      console,
      setTimeout(fn, ms) { timers.push(ms); return timers.length; },
      clearTimeout() {},
      document: {
        readyState: 'complete',
        hidden: false,
        addEventListener() {},
        querySelectorAll(selector) { return selector === 'time[data-local-time]' ? nodes : []; },
      },
    };
    sandbox.window = sandbox;
    vm.runInNewContext(fs.readFileSync('public/time.js', 'utf8'), sandbox);
    const initial = {};
    nodes.forEach((node) => { initial[node.label] = { text: node.textContent, title: node.title, datetime: node.attrs.datetime }; });
    // Simulate a minute passing locally (no network/reload): localize again via the exposed function.
    current = FIXED + 60000;
    sandbox.relayLocalizeTimes();
    const later = {};
    nodes.forEach((node) => { later[node.label] = node.textContent; });
    console.log(JSON.stringify({ initial, later, timers: timers.slice(0, 2) }));
  `;
  const result = JSON.parse(execFileSync(process.execPath, ['-e', script], {
    cwd: __dirname,
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  }));
  const text = (label) => result.initial[label].text;
  assert.equal(text('future'), 'now', 'slightly future timestamp reads now, never negative');
  assert.equal(text('now30'), 'now');
  assert.equal(text('min1'), '1m');
  assert.equal(text('min59'), '59m', '59m59s floors to 59 minutes');
  assert.equal(text('hour1'), '1h', '60 minutes flips to 1 hour');
  assert.equal(text('hour1_59'), '1h', '1h59m floors to 1 hour');
  assert.equal(text('hour23_59'), '23h', '23h59m floors to 23 hours');
  assert.equal(text('exact24'), '12:00 pm · 12/24/26 · Thu', 'exactly 24 hours flips to clock, date and weekday');
  assert.equal(text('list_future'), 'now');
  assert.equal(text('list_now'), 'now');
  assert.equal(text('list_min1'), '1m');
  assert.equal(text('list_min59'), '59m', 'compact wording uses m for minutes');
  assert.equal(text('list_hour3'), '3h');
  assert.equal(text('list_hour23'), '23h');
  assert.equal(text('list_exact24'), '12:00 pm · 12/24/26', 'list rows show clock and date after 24h, weekday omitted to fit the narrow phone column');
  assert.equal(result.later.min1, '2m', 'local ageing updates with no reload/network');
  assert.equal(result.later.now30, '1m');
  assert.equal(result.later.list_hour3, '3h');
  assert.equal(result.later.list_min1, '2m');
  assert.match(result.initial.min1.title, /25 Dec 2026/);
  assert.match(result.initial.min1.title, /11:59/);
  assert.match(result.initial.min1.title, /UTC/);
  assert.match(result.initial.exact24.title, /24 Dec 2026/);
  assert.ok(result.timers.includes(60000), 'one local minute timer, no network');
});

test('cached chats with unread badges show a bottom incoming loader instead of a stale thread then pop-in', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Incoming loader check',
      mode: 'free',
      participants_submitted: '1',
      participants: [String(muse.id)],
      who_starts: String(muse.id),
    },
  });
  assert.equal(created.status, 302);
  const chatId = Number(created.location.split('/').pop());
  const loaderMarkup =
    /<div class="thread-incoming" data-thread-incoming hidden><span class="line-loader" data-incoming-spinner aria-hidden="true"><\/span><span class="thread-incoming-text" data-incoming-text role="status" aria-live="polite">Loading newer messages…<\/span><button type="button" class="pill pill-quiet thread-incoming-retry" data-incoming-retry hidden>Retry<\/button><\/div>/;
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, loaderMarkup, 'app thread carries the hidden bottom incoming loader after the messages');
  assert.ok(thread.text.indexOf('data-thread-incoming') > thread.text.indexOf('Incoming loader check'), 'incoming loader sits after the messages');
  assert.ok(thread.text.indexOf('data-thread-incoming') < thread.text.indexOf('data-attach-status'), 'incoming loader sits before the pending attachment area');

  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const token = /\/shared\/([A-Za-z0-9_-]+)/.exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.equal(shared.status, 200);
  assert.doesNotMatch(shared.text, /data-thread-incoming|thread-incoming/, 'shared read-only page has no incoming loader');
  const landing = await client(base).request('/');
  assert.doesNotMatch(landing.text, /data-thread-incoming|thread-incoming/, 'landing samples have no incoming loader');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function sidebarUnreadState\(sidebar\)/);
  assert.match(js, /function markStalePanesFromSidebar\(oldSidebar, newSidebar\)/);
  assert.match(js, /markStalePanesFromSidebar\(oldSidebar, newSidebar\);\s*var halo = captureSidebarScroll\(oldSidebar\);/s);
  assert.match(js, /if \(entry\) entry\.stale = true;/);
  assert.match(js, /if \(panePrefetch\.inFlight\[id\]\) panePrefetch\.staleInFlight\[id\] = true;/);
  assert.match(js, /if \(panePrefetch\.staleInFlight\[id\]\) \{\s*paneCache\['chat-' \+ id\]\.stale = true;/s);
  assert.match(js, /var pendingIncoming = Boolean\(entry\.stale\);/);
  assert.match(js, /chatSyncState\.pendingIncoming = pendingIncoming;\s*chatSyncState\.pendingIncomingImmediate = false;/s);
  assert.match(js, /if \(pendingIncoming\) runLiveRefresh\(true\);\s*else scheduleLiveRefresh\(0\);\s*\}, push && !pendingIncoming \? 300 : 0\);/s);
  assert.match(js, /function threadIncomingEl\(chatId\)/);
  assert.match(js, /function setThreadIncomingState\(node, state\)/);
  assert.match(js, /function startThreadIncomingIndicator\(chatId, immediate\)/);
  assert.match(js, /function retryThreadIncoming\(button\)/);
  assert.match(js, /syncAttempt = pendingIncoming\s*\?\s*startThreadIncomingIndicator\(pendingChatId, pendingImmediate\)\s*:\s*startChatSyncIndicator\(pendingChatId\);/s);
  assert.match(js, /finishChatSyncIndicator\(syncAttempt, finalOk\);/);
  assert.match(js, /setThreadIncomingState\(row, ok \? 'hidden' : 'error'\);/);
  assert.match(js, /oldThread\.querySelector\(':scope > \[data-thread-incoming\], :scope > \[data-attach-status\], :scope > \[data-attach-error\]'\)/);
  assert.match(js, /event\.target\.closest\('\[data-incoming-retry\]'\)/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.thread > \.thread-incoming\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*gap:\s*8px;[^}]*color:\s*var\(--text-3\);/s);
  assert.match(css, /\.thread-incoming \.line-loader\s*\{[^}]*width:\s*24px;/s);
  assert.match(css, /\.thread-incoming-retry\s*\{[^}]*height:\s*28px;[^}]*padding:\s*0 12px;/s);
});

test('bulk selection can move chats to a group and the new group popover stays inside the sidebar', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await browser.request('/groups', { method: 'POST', form: { csrf, name: 'Research', created_tab: 'private', return_to: '/start' } });
  await browser.request('/groups', { method: 'POST', form: { csrf, name: 'Alpha', created_tab: 'private', return_to: '/start' } });
  const alpha = db.prepare("SELECT id FROM chat_groups WHERE name = 'Alpha'").get();
  const research = db.prepare("SELECT id FROM chat_groups WHERE name = 'Research'").get();
  assert.ok(alpha && research);
  const newChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id) },
    });
    assert.equal(res.status, 302);
    return Number(res.location.split('/').pop());
  };
  const c1 = await newChat('Bulk group chat one');
  const c2 = await newChat('Bulk group chat two');
  const c3 = await newChat('Bulk group chat three');

  const start = await browser.request('/start');
  const actions = /<div class="chat-select-actions"[\s\S]*?<\/div>\s*<form class="chat-select-form"/.exec(start.text)[0];
  assert.match(actions, /data-chat-select-group hidden/);
  assert.match(actions, /<summary class="chat-select-group-toggle" data-chat-select-group-toggle><svg[^>]*>[\s\S]*?<\/svg><span>Add to group<\/span><\/summary>/);
  const options = [...actions.matchAll(/data-chat-select-group-id="([^"]*)"[^>]*>[\s\S]*?<span>([^<]+)<\/span>/g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(options, [
    ['', 'No group'],
    [String(alpha.id), 'Alpha'],
    [String(research.id), 'Research'],
  ], 'bulk Add to group lists No group first, then groups alphabetically');

  const moved = await browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { csrf, chat_ids: [String(c1), String(c2)], group_id: String(research.id), return_to: '/start' },
  });
  assert.equal(moved.status, 302);
  assert.equal(moved.location, '/start');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c1).group_id, research.id);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c2).group_id, research.id);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c3).group_id, null);
  const grouped = await browser.request('/start');
  const researchSection = new RegExp(`<section class="chat-group" data-group-id="${research.id}"[\\s\\S]*?</section>`).exec(grouped.text)[0];
  assert.match(researchSection, new RegExp(`data-chat-id="${c1}"`));
  assert.match(researchSection, new RegExp(`data-chat-id="${c2}"`));
  assert.doesNotMatch(researchSection, new RegExp(`data-chat-id="${c3}"`));

  const ungrouped = await browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { csrf, chat_ids: [String(c2)], group_id: '', return_to: '/start' },
  });
  assert.equal(ungrouped.status, 302);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c2).group_id, null);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c1).group_id, research.id, 'empty group_id ungroups without touching other chats');

  const badGroup = await browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { csrf, chat_ids: [String(c3)], group_id: '999999', return_to: '/start' },
  });
  assert.equal(badGroup.status, 302);
  assert.equal(badGroup.location, '/start?error=group_missing');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c3).group_id, null, 'invalid group moves nothing');

  // Owner scoping: another account cannot move our chat with their group, and we cannot use their group.
  const other = await registerUser(base, 'other');
  await other.browser.request('/groups', { method: 'POST', form: { csrf: other.csrf, name: 'Other group', created_tab: 'private', return_to: '/start' } });
  const otherGroup = db.prepare("SELECT id FROM chat_groups WHERE name = 'Other group'").get();
  const otherMove = await other.browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { csrf: other.csrf, chat_ids: [String(c3)], group_id: String(otherGroup.id), return_to: '/start' },
  });
  assert.equal(otherMove.status, 302);
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c3).group_id, null, 'foreign owner cannot move our chat');
  const crossGroup = await browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { csrf, chat_ids: [String(c3)], group_id: String(otherGroup.id), return_to: '/start' },
  });
  assert.equal(crossGroup.status, 302);
  assert.equal(crossGroup.location, '/start?error=group_missing');
  assert.equal(db.prepare('SELECT group_id FROM chats WHERE id = ?').get(c3).group_id, null, 'another account group is refused');
  const noCsrf = await browser.request('/chats/bulk-group', {
    method: 'POST',
    form: { chat_ids: [String(c3)], group_id: String(research.id) },
  });
  assert.equal(noCsrf.status, 403);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function submitChatSelectionGroup\(groupId\)/);
  assert.match(js, /form\.setAttribute\('action', '\/chats\/bulk-group'\);/);
  assert.match(js, /groupInput\.value = groupId == null \? '' : String\(groupId\);/);
  assert.match(js, /event\.target\.closest\('\[data-chat-select-group-id\]'\)/);
  assert.match(js, /var canGroup = chatSelection\.type === 'chats' && activeChatTab !== 'quick' && !hasQuickSelected;\s*groupMenu\.hidden = !canGroup;/s, 'Quick selection mode hides Add to group');
  assert.match(js, /option\.disabled = count === 0;/);
  assert.match(js, /var openMenus = document\.querySelectorAll\('details\.menu\[open\], details\.chat-row-menu\[open\]'\);\s*if \(!openMenus\.length\) return;\s*openMenus\.forEach\(function \(menu\) \{\s*menu\.removeAttribute\('open'\);\s*\}\);\s*event\._relayMenuClosed = true;/s, 'Escape closes open menus first and marks the event so selection stays');
  assert.match(js, /if \(event\._relayMenuClosed\) \{\s*event\.preventDefault\(\);\s*return;\s*\}\s*if \(chatSelection\.active\) \{\s*event\.preventDefault\(\);\s*exitChatSelection\(\);\s*resumePendingLiveRefresh\(\);\s*return;\s*\}/s, 'Escape cancels bulk selection after the popover is closed');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.new-group-menu\s*\{\s*position:\s*static;\s*flex:\s*none;\s*\}/s, 'new group panel anchors to the sidebar header, not the narrow icon');
  assert.match(css, /\.new-group-panel\s*\{\s*right:\s*8px;\s*left:\s*auto;\s*width:\s*272px;/s, 'new group panel stays 8px from the sidebar right edge');
  assert.match(css, /\.chat-select-group\s*\{[^}]*flex:\s*none;/s);
  assert.match(css, /\.chat-select-group > summary\s*\{[^}]*height:\s*34px;[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--surface\);/s);
  assert.match(css, /\.chat-select-group-panel\s*\{[^}]*left:\s*50%;[^}]*right:\s*auto;[^}]*bottom:\s*calc\(100% \+ 8px\);[^}]*transform:\s*translateX\(-50%\);/s);
});

test('mobile navigation pill setting and position are stored per account and only render when enabled', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await browser.request('/groups', { method: 'POST', form: { csrf, name: 'Research', created_tab: 'private', return_to: '/start' } });
  const newChat = async (topic) => {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id) },
    });
    assert.equal(res.status, 302);
    return Number(res.location.split('/').pop());
  };
  await newChat('Pill chat one');

  const ownerRow = () => db.prepare('SELECT mobile_nav_pill, mobile_nav_pill_x, mobile_nav_pill_y FROM owner').get();
  assert.deepEqual(ownerRow(), { mobile_nav_pill: 0, mobile_nav_pill_x: null, mobile_nav_pill_y: null }, 'pill setting and position default off');

  const offStart = await browser.request('/start');
  assert.match(offStart.text, /<div class="head-actions">/);
  assert.doesNotMatch(offStart.text, /data-mobile-nav-pill|mobile-nav-grip/);

  const settings = await browser.request('/settings');
  assert.match(settings.text, /data-mobile-nav-pill-card/);
  assert.match(settings.text, /<form method="post" action="\/settings\/mobile-nav-pill" data-mobile-nav-pill-form>/);
  assert.match(settings.text, /name="mobile_nav_pill" value="1" data-mobile-nav-pill-toggle aria-describedby="mobile-nav-pill-hint">/, 'toggle is unchecked by default');
  assert.match(settings.text, /Adds a semi-transparent, draggable pill of chat-list shortcuts[\s\S]*?Touch and hold the pill anywhere to drag it\.[\s\S]*?It applies on phones only: desktop keeps the normal top toolbar/, 'settings hint explains purpose, touch-hold dragging and phone-only behaviour');
  assert.match(settings.text, /<div class="settings-actions">[\s\S]*?<button class="pill pill-primary" type="submit" data-busy-label="Saving…">Save<\/button>[\s\S]*?<button class="pill pill-quiet" type="submit" formaction="\/settings\/mobile-nav-pill\/reset" formmethod="post" formnovalidate data-busy-label="Resetting…">Reset pill position<\/button>[\s\S]*?<\/div>/, 'Save and Reset share one consistent action row');
  assert.match(settings.text, /Reset pill position/);

  const enabled = await browser.request('/settings/mobile-nav-pill', { method: 'POST', form: { csrf, mobile_nav_pill: '1' } });
  assert.equal(enabled.status, 302);
  assert.equal(enabled.location, '/settings?changed=mobile_nav_pill');
  assert.equal(ownerRow().mobile_nav_pill, 1);
  const enabledSettings = await browser.request('/settings?changed=mobile_nav_pill');
  assert.match(enabledSettings.text, /Mobile navigation pill setting saved\./);
  assert.match(enabledSettings.text, /name="mobile_nav_pill" value="1" data-mobile-nav-pill-toggle aria-describedby="mobile-nav-pill-hint" checked>/);

  const onStart = await browser.request('/start');
  const actions = /<div class="head-actions" data-mobile-nav-pill="1" data-mobile-nav-pill-x="" data-mobile-nav-pill-y="" data-csrf="[^"]+">([\s\S]*?)<div class="search-bar-overlay"/.exec(onStart.text);
  assert.ok(actions, 'enabled pill renders attrs and controls in the head-actions toolbar');
  assert.doesNotMatch(onStart.text, /mobile-nav-grip|data-mobile-nav-grip/, 'no drag handle is rendered; the whole pill is the drag surface');
  assert.ok(actions[1].indexOf('data-action="open-sidebar-menu"') > actions[1].indexOf('data-groups-toggle-all'), 'Menu stays the last control in the pill');
  assert.match(actions[1], /data-action="open-search"[^>]*aria-label="Search chats"/);
  assert.match(actions[1], /<a class="icon-btn" href="\/new" data-new-chat-link aria-label="New chat"/);
  assert.match(actions[1], /<details class="menu new-group-menu" data-new-group-menu>[\s\S]*?<summary class="icon-btn new-group-toggle" aria-label="New group"/);
  assert.match(actions[1], /data-groups-toggle-all[^>]*aria-label="Collapse all groups"/);
  assert.match(actions[1], /data-action="open-sidebar-menu"[^>]*aria-label="Menu"/);

  const noCsrf = await browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { x: 0.2, y: 0.3 } });
  assert.equal(noCsrf.status, 403);
  assert.deepEqual(ownerRow(), { mobile_nav_pill: 1, mobile_nav_pill_x: null, mobile_nav_pill_y: null });

  const moved = await browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { csrf, x: 0.25, y: -64 } });
  assert.equal(moved.status, 200);
  assert.deepEqual(JSON.parse(moved.text), { ok: true, x: 0.25, y: -64 });
  assert.equal(ownerRow().mobile_nav_pill_x, 0.25);
  assert.equal(ownerRow().mobile_nav_pill_y, -64, 'negative y stores the bottom gap in pixels');
  const positioned = await browser.request('/start');
  assert.match(positioned.text, /data-mobile-nav-pill="1" data-mobile-nav-pill-x="0\.25" data-mobile-nav-pill-y="-64"/);

  const topAnchored = await browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { csrf, x: 0.25, y: 180 } });
  assert.equal(topAnchored.status, 200);
  assert.deepEqual(JSON.parse(topAnchored.text), { ok: true, x: 0.25, y: 180 });
  assert.equal(ownerRow().mobile_nav_pill_y, 180, 'positive y above 1 stores a top-anchored pixel offset');

  const clamped = await browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { csrf, x: 2, y: -200000 } });
  assert.equal(clamped.status, 200);
  assert.deepEqual(JSON.parse(clamped.text), { ok: true, x: 1, y: -100000 });
  assert.equal(ownerRow().mobile_nav_pill_x, 1);
  assert.equal(ownerRow().mobile_nav_pill_y, -100000);

  const invalid = await browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { csrf, x: 'nope', y: 0.5 } });
  assert.equal(invalid.status, 400);
  assert.deepEqual(JSON.parse(invalid.text), { ok: false, error: 'bad_position' });
  assert.equal(ownerRow().mobile_nav_pill_x, 1, 'invalid position leaves the saved coordinates alone');

  const reset = await browser.request('/settings/mobile-nav-pill/reset', { method: 'POST', form: { csrf } });
  assert.equal(reset.status, 302);
  assert.equal(reset.location, '/settings?changed=mobile_nav_pill_position');
  assert.deepEqual(ownerRow(), { mobile_nav_pill: 1, mobile_nav_pill_x: null, mobile_nav_pill_y: null });
  const resetSettings = await browser.request('/settings?changed=mobile_nav_pill_position');
  assert.match(resetSettings.text, /Navigation pill position reset\./);
  assert.match((await browser.request('/start')).text, /data-mobile-nav-pill="1" data-mobile-nav-pill-x="" data-mobile-nav-pill-y=""/);

  // Account scoping: the setting and position live on the signed-in owner's row.
  const other = await registerUser(base, 'other');
  const otherOff = await other.browser.request('/start');
  assert.doesNotMatch(otherOff.text, /data-mobile-nav-pill|mobile-nav-grip/, 'another account does not inherit the pill');
  const cross = await browser.request('/settings/mobile-nav-pill', { method: 'POST', form: { csrf: other.csrf } });
  assert.equal(cross.status, 403);
  assert.equal(ownerRow().mobile_nav_pill, 1);
  const otherOn = await other.browser.request('/settings/mobile-nav-pill', { method: 'POST', form: { csrf: other.csrf, mobile_nav_pill: '1' } });
  assert.equal(otherOn.status, 302);
  const otherMove = await other.browser.request('/settings/mobile-nav-pill/position', { method: 'POST', json: { csrf: other.csrf, x: 0.5, y: -24 } });
  assert.equal(otherMove.status, 200);
  assert.equal(ownerRow().mobile_nav_pill_x, null, 'other account position does not touch ours');
  const otherRows = db.prepare('SELECT mobile_nav_pill, mobile_nav_pill_x, mobile_nav_pill_y FROM owner ORDER BY id').all();
  assert.deepEqual(otherRows.map((row) => [row.mobile_nav_pill, row.mobile_nav_pill_x, row.mobile_nav_pill_y]), [
    [1, null, null],
    [1, 0.5, -24],
  ]);

  const disabled = await browser.request('/settings/mobile-nav-pill', { method: 'POST', form: { csrf } });
  assert.equal(disabled.status, 302);
  assert.equal(disabled.location, '/settings?changed=mobile_nav_pill');
  assert.equal(ownerRow().mobile_nav_pill, 0);
  const offAgain = await browser.request('/start');
  assert.match(offAgain.text, /<div class="head-actions">/);
  assert.doesNotMatch(offAgain.text, /data-mobile-nav-pill|mobile-nav-grip/, 'disabling returns the toolbar to a plain top row');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupMobileNavPill\(\)/);
  assert.match(js, /function syncMobileNavPill\(\)/);
  assert.match(js, /function positionMobileNavNewGroupPanel\(\)/);
  assert.match(js, /document\.body\.classList\.add\('mobile-nav-pill-active'\)/);
  assert.match(js, /var active = isPhoneViewport\(\) && document\.body\.classList\.contains\('view-list'\);/);
  assert.match(js, /var MOBILE_NAV_PILL_HOLD_MS = 350;/);
  assert.match(js, /var MOBILE_NAV_PILL_MOVE_TOLERANCE = 8;/);
  assert.match(js, /function beginMobileNavPillDrag\(press\) \{[\s\S]*?press\.pill\.setPointerCapture\(press\.id\);/);
  assert.match(js, /pill\.addEventListener\('pointerdown', function \(event\) \{[\s\S]*?event\.target\.closest\('\[data-new-group-panel\]'\)[\s\S]*?press\.timer = window\.setTimeout\(function \(\) \{\s*beginMobileNavPillDrag\(press\);\s*\}, MOBILE_NAV_PILL_HOLD_MS\);/);
  assert.match(js, /document\.addEventListener\('pointermove', onMobileNavPillPointerMove, \{ passive: false \}\);/);
  assert.match(js, /document\.addEventListener\('pointerup', finishMobileNavPillPress\);/);
  assert.match(js, /document\.addEventListener\('pointercancel', finishMobileNavPillPress\);/);
  assert.match(js, /if \(Math\.abs\(dx\) \+ Math\.abs\(dy\) > MOBILE_NAV_PILL_MOVE_TOLERANCE\) cancelMobileNavPillPress\(false\);/);
  assert.match(js, /setMobileNavPillCoords\(press\.pill, press\.x, press\.y\);/);
  assert.match(js, /mobileNavPillSuppressClickUntil = performance\.now\(\) \+ 500;/);
  assert.match(js, /if \(performance\.now\(\) >= mobileNavPillSuppressClickUntil\) return;\s*mobileNavPillSuppressClickUntil = 0;\s*event\.preventDefault\(\);\s*event\.stopPropagation\(\);\s*event\.stopImmediatePropagation\(\);/s);
  assert.match(js, /pill\.addEventListener\('contextmenu', function \(event\) \{[\s\S]*?event\.preventDefault\(\);/);
  assert.match(js, /pill\.addEventListener\('dragstart', function \(event\) \{[\s\S]*?event\.preventDefault\(\);/);
  assert.match(js, /pill\.style\.transform = 'translate3d\(' \+ Math\.round\(x \* 100\) \/ 100 \+ 'px, ' \+ Math\.round\(y \* 100\) \/ 100 \+ 'px, 0\)';/);
  assert.match(js, /fetch\('\/settings\/mobile-nav-pill\/position', \{[\s\S]*?body: JSON\.stringify\(\{ csrf: csrf, x: normX, y: storedY \}\),/);
  assert.match(js, /function readMobileNavPillData\(pill\) \{[\s\S]*?if \(y < 0\) return \{ x: x, bottomGap: Math\.min\(100000, -y\), legacy: false \};[\s\S]*?if \(y > 1\) return \{ x: x, top: Math\.min\(100000, y\), legacy: false \};[\s\S]*?return \{ x: x, legacyY: clampMobileNavPillNumber\(y, 0, 1\), legacy: true \};/, 'pill y stores bottom-anchored gaps as negatives, top offsets above 1, and keeps legacy 0–1 data readable');
  assert.match(js, /if \(saved\.bottomGap !== undefined\) savedY = bounds\.vh - bounds\.height - saved\.bottomGap;\s*else if \(saved\.top !== undefined\) savedY = saved\.top;\s*else savedY = bounds\.topMargin \+ saved\.legacyY \* \(bounds\.maxY - bounds\.topMargin\);/, 'saved pill position is resolved against the current viewport without rescaling bottom/top anchors');
  assert.match(js, /function mobileNavPillBounds\(pill\) \{[\s\S]*?var topMargin = margin \+ mobileNavPillSafeTop\(\);[\s\S]*?topMargin: topMargin,/, 'pill bounds keep clear of the top safe area');
  assert.match(js, /function mobileNavPillSafeInset\(edge\) \{[\s\S]*?env\(safe-area-inset-' \+ edge \+ ',0px\)/, 'pill measures top and bottom safe-area insets');
  assert.match(js, /function mobileNavPillStorageY\(y, bounds\) \{[\s\S]*?var bottomAnchored = clampedY \+ bounds\.height \/ 2 > bounds\.vh \/ 2;[\s\S]*?var bottomGap = Math\.max\(bounds\.margin, bounds\.vh - \(clampedY \+ bounds\.height\)\);\s*return -Math\.round\(bottomGap \* 100\) \/ 100;/, 'pill in the lower half is stored as a pixel gap from the bottom edge');
  assert.match(js, /if \(coords\.upgradeLegacy\) saveMobileNavPillPosition\(pill, coords\.x, coords\.y\);/, 'legacy normalized pill positions auto-upgrade once on open');
  assert.match(js, /document\.body\.classList\.toggle\('sidebar-search-open', isOpen\);/);
  assert.match(js, /document\.body\.className = 'view-list';\s*syncMobileNavPill\(\);/);
  assert.match(js, /setupMobileNavPill\(\);/g);
  assert.match(js, /syncMobileNavPill\(\);\s*\n\s*if \(typeof window\.relayLocalizeTimes === 'function'\)/, 'initMainDom clears or restores the pill when the view changes');
  assert.match(js, /positionMobileNavNewGroupPanel\(\);/);
  assert.match(js, /var vv = window\.visualViewport;\s*var vw = vv \? vv\.width : window\.innerWidth;\s*var vh = vv \? vv\.height : window\.innerHeight;\s*var vLeft = vv \? vv\.offsetLeft : 0;\s*var vTop = vv \? vv\.offsetTop : 0;/, 'new group panel positions against the visible viewport, above the keyboard');
  assert.match(js, /else if \(belowTop >= vTop \+ margin && belowTop \+ panelHeight <= vTop \+ vh - margin\) top = belowTop;/, 'below-placement also checks the visible viewport top edge');
  assert.match(js, /var left = Math\.max\(vLeft \+ margin, Math\.min\(vLeft \+ vw - panelWidth - margin, desiredLeft\)\);/, 'panel clamps to the visual viewport horizontally');
  assert.match(js, /window\.visualViewport\.addEventListener\('resize', positionMobileNavNewGroupPanel\);/);
  assert.match(js, /window\.visualViewport\.addEventListener\('scroll', positionMobileNavNewGroupPanel\);/);
  assert.match(js, /function setupOptimisticSend\(\)/, 'optimistic sending bubble exists');
  assert.match(js, /card\.className = 'msg is-mine is-sending';/, 'optimistic bubble reuses message styles');
  assert.match(js, /label\.textContent = 'Sending\\u2026';/);
  assert.match(js, /head\.className = 'msg-head';/, 'optimistic bubble carries the message header');
  assert.match(js, /quote\.className = 'msg-reply-quote';/, 'optimistic bubble carries the reply quote');
  assert.match(js, /cloneNode\(true\)/, 'optimistic bubble clones the action icons');

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.mobile-nav-grip/, 'grip styles are gone');
  assert.match(css, /body\.mobile-nav-pill-active \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\],\s*\.nav-snapshot\.sidebar \.head-actions\[data-mobile-nav-pill="1"\]\s*\{[^}]*position:\s*fixed;[^}]*border-radius:\s*999px;[^}]*background:\s*color-mix\(in srgb, var\(--surface\) 52%, transparent\);[^}]*backdrop-filter:\s*blur\(18px\) saturate\(1\.35\);[^}]*transform:\s*translate3d\(var\(--mobile-nav-pill-x, 0px\), var\(--mobile-nav-pill-y, 0px\), 0\);[^}]*touch-action:\s*none;[^}]*user-select:\s*none;[^}]*webkit-touch-callout:\s*none;/s, 'pill reuses head-actions as a fixed translucent touch-hold draggable surface');
  assert.match(css, /body\.mobile-nav-pill-active \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\] \.new-group-panel,[\s\S]*?user-select:\s*text;[^}]*webkit-touch-callout:\s*default;/s, 'new group panel keeps text selection usable inside the pill');
  assert.match(css, /body\.mobile-nav-pill-active\.chat-selection-mode \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\],\s*body\.mobile-nav-pill-active\.sidebar-menu-open \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\],\s*body\.mobile-nav-pill-active\.sidebar-search-open \.sidebar-head \.head-actions\[data-mobile-nav-pill="1"\]\s*\{[^}]*visibility:\s*hidden;/s);
  assert.doesNotMatch(css, /body\.mobile-nav-pill-active \.sidebar\s*\{[^}]*padding-bottom/, 'pill leaves the agent status strip at the bottom without a blank gap below it');
  assert.match(js, /function mobileNavPillDefaultY\(bounds\)\s*\{[\s\S]*?stripTop - 12 - bounds\.height[\s\S]*?\}/s, 'default pill position sits 12px above the agent status strip');
  assert.match(css, /padding:\s*4px 6px;/, 'pill padding is symmetric without a grip');
  assert.match(css, /@media \(max-width: 720px\) and \(prefers-reduced-transparency: reduce\)\s*\{[\s\S]*?backdrop-filter:\s*none;/);
});

test('sidebar row menus layer above the mobile pill, flip by measured height, and scroll when space is short', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(css, /\.chat-row-popover \{[^}]*z-index:\s*60;[^}]*overscroll-behavior:\s*contain;[^}]*\}/s, 'row popovers stay above the pill and contain their own scroll');
  assert.match(css, /\.menu-panel \{[^}]*z-index:\s*60;[^}]*\}/s, 'shared menu panels stay above the pill and below modals');
  assert.match(js, /function positionRowMenu\(menu\) \{[\s\S]*?popover\.style\.removeProperty\('max-height'\);[\s\S]*?var menuHeight = popover\.offsetHeight;[\s\S]*?var spaceBelow = Math\.max\(0, listRect\.bottom - rowRect\.bottom \+ 2\);[\s\S]*?var spaceAbove = Math\.max\(0, rowRect\.top - listRect\.top \+ 2\);[\s\S]*?var opensUp = spaceBelow < menuHeight && spaceAbove > spaceBelow;[\s\S]*?menu\.classList\.toggle\('opens-up', opensUp\);[\s\S]*?var available = Math\.floor\(opensUp \? spaceAbove : spaceBelow\);[\s\S]*?popover\.style\.maxHeight = Math\.max\(0, available\) \+ 'px';[\s\S]*?popover\.style\.overflowY = 'auto';/s, 'row menus flip using their measured height and cap/scroll to the available list space');
  assert.doesNotMatch(js, /spaceBelow < 168/, 'removed the undersized fixed flip threshold');
  assert.match(js, /if \(target\.matches\('\.chat-move-menu'\)\) \{\s*var parent = target\.closest\('details\.chat-row-menu'\);\s*if \(parent && parent\.open\) positionRowMenu\(parent\);/s, 'expanding or collapsing Move to group repositions the parent menu');
  assert.match(js, /document\.addEventListener\(\s*'scroll',[\s\S]*?target\.closest\('\.chat-row-popover'\)[\s\S]*?positionOpenRowMenus\(\);/s, 'scrolling the chat list repositions open menus without fighting menu-internal scrolling');
  assert.match(js, /window\.addEventListener\('resize', positionOpenRowMenus\);/);
});

test('release metadata stays in sync across package files, changelog and README', () => {
  const pkg = require('./package.json');
  const lock = JSON.parse(fs.readFileSync(path.join(__dirname, 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, pkg.version, 'package-lock top-level version matches package.json');
  assert.equal(lock.packages[''].version, pkg.version, 'package-lock root package version matches package.json');
  const changelog = fs.readFileSync(path.join(__dirname, 'CHANGELOG.md'), 'utf8');
  const changelogFirst = /^## (\d+\.\d+\.\d+) — /m.exec(changelog);
  assert.ok(changelogFirst, 'CHANGELOG has a dated release heading');
  assert.equal(changelogFirst[1], pkg.version, 'newest CHANGELOG entry matches package.json version');
  const readme = fs.readFileSync(path.join(__dirname, 'README.md'), 'utf8');
  const whatsNewStart = readme.indexOf("## What's New");
  assert.ok(whatsNewStart >= 0, 'README has a What\'s New section');
  const whatsNewEnd = readme.indexOf('\n## ', whatsNewStart + 1);
  const whatsNew = readme.slice(whatsNewStart, whatsNewEnd === -1 ? undefined : whatsNewEnd);
  const readmeFirst = /^- \*\*(\d+\.\d+\.\d+)\*\* — /m.exec(whatsNew);
  assert.ok(readmeFirst, 'README What\'s New has a release bullet');
  assert.equal(readmeFirst[1], pkg.version, 'newest README What\'s New bullet matches package.json version');
});

test('swiping right closes the phone sidebar menu and lets it slide out', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /function setupSidebarMenuSwipe\(\)/);
  const swipeFn = js.slice(js.indexOf('function setupSidebarMenuSwipe()'), js.indexOf('function setupSearch()', js.indexOf('function setupSidebarMenuSwipe()')));
  assert.match(swipeFn, /if \(event\.pointerType === 'mouse' \|\| !sidebarMenuOpen\(\)\)/);
  assert.match(swipeFn, /event\.target\.closest\('\[data-sidebar-menu\]'\)/);
  assert.match(swipeFn, /if \(Math\.abs\(dy\) > 12 && Math\.abs\(dy\) >= Math\.abs\(dx\)\) swipe = null;/);
  assert.match(swipeFn, /if \(dx < SWIPE_THRESHOLD \|\| dx <= Math\.abs\(dy\) \* 1\.2\) return;/);
  assert.match(swipeFn, /suppressClickUntil = performance\.now\(\) \+ 500;/);
  assert.match(swipeFn, /closeSidebarMenu\(false\);/);
  assert.match(swipeFn, /pointercancel[\s\S]*?swipe = null/);
  assert.match(swipeFn, /event\.preventDefault\(\);\s*event\.stopPropagation\(\);/);
  assert.match(js, /setupSidebarMenu\(\);\s*setupSidebarMenuSwipe\(\);/);
  assert.match(css, /\.sidebar-menu-view\s*\{[^}]*touch-action:\s*pan-y;[^}]*transition:\s*clip-path 0\.22s ease/s, 'menu view keeps vertical scroll and horizontal swipe pointer events');
  assert.match(css, /\.sidebar-menu-body\s*\{[^}]*touch-action:\s*pan-y;[^}]*\}/s, 'menu scroll body must declare pan-y so horizontal swipes are not cancelled');
});

test('multipart chat creation keeps every selected participant, and chat settings keeps two of three', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  await makeKey(browser, csrf, 'Sesame');

  const form = new FormData();
  form.append('csrf', csrf);
  form.append('topic', 'Turn-based debate from multipart');
  form.append('mode', 'turn');
  form.append('participants_submitted', '1');
  form.append('participants', String(muse.id));
  form.append('participants', String(instinct.id));
  form.append('who_starts', String(muse.id));
  const created = await browser.request('/chats', { method: 'POST', formData: form });
  assert.equal(created.status, 302, 'two selected participants create a turn-based chat through multipart');
  assert.match(created.location, /^\/chats\/\d+$/);
  const chatId = Number(created.location.split('/').pop());
  const chat = db.prepare('SELECT mode, current_turn_key_id FROM chats WHERE id = ?').get(chatId);
  assert.equal(chat.mode, 'turn');
  assert.equal(chat.current_turn_key_id, muse.id);
  const participants = db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId).map((row) => row.key_id);
  assert.deepEqual(participants, [muse.id, instinct.id], 'both checked participants are stored, and the unchecked third key is not');
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /Turn-based debate from multipart/);

  const changed = await browser.request(`/chats/${chatId}/settings`, {
    method: 'POST',
    form: {
      csrf,
      mode: 'turn',
      participants_submitted: '1',
      participants: [String(instinct.id), String(muse.id)],
    },
  });
  assert.equal(changed.status, 302);
  assert.equal(changed.location, `/chats/${chatId}/settings?notice=saved`);
  const afterSettings = db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ? ORDER BY key_id').all(chatId).map((row) => row.key_id);
  assert.deepEqual(afterSettings, [muse.id, instinct.id], 'chat settings urlencoded repeated participants also keep both selections');
});

test('live endpoint reports the read boundary before marking a chat read', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Live unread boundary', mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  await browser.request(`/chats/${chatId}`);
  const ownerMsgId = db.prepare('SELECT id FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId).id;
  assert.equal(db.prepare('SELECT owner_last_read_message_id AS id FROM chats WHERE id = ?').get(chatId).id, ownerMsgId);
  const reply = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Live unread boundary', body: 'Unread reply for the live boundary.' }),
  });
  assert.equal(reply.status, 201);
  const replyId = (await reply.json()).message.id;
  const live = await browser.request(`/chats/${chatId}/live`, { headers: { Accept: 'application/json' } });
  assert.equal(live.status, 200);
  const data = JSON.parse(live.text);
  assert.equal(data.ok, true);
  assert.equal(data.unreadAfterId, ownerMsgId, 'live response carries the boundary from before markChatRead');
  assert.doesNotMatch(data.mainHtml, /data-unread-message/, 'fresh live render is already marked read');
  assert.equal(db.prepare('SELECT owner_last_read_message_id AS id FROM chats WHERE id = ?').get(chatId).id, replyId);
  const liveAgain = await browser.request(`/chats/${chatId}/live`, { headers: { Accept: 'application/json' } });
  assert.equal(JSON.parse(liveAgain.text).unreadAfterId, replyId, 'second live poll has no unread window');
  assert.match(
    fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8'),
    /processLiveUnreadHighlights\(chatId, data\.unreadAfterId, \{/,
    'client consumes the live read boundary',
  );
});

test('optimistic preview, unread highlight state, and multipart field handling are guarded', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const attachments = fs.readFileSync(path.join(__dirname, 'attachments.js'), 'utf8');

  // Multipart repeated fields become arrays, not last-one-wins.
  assert.match(attachments, /const value = data\.toString\('utf8'\);\s*if \(!Object\.prototype\.hasOwnProperty\.call\(fields, cd\.name\)\) \{\s*fields\[cd\.name\] = value;\s*\} else if \(Array\.isArray\(fields\[cd\.name\]\)\) \{\s*fields\[cd\.name\]\.push\(value\);\s*\} else \{\s*fields\[cd\.name\] = \[fields\[cd\.name\], value\];\s*\}/);

  // Optimistic preview: sanitized actions, markdown preview parity, attachment chip, cleanup, live-refresh guard.
  assert.match(js, /function optimisticActionRow\(thread\)/);
  assert.match(js, /actions\.querySelectorAll\('\[data-delete-confirm\], \[data-copy-message\], input, textarea, select, \.msg-react-panel'\)\.forEach\(function \(node\) \{\s*node\.remove\(\);/);
  assert.match(js, /actions\.setAttribute\('aria-hidden', 'true'\);\s*actions\.setAttribute\('inert', ''\);/);
  assert.match(js, /if \(name\.indexOf\('data-'\) === 0 \|\| name === 'id' \|\| name === 'for' \|\| name === 'href' \|\| name === 'action' \|\| name === 'name' \|\| name === 'value' \|\| name === 'type'\) \{\s*node\.removeAttribute\(attr\.name\);/);
  assert.match(js, /function optimisticRenderBodyHtml\(text, mentionNames\)/);
  assert.match(js, /body\.innerHTML = optimisticRenderBodyHtml\(bodyText, optimisticMentionNames\(form\)\);/);
  assert.match(js, /function optimisticAttachmentChip\(form, thread\)/);
  assert.match(js, /status\.setAttribute\('data-optimistic-hidden', '1'\);/);
  assert.match(js, /function clearOptimisticPreview\(form, restorePending\)/);
  assert.match(js, /if \(isComposerForm\) \{\s*var composerForm = document\.querySelector\('\.composer-row'\);\s*if \(composerForm\) \{\s*releaseFormAfterSend\(composerForm\);\s*if \(!failed\) \{\s*clearOptimisticPreview\(composerForm, false\);/s);
  assert.match(js, /clearOptimisticPreview\(composerForm, true\);/);
  assert.match(js, /form\.setAttribute\('data-submitting', '1'\);/);
  assert.match(js, /if \(document\.querySelector\('\[data-optimistic-message\], form\[data-submitting="1"\]'\)\) return false;/);
  assert.match(js, /if \(document\.querySelector\('\[data-optimistic-message\]'\)\) \{\s*liveState\.pending = true;\s*return;\s*\}/);
  assert.match(js, /var overflows = body\.scrollHeight > body\.clientHeight \+ 1;/);
  assert.match(js, /toggle\.textContent = 'See less';/);
  assert.match(views, /<input type="hidden" data-owner-name value="\$\{esc\(ownerName\)\}">/);
  assert.match(css, /\.msg\.is-sending \.msg-head-actions,\s*\.msg\.is-sending \.msg-reply-quote\s*\{\s*pointer-events:\s*none;\s*\}/s);
  assert.match(js, /var state = document\.createElement\('span'\);\s*state\.className = 'msg-sending-state';\s*var loader = document\.createElement\('span'\);\s*loader\.className = 'line-loader';/);
  assert.match(css, /\.msg-sending-state \.line-loader\s*\{\s*width:\s*14px;\s*\}/);
  assert.match(css, /\.msg-sending-state\s*\{[^}]*display:\s*inline-flex;[^}]*align-self:\s*center;[^}]*line-height:\s*1\.5;/s, 'inline sending state matches the time meta height on phone');

  // Unread highlight state machine: per-chat shown set, visible pending queue, away return, markup replay, dedupe.
  assert.match(js, /var unreadShownByChat = \{\};/);
  assert.match(js, /function startUnreadHighlightBatch\(chatId, ids, startedAt\)/);
  assert.match(js, /if \(!key \|\| shown\.has\(key\) \|\| fresh\.indexOf\(key\) !== -1\) return;/);
  assert.match(js, /function queueUnreadHighlight\(chatId, ids\)/);
  assert.match(js, /function flushPendingUnreadHighlights\(\)/);
  assert.match(js, /function isUnreadMessageVisible\(node, thread\)/);
  assert.match(js, /if \(options\.opening\) \{\s*var openingKey = String\(chatId\);\s*if \(!unreadOpeningSeenByChat\[openingKey\] && !readingLockForChat\(openingKey\)\) \{\s*positionUnreadOpening\(thread, chatId, \{ ids: ids, earlier: false \}\);\s*\} else \{\s*delete unreadPendingOpeningByChat\[openingKey\];\s*\}\s*queueUnreadHighlight\(chatId, ids\);\s*return;\s*\}\s*if \(options\.away \|\| !unreadPageFocused \|\| document\.hidden \|\| unreadAwayChatId === String\(chatId\)\) \{\s*queueUnreadHighlight\(chatId, ids\);\s*return;\s*\}\s*if \(options\.wasNearBottom\) return;\s*queueUnreadHighlight\(chatId, ids\);/s);
  assert.match(js, /function setupUnreadHighlightTracking\(\)/);
  assert.match(js, /window\.addEventListener\('blur', function \(\) \{\s*unreadPageFocused = false;\s*var chatId = currentMainChatId\(\);\s*if \(chatId\) unreadAwayChatId = chatId;/s);
  assert.match(js, /document\.addEventListener\('visibilitychange', function \(\) \{\s*if \(document\.hidden\) \{\s*var chatId = currentMainChatId\(\);\s*if \(chatId\) unreadAwayChatId = chatId;/s);
  assert.match(js, /if \(main\) \{\s*pruneUnreadAnchorOnLeave\(main\.getAttribute\('data-chat-id'\) \|\| ''\);\s*main\.remove\(\);\s*\}\s*clearUnreadHighlightSession\(\);/s);
  assert.match(js, /if \(unreadActionMatch && unreadActionValue === '1' && !failed\) \{\s*var unreadChatKey = unreadActionMatch\[1\];\s*delete unreadShownByChat\[unreadChatKey\];\s*delete unreadPendingByChat\[unreadChatKey\];\s*delete unreadOpeningSeenByChat\[unreadChatKey\];\s*delete unreadPendingOpeningByChat\[unreadChatKey\];/s);
  assert.match(js, /liveOpeningChat = true;/);
  assert.match(js, /var liveAway = unreadAwayChatId === liveChatKey \|\| !unreadPageFocused \|\| document\.hidden;/);
  assert.match(js, /if \(options\.opening\)[\s\S]*?if \(options\.wasNearBottom\) return;/);
  assert.match(css, /\.msg\.is-unread-highlight::before/);
});

test('version endpoint, live response version, and async app-update prompt are wired', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const pkg = require('./package.json');
  const version = await browser.request('/api/version');
  assert.equal(version.status, 200);
  assert.match(version.headers.get('cache-control') || '', /no-store/);
  assert.equal(version.headers.get('x-relay-version'), pkg.version);
  assert.deepEqual(JSON.parse(version.text), { version: pkg.version });

  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Update prompt room', mode: 'free', participants_submitted: '1', participants: [String(muse.id)], who_starts: String(muse.id) },
  });
  const chatId = Number(created.location.split('/').pop());
  const live = await browser.request(`/chats/${chatId}/live`, { headers: { Accept: 'application/json' } });
  assert.equal(JSON.parse(live.text).version, pkg.version);
  const sidebar = await browser.request(`/api/owner/sidebar?return_to=%2Fstart`);
  assert.equal(sidebar.headers.get('x-relay-version'), pkg.version);

  const page = await browser.request('/start');
  assert.match(page.text, /data-update-modal hidden/);
  assert.match(page.text, /<h2 id="update-title">Relay updated<\/h2>/);
  assert.match(page.text, /A new version of Relay is ready\. Reload to load the latest features and fixes\./);
  assert.match(page.text, /data-update-later>Later<\/button>/);
  assert.match(page.text, /data-update-reload data-busy-label="Reloading…">Reload now<\/button>/);
  assert.match(page.text, /data-update-reload-hint hidden>Reload is taking too long\. Tap <strong>Reload now<\/strong> again, or close and reopen Relay\.<\/p>/);
  assert.match(page.text, /class="pill pill-primary update-ready-pill" data-update-ready data-busy-label="Reloading…" hidden>Update ready — Reload<\/button>/);
  const layoutMeta = /<meta name="relay-asset-version" content="([^"]+)">/.exec(page.text);
  assert.ok(layoutMeta && decodeURIComponent(layoutMeta[1]) === pkg.version);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function checkServerVersion\(\)/);
  assert.match(js, /fetch\('\/api\/version', \{ credentials: 'same-origin', cache: 'no-store'/);
  assert.match(js, /function handleServerVersion\(version\)/);
  assert.match(js, /function showUpdatePrompt\(version\)/);
  assert.match(js, /function dismissUpdatePrompt\(\)/);
  assert.match(js, /function hardReloadApp\(\)/);
  const hardReload = /function hardReloadApp\(\) \{([\s\S]*?)\n  \}/.exec(js);
  assert.ok(hardReload, 'hardReloadApp body found');
  assert.match(hardReload[1], /navigator\.serviceWorker\s*\.register\('\/sw\.js\?v=' \+ encodeURIComponent\(version\), \{ scope: '\/', updateViaCache: 'none' \}\)/);
  assert.match(hardReload[1], /next\.searchParams\.set\('_relay_reload', String\(Date\.now\(\)\)\);/);
  assert.match(hardReload[1], /window\.location\.replace\(target\);/);
  assert.doesNotMatch(hardReload[1], /controllerchange|window\.location\.reload\(/, 'update reload does not wait on service-worker controllerchange or call reload()');
  assert.match(js, /var UPDATE_RELOAD_WATCHDOG_MS = 5000;/);
  assert.match(js, /function clearReloadParamFromUrl\(\)/);
  assert.match(js, /clearReloadParamFromUrl\(\);\s*var notificationEntry = clearNotificationParamFromUrl\(\);\s*if \(notificationEntry\) \{[\s\S]*?\}\s*loadPaneCache\(\);/);
  assert.match(js, /function resetUpdateReloadState\(\)/);
  assert.match(js, /resetUpdateReloadState\(\);/);
  const resetReload = /function resetUpdateReloadState\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(resetReload, /ready\.disabled = false;\s*clearButtonBusy\(ready\);/);
  assert.match(hardReload[1], /ready\.disabled = true;\s*markButtonBusy\(ready\);/);
  assert.match(js, /data-update-reload-hint/);
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /addEventListener\('message', function \(event\) \{\s*if \(event\.data && event\.data\.type === 'SKIP_WAITING'\) \{\s*self\.skipWaiting\(\);\s*\}\s*\}\);/s, 'service worker handles SKIP_WAITING messages');
  assert.match(js, /function setupUpdatePrompt\(\)/);
  assert.match(js, /setupShortcuts\(\);\s*setupUpdatePrompt\(\);/);
  assert.match(js, /window\.addEventListener\('focus', checkServerVersion\);/);
  assert.match(js, /window\.addEventListener\('pageshow', checkServerVersion\);/);
  assert.match(js, /document\.addEventListener\('visibilitychange', function \(\) \{\s*if \(!document\.hidden\) checkServerVersion\(\);\s*\}\);/s);
  assert.match(js, /if \(payload && payload\.version && handleServerVersion\(payload\.version\)\) return;/);
  assert.match(js, /source\.addEventListener\('open', function \(\) \{[\s\S]*?checkServerVersion\(\);/);
  assert.match(js, /if \(data\.version && handleServerVersion\(data\.version\)\) return;/);
  assert.match(js, /var sideVersion = sideResponse\.headers\.get\('x-relay-version'\) \|\| '';\s*if \(sideVersion && handleServerVersion\(sideVersion\)\) return;/);
  assert.match(js, /if \(isUpdatePending\(\)\) return;/);
  assert.match(js, /if \(incomingVersion && loadedAssetVersionValue\(\) && incomingVersion !== loadedAssetVersionValue\(\)\) \{\s*handleServerVersion\(incomingVersion\);\s*window\.location\.href = finalUrl\.href;\s*return;/s);
  assert.match(js, /var docVersion = decodeAssetVersion\(docVersionMeta \? docVersionMeta\.getAttribute\('content'\) : ''\);\s*if \(docVersion && loadedAssetVersionValue\(\) && docVersion !== loadedAssetVersionValue\(\)\)/s);
  assert.match(js, /var ajaxVersion = decodeAssetVersion\(ajaxVersionMeta \? ajaxVersionMeta\.getAttribute\('content'\) : ''\);\s*if \(ajaxVersion && loadedAssetVersionValue\(\) && ajaxVersion !== loadedAssetVersionValue\(\)\)/s);
  assert.match(js, /if \(isUpdatePending\(\)\) \{\s*window\.location\.href = url\.href;\s*return true;\s*\}/s);
  assert.match(js, /if \(isUpdatePending\(\)\) \{\s*window\.location\.href = '\/start';\s*return true;\s*\}/s);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.update-ready-pill\s*\{[^}]*position:\s*fixed;[^}]*top:\s*calc\(8px \+ env\(safe-area-inset-top\)\);[^}]*z-index:\s*95;/s);
  assert.match(css, /\.update-card \.update-reload-hint\s*\{[^}]*border:\s*1px solid color-mix\(in srgb, var\(--red\) 28%, var\(--line\)\);/s);
});

test('sidebar refresh uses a header line and centered Connection problem popover everywhere', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const start = await browser.request('/start');
  assert.equal(start.status, 200);
  const barMarkup =
    /<div class="thread-incoming sidebar-sync line-loader" data-sidebar-sync hidden><span class="thread-incoming-text" data-sidebar-sync-text role="status" aria-live="polite">Updating…<\/span><\/div>/;
  assert.match(start.text, barMarkup, 'sidebar includes hidden Updating line status');
  assert.match(start.text, /<div class="app-refresh-line line-loader" data-app-refresh-line hidden><span class="sr-only" data-app-refresh-text role="status" aria-live="polite">Updating…<\/span><\/div>/, 'desktop shell-level single refresh line is rendered hidden');
  assert.doesNotMatch(start.text, /data-sidebar-sync-spinner|data-sidebar-sync-retry|data-sidebar-sync-error/, 'sidebar line has no leftover pill/spinner controls');
  const sideHead = /<header class="pane-head sidebar-head">[\s\S]*?<\/header>/.exec(start.text)[0];
  assert.match(sideHead, barMarkup, 'status line lives in the Relay sidebar header');
  assert.ok(sideHead.indexOf('data-sidebar-sync') > sideHead.indexOf('data-sidebar-search'), 'status line sits after the search overlay in sidebar head');
  assert.ok(start.text.indexOf('data-sidebar-sync') < start.text.indexOf('class="chat-tabs"'), 'status line sits above the tabs, along the Relay header border');
  assert.doesNotMatch(start.text, /<div class="chat-panels">\s*<div class="thread-incoming sidebar-sync/, 'status line is no longer inside chat-panels');

  const landing = await client(base).request('/');
  assert.doesNotMatch(landing.text, /data-sidebar-sync|sidebar-sync|data-app-refresh-line/, 'landing page has no refresh line');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /var SIDEBAR_REFRESH_TIMEOUT_MS = 10000;/);
  assert.match(js, /function sidebarSyncEl\(\)/);
  assert.match(js, /function appRefreshLineEl\(\)\s*\{\s*return document\.querySelector\('\.app > \.app-refresh-line'\);\s*\}/s);
  assert.match(js, /function setAppRefreshLine\(visible\)/);
  assert.match(js, /function appRefreshLineEl\(\)[\s\S]*?setAppRefreshLine\(true\);\s*\}\s*else\s*\{[\s\S]*?setAppRefreshLine\(false\);/);
  assert.match(js, /return sidebar\.querySelector\(':scope > \.sidebar-head > \[data-sidebar-sync\]'\);/);
  assert.match(js, /function livePath\(\) \{\s*return Boolean\(document\.querySelector\('\.app > \.sidebar'\)\);\s*\}/s, 'live refresh now runs on every app page with the sidebar');
  assert.match(js, /function runLiveRefresh\(force\)[\s\S]*?sideSyncAttempt = startSidebarSyncIndicator\(sideImmediate\);[\s\S]*?if \(chatMatch && !syncAttempt\) syncAttempt = startChatSyncIndicator\(chatMatch\[1\]\);/);
  assert.match(js, /function setSidebarSyncState\(node, state\)/);
  assert.match(js, /function startSidebarSyncIndicator\(immediate\)/);
  assert.match(js, /function finishSidebarSyncIndicator\(attempt, ok\)/);
  assert.match(js, /function cancelSidebarSyncIndicator\(attempt\)/);
  assert.match(js, /function resetSidebarSyncIndicator\(\)/);
  assert.match(js, /resetSidebarSyncIndicator\(\);\s*resetMobileChatHeaderUi\(\);/);
  assert.match(js, /resetSidebarSyncIndicator\(\);\s*var wasDrawerOpen = drawerOpen\(\);/);
  assert.match(js, /resetSidebarSyncIndicator\(\);\s*chatSyncState\.pendingChatId = chatId;/);
  assert.match(js, /function ensureSidebarSyncPopover\(\)/);
  assert.match(js, /function sidebarSyncPopoverOpen\(\)/);
  assert.match(js, /function openSidebarSyncPopover\(\)/);
  assert.match(js, /function closeSidebarSyncPopover\(restoreFocus\)/);
  assert.match(js, /function dismissSidebarSyncPopover\(restoreFocus\)/);
  assert.match(js, /backdrop\.className = 'modal-backdrop sidebar-sync-backdrop';/);
  assert.match(js, /data-sidebar-sync-popover/);
  assert.match(js, /<h2 id="sidebar-sync-title">Connection problem<\/h2>/);
  assert.match(js, /<h2 id="sidebar-sync-title">Connection problem<\/h2>/);
  assert.match(js, /Relay can\\'t connect right now\. Messages may not send until the connection is back\./);
  assert.match(js, /data-sidebar-sync-dismiss>Dismiss</);
  assert.match(js, /data-sidebar-sync-retry>Try again</);
  assert.match(js, /if \(sidebarSyncState\.failed && !sidebarSyncPopoverOpen\(\)\) \{/);
  assert.match(js, /finishSidebarSyncIndicator\(attempt, ok\)[\s\S]*?if \(ok\) closeSidebarSyncPopover\(false\);\s*else openSidebarSyncPopover\(\);/);
  assert.match(js, /if \(dismissSidebarSyncPopover\(true\)\) \{/);
  assert.match(js, /var filterWasFocused = Boolean\(oldFilter && document\.activeElement === oldFilter\)/);
  assert.match(js, /if \(searchWasOpen\) setSearchOverlay\(true, \{ focus: filterWasFocused \}\);/);
  assert.match(js, /function retrySidebarSync\(button\)/);
  assert.match(js, /if \(!row \|\| isUpdatePending\(\)\) return false;/, 'sidebar retry works on every app page');
  assert.match(js, /if \(!document\.querySelector\('\.app > \.sidebar'\)\) return false;\s*var backdrop = ensureSidebarSyncPopover\(\);/);
  assert.match(js, /event\.target\.closest\('\[data-sidebar-sync-retry\]'\)/);
  assert.match(js, /clone\.querySelector\('\[data-sidebar-sync\]'\)/, 'canonicalSidebarHtml normalizes transient sync state');
  assert.match(js, /sideResponse\.redirected && \/\\\/login/);
  assert.match(js, /sideAbort = new AbortController\(\);/);
  assert.match(js, /sideFetchOpts\.signal = sideAbort\.signal;/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.app\s*\{[^}]*position:\s*relative;[^}]*display:\s*flex;/s);
  assert.match(css, /\.app > \.app-refresh-line\s*\{\s*display:\s*none;\s*\}/);
  const desktopCss = /@media \(min-width: 721px\) \{\s*\.app > \.app-refresh-line \{([\s\S]*?)\.sidebar-head > \.sidebar-sync\s*\{\s*display:\s*none !important;\s*\}\s*\}/.exec(css);
  assert.ok(desktopCss, 'desktop media block keeps app refresh line and hides sidebar line');
  assert.match(desktopCss[1], /position:\s*absolute;[^}]*top:\s*0;[^}]*right:\s*0;[^}]*left:\s*0;[^}]*height:\s*2px;[^}]*pointer-events:\s*none;/s, 'desktop refresh line sits at the top edge, no title-bar offset');
  assert.doesNotMatch(desktopCss[0], /\.thread-head \.sync-indicator/, 'thread catch-up line stays visible on desktop at the top edge');
  assert.match(desktopCss[1], /\.app > \.app-refresh-line::after\s*\{[^}]*width:\s*20%;[^}]*animation:\s*app-refresh-line-slide 1\.05s ease-in-out infinite;/s);
  assert.match(desktopCss[1], /@keyframes app-refresh-line-slide\s*\{[^}]*translateX\(-100%\);[^}]*\}\s*100%\s*\{[^}]*translateX\(400%\);/s);
  assert.match(desktopCss[1], /@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.app > \.app-refresh-line::after\s*\{[^}]*animation:\s*none;[^}]*left:\s*35%;[^}]*width:\s*30%;/s);
  assert.match(css, /\.chat-tabs\s*\{[^}]*padding:\s*6px 10px;/s, 'tab strip padding is vertically symmetric');
  assert.match(css, /\.sidebar-head\s*\{\s*position:\s*relative;\s*\}/);
  assert.match(css, /\.thread-head \.sync-indicator,\s*\.sidebar-head > \.sidebar-sync\s*\{[^}]*bottom:\s*0;[^}]*height:\s*2px;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.sidebar-head > \.sidebar-sync \.thread-incoming-text\s*\{[^}]*clip-path:\s*inset\(50%\);/s);
  assert.doesNotMatch(css, /\.chat-panels > \.sidebar-sync/);
  assert.match(css, /\.sidebar-sync-backdrop\s*\{[^}]*z-index:\s*130;[^}]*background:\s*rgba\(44, 36, 27, 0\.24\);/s);
  assert.match(css, /\.sidebar-sync-popover\s*\{[^}]*width:\s*min\(100%, 380px\);[^}]*border-color:\s*color-mix\(in srgb, var\(--text\) 18%, var\(--line\)\);[^}]*box-shadow:\s*0 24px 60px rgba\(44, 36, 27, 0\.24\);/s);
  assert.match(css, /\.sidebar-sync-popover-icon\s*\{[^}]*background:\s*color-mix\(in srgb, var\(--red\) 12%, transparent\);[^}]*color:\s*var\(--red\);/s);
  assert.match(css, /:root\[data-theme="dark"\] \.sidebar-sync-backdrop\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.56\);/s);
  assert.match(css, /:root\[data-theme="dark"\] \.sidebar-sync-popover\s*\{[^}]*box-shadow:\s*0 24px 70px rgba\(0, 0, 0, 0\.62\);/s);
  assert.match(css, /@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\) \.sidebar-sync-backdrop\s*\{[^}]*background:\s*rgba\(0, 0, 0, 0\.56\);/s);
  assert.doesNotMatch(css, /data-sidebar-sync-error|sidebar-sync-line|\.sidebar-sync \.sync-spinner/);
});

test('composer send failures show inline feedback with draft preservation and Try again', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /function hideSendFailure\(\)/);
  assert.match(js, /function showSendFailure\(form\)/);
  assert.match(js, /text\.textContent = "Couldn't send\. Check your connection and try again\.";/);
  assert.match(js, /button\.textContent = 'Try again';/);
  assert.match(js, /banner\.setAttribute\('data-send-error', ''\);/);
  assert.match(js, /banner\.setAttribute\('role', 'alert'\);/);
  assert.match(js, /button\.addEventListener\('click', function \(\) \{[\s\S]*?if \(typeof targetForm\.requestSubmit === 'function'\) targetForm\.requestSubmit\(\);/);
  const submitAjax = /async function submitFormAjax\(form, url, submitter\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(submitAjax, /if \(isComposerForm \|\| isPasteForm\) hideSendFailure\(\);/);
  assert.match(submitAjax, /if \(isComposerForm \|\| isPasteForm\) \{\s*showSendFailure\(form\);\s*return;\s*\}/s, 'offline message send shows inline error instead of native form fallback');
  assert.ok(submitAjax.indexOf('showSendFailure(form)') < submitAjax.indexOf('HTMLFormElement.prototype.submit.call(form)'));
  assert.match(css, /\.composer \.send-error\s*\{[^}]*display:\s*flex;[^}]*border-color:\s*color-mix\(in srgb, var\(--red\) 30%, var\(--line\)\);/s);
  assert.match(css, /\.composer \.send-error \.send-retry\s*\{[^}]*height:\s*30px;/s);
});


test('sends use keepalive/beacon, pending markers, reconciliation and optimistic reply clearing', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const submit = /async function submitFormAjax\(form, url, submitter\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(submit, /keepalive: true/, 'small form posts use fetch keepalive');
  assert.match(submit, /reconcilePendingRecord\(pendingRecord/, 'uncertain/cancelled sends reconcile by token instead of restoring the draft');
  assert.match(js, /function queuePendingBeacon\(\) \{[\s\S]*?navigator\.sendBeacon\(bodyInfo\.url, payload\)/s, 'pending sends queue a same-token sendBeacon fallback on pagehide/hidden');
  assert.match(js, /relay-pending-sends:/);
  assert.match(js, /function reconcilePendingRecord\(record, form\)/);
  assert.match(js, /\/api\/send-status\?kind=/);
  assert.match(js, /function updatePendingSendDraft\(event\) \{[\s\S]*?form\.getAttribute\('data-submitting'\) === '1'\) return;/s, 'typing after Send does not overwrite the pending sent body');
  assert.match(js, /function clearSentDraftIfUnchanged\(form, record\)/);
  const runResume = /function runResumeRefresh\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(runResume, /if \(activeFormSubmission\(\)\) \{\s*liveState\.pending = true;\s*schedulePendingSendReconcile\(0\);\s*return;\s*\}/s, 'resume/focus never cancels an active send');
  assert.doesNotMatch(submit, /liveState\.loading = true/, 'send does not share live refresh loading cancellation');
  assert.match(submit, /activeReply = null;\s*syncReplyBar\(\);/, 'reply bar clears optimistically once the form body is captured');
  assert.match(js, /function restoreReplySnapshot\(snapshot, chatId\)/);
  assert.match(js, /function applySentReconciliation\(record, data, form\)/);
  const pasteSync = /function syncPasteForm\(oldPaste, newPaste\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(pasteSync, /\['csrf', 'client_token'\]\.forEach/, 'paste token rotates after a successful response');
});


test('notification entry carries message id and highlights the new message once', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(app, /url: `\/chats\/\$\{chatId\}\?notify=\$\{result\.message\.id\}`/);
  assert.match(app, /url: `\/chats\/\$\{chatId\}\?notify=\$\{result\.messageId\}`/);
  assert.match(sw, /data: \{ url: url, chatId: data\.chatId \?\? null, messageId: data\.messageId \?\? null \}/);
  assert.match(sw, /var openMessage = \{ type: 'relay-push', url: url, chatId: chatId, messageId: messageId, open: true \};/);
  assert.match(sw, /if \(clientUrl\.pathname === target\.pathname && !clientUrl\.search\) return;/);
  assert.match(js, /function notificationMessageFromUrl\(rawUrl\)/);
  assert.match(js, /function clearNotificationParamFromUrl\(\)/);
  assert.match(js, /url\.searchParams\.delete\('notify'\);/);
  assert.match(js, /function applyNotificationEntryFallback\(\)/);
  assert.match(js, /applyNotificationEntryFallback\(\);/);
  assert.match(js, /function handlePushOpen\(data\)/);
  assert.match(js, /if \(data\.open\) handlePushOpen\(data\);/);
  assert.match(js, /function highlightPushMessageIfNeeded\(chatId, messageId\) \{[\s\S]*?node\.classList\.contains\('is-mine'\) \|\| node\.classList\.contains\('is-deleted'\)\) return false;[\s\S]*?if \(shown\.has\(String\(messageId\)\)\) return false;[\s\S]*?startUnreadHighlightBatch\(chatId, \[String\(messageId\)\]\);/s, 'notification fallback skips own/deleted/already-shown messages and uses the same highlight batch');
  const liveUnread = /function processLiveUnreadHighlights\(chatId, unreadAfterId, options\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(liveUnread, /var pushEntry = pendingPushOpen && String\(pendingPushOpen\.chatId\) === String\(chatId\) \? pendingPushOpen : null;/);
  assert.match(liveUnread, /if \(options\.opening \|\| pushEntry\)|if \(pushEntry\)/);
  assert.ok(liveUnread.indexOf('pushEntry') < liveUnread.indexOf('options.wasNearBottom'), 'notification open highlights even when the thread was near the bottom');
  const domReady = /document\.addEventListener\('DOMContentLoaded', function \(\) \{([\s\S]*?)\n  \}\);/s.exec(js)[1];
  assert.match(domReady, /var notificationEntry = clearNotificationParamFromUrl\(\);/);
  assert.match(domReady, /pendingPushOpen = \{\s*chatId: String\(notificationEntry\.chatId\),\s*messageId: notificationEntry\.messageId \|\| '',\s*fromUrl: true,/s);
});


test('message send glide uses a 260ms composer-to-bubble morph on desktop and phone with safe fallbacks', async (t) => {
  const { base } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', { method: 'POST', form: { csrf, topic: 'Glide token room', mode: 'free', who_starts: String(muse.id) } });
  const chatId = Number(created.location.split('/').pop());
  const posted = await browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: { csrf, body: 'Own glide message', client_token: 'glide-owner-token', reply_to_message_id: '' } });
  assert.equal(posted.status, 302);
  const thread = await browser.request(`/chats/${chatId}`);
  assert.match(thread.text, /data-client-token="glide-owner-token"/);
  await browser.request(`/chats/${chatId}/close`, { method: 'POST', form: { csrf } });
  await browser.request(`/chats/${chatId}/share`, { method: 'POST', form: { csrf } });
  const closed = await browser.request(`/chats/${chatId}`);
  const token = new RegExp(`/shared/([A-Za-z0-9_-]+)`).exec(closed.text)[1];
  const shared = await client(base).request(`/shared/${token}`);
  assert.doesNotMatch(shared.text, /data-client-token=/, 'shared pages do not expose owner send tokens');

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(css, /\.msg\.is-send-morphing\s*\{\s*opacity:\s*0;\s*\}/, 'the whole optimistic card hides while the full-card glide runs');
  assert.match(css, /\.send-glide\s*\{[^}]*position:\s*fixed;[^}]*z-index:\s*60;[^}]*pointer-events:\s*none;/s);
  assert.match(css, /\.send-glide-card\s*\{[^}]*position:\s*fixed;[^}]*box-sizing:\s*border-box;/s);
  assert.match(css, /\.msg\.send-glide-shell\s*\{[^}]*position:\s*fixed;[^}]*background:\s*transparent !important;/s);
  assert.match(css, /\.msg\.send-glide-shell \.msg-body\s*\{\s*visibility:\s*hidden;\s*\}/);
  assert.match(js, /var cardClone = document\.createElement\('div'\);\s*cardClone\.className = 'send-glide send-glide-card';/);
  assert.match(js, /var shell = glide\.card\.cloneNode\(true\);\s*shell\.removeAttribute\('data-optimistic-message'\);/);
  assert.match(js, /function revealSendGlideCard\(glide, node, targetOpacity\)/);
  assert.match(js, /glide\.realCardAnim = revealSendGlideCard\(glide, real, 1\);/);
  assert.match(js, /if \(glide\.realCardAnim\) \{\s*glide\.realCardAnim\.onfinish = function \(\) \{\s*finishSendGlide\(token\);\s*\};\s*\}/, 'early-response reveal finishes when its own fade ends');
  assert.match(js, /glide\.anim\.onfinish = function \(\) \{\s*if \(glide\.waitingReal && glide\.realCardAnim\) return;\s*finishSendGlide\(glide\.token\);\s*\};/, 'text-clone completion never cuts short a late real-card fade');
  assert.match(js, /if \(!glide \|\| glide\.done \|\| !real \|\| glide\.fallback \|\| glide\.waitingReal\) return;/);
  assert.match(js, /function adoptSendGlidesInThread\(thread\)/);
  assert.match(js, /adoptSendGlidesInThread\(oldMain\.querySelector\('\.thread'\)\);/, 'thread-shell replacement adopts active glides onto the real message');
  assert.match(js, /else adoptSendGlidesInThread\(thread\);/, 'successful send cleanup also adopts any active glide');
  assert.match(js, /'is-unread-highlight', 'is-entering', 'is-send-morphing', 'is-reacting'/, 'live-refresh diff ignores the temporary morphed card class');
  assert.match(css, /\.send-glide-text\s*\{[^}]*white-space:\s*pre-wrap;[^}]*overflow-wrap:\s*anywhere;/s);
  assert.match(js, /var SEND_GLIDE_MS = 260;/);
  assert.match(js, /var SEND_GLIDE_EASING = 'cubic-bezier\(0\.22, 1, 0\.36, 1\)';/);
  assert.match(js, /function captureSendSource\(field\)/);
  assert.match(js, /function beginSendGlide\(form, card, body, token, source\) \{[\s\S]*?if \(!source \|\| !token \|\| prefersReducedMotion\(\)\) return;/s, 'reduced motion skips the glide clone');
  assert.match(js, /function runSendGlide\(glide\) \{[\s\S]*?syncComposerOverlaySpace\(true\);/s, 'phone composer overlay space is settled before measuring the destination');
  assert.match(js, /function runSendGlideFallback\(glide, dest, bodyCs\)/);
  assert.match(js, /translateY\(-14px\)', opacity: 0/, 'long/multi-line fallback lifts/fades without vertical scaling or reflow');
  assert.match(js, /function transferSendGlideToReal\(token, real\)/);
  assert.match(js, /function shouldSkipSendEnteringMessage\(message\)/);
  assert.match(js, /if \(glideSource\) beginSendGlide\(form, card, body, sendToken, glideSource\);/);
  const clearPreview = /function clearOptimisticPreview\(form, restorePending\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(clearPreview, /if \(restorePending\) \{\s*cancelSendGlide\(sendToken\);\s*\} else if \(sendGlides\[sendToken\]\)/, 'failure cancels the glide; early success transfers it to the real message');
  assert.match(clearPreview, /transferSendGlideToReal\(sendToken, real\);/);
});

test('incoming agent replies reveal top-anchored as a queue rather than landing at the bottom', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var incomingReveal = \{/);
  assert.match(js, /function isRevealableAgentMessage\(node\) \{[\s\S]*?!node\.classList\.contains\('is-mine'\)[\s\S]*?!node\.classList\.contains\('is-deleted'\)[\s\S]*?data-message-id/s);
  assert.match(js, /function incomingRevealMode\(\) \{\s*if \(prefersReducedMotion\(\)\) return 'none';/s);
  assert.match(js, /function anchorIncomingReveal\(thread, node\) \{[\s\S]*?var target = thread\.scrollTop \+ \(nodeTop - threadTop\) - paddingTop;[\s\S]*?var maxScroll = Math\.max\(0, thread\.scrollHeight - thread\.clientHeight\);[\s\S]*?setRevealThreadScroll\(thread, Math\.max\(0, Math\.min\(maxScroll, target\)\)\);/s, 'anchor first reply near thread top and clamp to scroll range (no spacer)');
  assert.match(js, /function calculateRevealDurations\(thread, ids, capMs\) \{[\s\S]*?REVEAL_MIN_MS[\s\S]*?REVEAL_MAX_MS[\s\S]*?REVEAL_BATCH_CAP_MS/s);
  assert.match(js, /function revealNextIncoming\(\) \{[\s\S]*?clipPath: 'inset\(0 0 100% 0\)'[\s\S]*?clipPath: 'inset\(0 0 0 0\)'[\s\S]*?opacity: 0[\s\S]*?opacity: 1/s, 'clip reveal with fade fallback');
  assert.match(js, /function appendIncomingReveal\(thread, ids\) \{[\s\S]*?incomingReveal\.queue\.push\(id\);/s, 'mid-reveal arrivals join the queue');
  assert.match(js, /function startIncomingReveal\(thread, ids\) \{[\s\S]*?if \(incomingReveal\.active && incomingReveal\.thread === thread\) return appendIncomingReveal\(thread, valid\);[\s\S]*?anchorIncomingReveal\(thread, first\);/s, 'new batch anchors first agent message; active batch appends without re-anchoring');
  assert.match(js, /function markRevealNode\(node, mode\) \{[\s\S]*?node\.inert = true;[\s\S]*?node\.setAttribute\('inert', ''\);/s);
  assert.match(js, /function finishIncomingRevealInstant\(\)/);
  assert.match(js, /function handleIncomingRevealUpdates\(thread, updatedIds\) \{[\s\S]*?incomingReveal\.currentId = null;[\s\S]*?revealNextIncoming\(\);/s, 'updated revealing card finishes instantly and advances');
  assert.match(js, /function noteScrollActivity\(event\) \{[\s\S]*?cancelIncomingRevealForManualScroll\(\);/s, 'manual scroll cancels reveal');
  assert.match(js, /function setupMessageCollapse\(\) \{[\s\S]*?!incomingReveal\.pending && !incomingReveal\.active/s, 'collapse setup never pulls to bottom during reveal');
  assert.match(js, /if \(incomingReveal\.active \|\| incomingReveal\.pending\) finishIncomingRevealInstant\(\);\s*var ownChatId = currentMainChatId\(\);\s*if \(ownChatId && readingLocks\[String\(ownChatId\)\]\) delete readingLocks\[String\(ownChatId\)\];\s*if \(ownChatId && unreadDividerChatId === String\(ownChatId\)\) clearUnreadDivider\(\);\s*(?:if \(typeof window\.relayLocalizeTimes === 'function'\) window\.relayLocalizeTimes\(\);\s*)?thread\.scrollTop = thread\.scrollHeight;/s, 'own send finishes any reveal and clears the reading lock/divider before its unchanged bottom scroll');
  assert.match(js, /else if \(!openingCatchUp && !awayArrival && !skipReveal && unreadPageFocused && preNearBottom && !isThreadScrollActive\(\)\) \{\s*revealIds = addedAgentIds\.slice\(\);\s*\} else if \(!openingCatchUp && !awayArrival\) \{\s*willStartLockNoReveal = true;\s*lockSuppressMotion = true;\s*\}/s, 'away/unfocused/skip/opening updates do not queue a reveal, and scrolled-up arrivals start a lock without reveal');
  assert.match(js, /incomingReveal\.pending = \{ chatId: String\(chatId\), thread: oldThreadForReveal, ids: revealIds, append: revealAppend \};/);
  assert.match(js, /applyThreadPlan\(oldMain, newMain, plan, \{ preserveScroll: true, deferIncomingReveal: revealOwnsScroll, deferReadingLock: lockSuppressMotion \}\);/);
  assert.match(js, /if \(incomingReveal\.pending\) commitPendingIncomingReveal\(\);/);
  assert.match(js, /if \(!revealStillOwns && !\(lockAfter && lockAfter\.jumpActive\)\) \{\s*restoreThreadScrollSnapshot\(scrollSnapshot\);/);
  assert.match(js, /var skipRevealForRefresh = Boolean\(liveState\.pendingAway \|\| !unreadPageFocused \|\| document\.hidden\);/);
  assert.match(js, /applyLiveChatFragments\(new URL\(location\.href\), data, chatId, seq, \{\s*skipReveal: skipRevealForRefresh,\s*silent: liveOpeningChat,\s*opening: liveOpeningChat,\s*\}\);/s);
  assert.match(js, /liveState\.pendingAway = false;/);
  assert.match(js, /function setupIncomingReveal\(\) \{[\s\S]*?window\.addEventListener\('blur'[\s\S]*?document\.addEventListener\('visibilitychange'/s);
  assert.match(js, /if \(deferIncomingReveal && incomingRevealOwnsMessage\(node\)\) return;\s*if \(deferReadingLock\) return;\s*animateEnteringMessage\(node\);/s);
  assert.match(css, /\.msg\.is-reveal-pending \{\s*pointer-events: none;\s*\}/s);
  assert.match(css, /\.msg\.is-reveal-pending\.is-reveal-clip \{\s*clip-path: inset\(0 0 100% 0\);\s*-webkit-clip-path: inset\(0 0 100% 0\);\s*\}/s);
  assert.match(css, /\.msg\.is-reveal-pending\.is-reveal-fade \{\s*opacity: 0;\s*\}/s);
});

test('thread reflow slides existing messages on send, agent reveal, delete and live patches', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var LAYOUT_SELECTOR =\s*'\.sidebar \.chat-row-shell\[data-chat-id\][^;]*';/, 'sidebar FLIP no longer duplicates thread messages');
  const layoutSelector = /var LAYOUT_SELECTOR =\s*'([^']*)';/.exec(js)[1];
  assert.ok(!layoutSelector.includes('.thread .msg[data-message-id]'), 'thread messages are owned by the reflow helper');
  assert.match(js, /var THREAD_REFLOW_MS = 240;/);
  assert.match(js, /var THREAD_REFLOW_EASING = 'cubic-bezier\(0\.22, 1, 0\.36, 1\)';/);
  assert.match(js, /function markProgrammaticThreadScroll\(thread, top\) \{[\s\S]*?programmaticThreadScroll\.until = Date\.now\(\) \+ THREAD_SCROLL_GUARD_MS;/s);
  assert.match(js, /function isProgrammaticThreadScroll\(thread\) \{[\s\S]*?Math\.abs\(thread\.scrollTop - guard\.top\) < 1;/s);
  assert.match(js, /function setThreadScrollTop\(thread, top\) \{[\s\S]*?markProgrammaticThreadScroll\(thread, thread\.scrollTop\);/s);
  assert.match(js, /function captureThreadReflow\(thread\) \{[\s\S]*?entries\[id\] = \{ top: rect\.top, bottom: rect\.bottom, height: rect\.height \};[\s\S]*?anchorId: anchorId,[\s\S]*?anchorOffset: anchorOffset,/s);
  assert.match(js, /function captureThreadReflow\(thread\) \{[\s\S]*?nearBottom: threadNearBottom\(thread\),/s);
  assert.match(js, /function cancelThreadReflowNode\(node\) \{[\s\S]*?node\._relayReflowAnim = null;[\s\S]*?record\.anim\.cancel\(\);/s);
  assert.match(js, /function finishThreadReflow\(thread\) \{/);
  assert.match(js, /function startThreadReflowAnimation\(node, dy, duration, easing\) \{[\s\S]*?translate3d\(0, ' \+ dy \+ 'px, 0\)'[\s\S]*?translate3d\(0, 0, 0\)'[\s\S]*?\{ duration: duration, easing: easing, fill: 'both' \},/s, 'FLIP uses a GPU transform with the shared easing');
  assert.match(js, /function playThreadReflow\(snapshot, thread, opts\) \{[\s\S]*?if \(prefersReducedMotion\(\) \|\| document\.hidden\) return 0;[\s\S]*?var farJump = viewHeight \* 1\.6;[\s\S]*?if \(!oldVisible && finalVisible && Math\.abs\(dy\) > farJump\) \{\s*abort = true;[\s\S]*?if \(startThreadReflowAnimation\(move\.node, move\.dy, duration, easing\)\) started \+= 1;/s, 'FLIP skips far viewport jumps and starts surviving card slides');
  assert.match(js, /function captureActiveThreadReflow\(thread\) \{[\s\S]*?var record = node\._relayReflowAnim;[\s\S]*?items\.push\(\{ node: node, record: record, top: rect\.top, elapsed: elapsed \}\);/s, 'active slides can be rebased around late layout changes');
  assert.match(js, /function resumeActiveThreadReflow\(items\) \{[\s\S]*?var remaining = Math\.max\(16, Math\.round\(item\.record\.duration - item\.elapsed\)\);[\s\S]*?startThreadReflowAnimation\(node, dy, remaining, item\.record\.easing\);/s);
  const syncOverlay = /function syncComposerOverlaySpace\(forceBottom\) \{([\s\S]*?)\n  \}\n\n  function scheduleComposerOverlaySpace/.exec(js)[1];
  assert.match(syncOverlay, /var activeReflow = captureActiveThreadReflow\(thread\);\s*if \(main\.style\.getPropertyValue\('--composer-space'\) !== value\)/, 'overlay layout changes capture in-flight slides before changing composer space');
  assert.match(syncOverlay, /if \(activeReflow\) resumeActiveThreadReflow\(activeReflow\);/, 'in-flight slides rebase after the composer overlay settles, avoiding a phone send bump');
  assert.match(js, /function playThreadReflow\(snapshot, thread, opts\) \{[\s\S]*?markProgrammaticThreadScroll\(thread, thread\.scrollTop\);/s, 'our own scroll changes are marked before sliding');
  assert.match(js, /function noteScrollActivity\(event\) \{[\s\S]*?if \(event\.type === 'scroll' && isProgrammaticThreadScroll\(thread\)\) return;[\s\S]*?cancelIncomingRevealForManualScroll\(\);\s*finishThreadReflow\(thread\);/s, 'manual input cancels both reveal and reflow; our scrolls are ignored');
  assert.doesNotMatch(js, /incomingReveal\.internalScroll/, 'old reveal-only internal scroll flag is folded into the shared guard');

  // Own send: snapshot before append, bottom scroll, glide timing, then FLIP.
  const sendStart = /function setupOptimisticSend\(\) \{([\s\S]*?)\n  \}\n\n  function setupSendKeepsKeyboard/.exec(js)[1];
  assert.match(sendStart, /var glideSource = prefersReducedMotion\(\) \? null : captureSendSource\(field\);\s*var threadReflowBefore = captureThreadReflow\(thread\);\s*var card = document\.createElement\('article'\);/, 'send snapshots visible cards before the optimistic card exists');
  assert.match(sendStart, /if \(incomingReveal\.active \|\| incomingReveal\.pending\) finishIncomingRevealInstant\(\);\s*var ownChatId = currentMainChatId\(\);\s*if \(ownChatId && readingLocks\[String\(ownChatId\)\]\) delete readingLocks\[String\(ownChatId\)\];\s*if \(ownChatId && unreadDividerChatId === String\(ownChatId\)\) clearUnreadDivider\(\);\s*(?:if \(typeof window\.relayLocalizeTimes === 'function'\) window\.relayLocalizeTimes\(\);\s*)?thread\.scrollTop = thread\.scrollHeight;\s*markProgrammaticThreadScroll\(thread, thread\.scrollTop\);[\s\S]*?if \(threadReflowBefore\) playThreadReflow\(threadReflowBefore, thread, \{ duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING \}\);\s*var sendToken = ensureFormClientToken\(form\)\.value;/, 'send scrolls to final bottom then slides existing cards with the unchanged glide timing');
  assert.match(sendStart, /if \(glideSource\) beginSendGlide\(form, card, body, sendToken, glideSource\);/);
  const clearPreview = /function clearOptimisticPreview\(form, restorePending\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(clearPreview, /var reflowBefore = restorePending && card \? captureThreadReflow\(thread\) : null;/, 'failed send snapshots before removing the optimistic card');
  assert.match(clearPreview, /if \(reflowBefore\) playThreadReflow\(reflowBefore, thread, \{ duration: SEND_GLIDE_MS, easing: SEND_GLIDE_EASING \}\);/);

  // Incoming agent reply: slide first, reveal second; reduced motion still anchors instantly.
  const startReveal = /function startIncomingReveal\(thread, ids\) \{([\s\S]*?)\n  \}\n\n  function commitPendingIncomingReveal/.exec(js)[1];
  assert.match(startReveal, /if \(mode === 'none'\) \{\s*anchorIncomingReveal\(thread, first\);/, 'reduced motion anchors instantly without slide/reveal');
  assert.match(startReveal, /valid\.forEach\(function \(id\) \{\s*markRevealNode\(revealNodeById\(thread, id\), mode\);\s*incomingReveal\.pendingIds\[id\] = true;\s*\}\);\s*anchorIncomingReveal\(thread, first\);\s*var reflowMoved = startOpts && startOpts\.reflow \? playThreadReflow\(startOpts\.reflow, thread, \{ duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING \}\) : 0;/, 'new reply cards stay hidden while old cards slide to the final anchor');
  assert.match(startReveal, /var revealCap = Math\.max\(300, REVEAL_BATCH_CAP_MS - \(reflowMoved \? THREAD_REFLOW_MS : 0\)\);/, 'batch cap includes the slide');
  assert.match(startReveal, /if \(reflowMoved > 0\) \{\s*incomingReveal\.sliding = true;\s*incomingReveal\.slideTimer = window\.setTimeout\(function \(\) \{[\s\S]*?incomingReveal\.sliding = false;\s*revealNextIncoming\(\);\s*\}, THREAD_REFLOW_MS \+ 20\);/, 'reveal waits for the slide before starting');
  assert.match(js, /function revealNextIncoming\(\) \{\s*if \(!incomingReveal\.active \|\| incomingReveal\.currentId !== null \|\| incomingReveal\.sliding\) return;/, 'reveal never starts during the slide');
  assert.match(js, /function finishIncomingRevealInstant\(\) \{[\s\S]*?window\.clearTimeout\(incomingReveal\.slideTimer\);[\s\S]*?incomingReveal\.sliding = false;\s*if \(incomingReveal\.thread && incomingReveal\.thread\.isConnected\) finishThreadReflow\(incomingReveal\.thread\);/, 'manual cancel also stops the slide');
  assert.match(js, /return startIncomingReveal\(thread, pending\.ids, \{ reflow: pending\.reflow \|\| null \}\);/);
  assert.match(js, /function setRevealThreadScroll\(thread, top\) \{\s*return setThreadScrollTop\(thread, top\);\s*\}/, 'anchor scroll uses the shared guarded scroll setter');

  // Live refresh: capture before patch; reveal owns its reflow, otherwise restore + slide.
  assert.match(js, /var threadReflowBefore = preserveThread && plan && !plan\.replaceMain && !lockSuppressMotion \? captureThreadReflow\(oldThreadForReveal\) : null;/);
  assert.match(js, /incomingReveal\.pending\.reflow = threadReflowBefore;/);
  assert.match(js, /if \(\s*threadReflowBefore &&\s*liveThreadAfterPatch &&\s*!revealOwnsScroll &&\s*!lockSuppressMotion &&\s*!\(opts && opts\.skipReveal\)\s*\) \{\s*playThreadReflow\(threadReflowBefore, liveThreadAfterPatch, \{ duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING \}\);\s*\}/s, 'non-reveal visible live shifts slide after the scroll snapshot restore');
  assert.match(js, /markProgrammaticThreadScroll\(thread, thread\.scrollTop\);\s*\}\s*\n\s*async function applyLiveChatFragments/s, 'restored live scroll positions count as programmatic');

  // Delete and send responses through swapPage.
  assert.match(js, /var messageDeleteMatch = \/\^\\\/chats\\\/\\d\+\\\/messages\\\/\(\\d\+\)\\\/delete\$\/\.exec\(url\.pathname\);/);
  assert.match(js, /if \(isMessageDelete\) swapOpts\.preserveScroll = true;\s*if \(isMessageDelete \|\| \(\(isComposerForm \|\| isPasteForm\) && !failed\)\) \{\s*swapOpts\.threadReflow = true;\s*if \(messageDeleteMatch\) swapOpts\.deletedMessageId = messageDeleteMatch\[1\];\s*\}/, 'message delete and successful composer/paste swaps opt into thread reflow');
  assert.match(js, /var threadReflowBefore = null;\s*var deletedAboveThreadView = false;\s*if \(preserveThread && oldThread && opts && opts\.threadReflow\) \{\s*threadReflowBefore = captureThreadReflow\(oldThread\);/, 'swapPage snapshots before replacing the thread shell');
  assert.match(js, /deletedAboveThreadView = deletedRect\.bottom <= oldThreadRect\.top \+ 1;/, 'deleting above the viewport is detected');
  assert.match(js, /else if \(threadReflowBefore && deletedAboveThreadView && threadReflowBefore\.anchorId\) \{[\s\S]*?keepTop \+= keptOffset - threadReflowBefore\.anchorOffset;[\s\S]*?newThread\.scrollTop = Math\.max\(0, keepTop\);/, 'deleting above the viewport pins the first visible surviving message instead of scrolling the reader');
  assert.match(js, /if \(threadReflowBefore && opts\.threadReflow && !finalUrl\.hash\) \{\s*playThreadReflow\(threadReflowBefore, newThread, \{ duration: THREAD_REFLOW_MS, easing: THREAD_REFLOW_EASING \}\);\s*\}/, 'delete/send response slides surviving cards after final scroll placement');
  assert.match(css, /\.flip-moving\s*\{\s*will-change:\s*transform;\s*\}/);
});

test('copy message endpoint returns raw markdown or attachment lines; message buttons and menus use the right order', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Copy room', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const chatId = Number(created.location.split('/').pop());

  const rawMarkdown = [
    '## Copy check',
    '',
    '- item one',
    '- item two',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '[Link](https://example.com/) and `code` and **bold**.',
  ].join('\n');
  const first = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Copy room', body: rawMarkdown }),
  });
  assert.equal(first.status, 201);
  const firstId = (await first.json()).message.id;

  const stage = await browser.request('/attachments/stage', {
    method: 'POST',
    formData: uploadForm({ csrf, chat_id: String(chatId) }, { filename: 'notes.md', mime: 'text/markdown', buffer: MD_BYTES }),
  });
  assert.equal(stage.status, 200);
  const attachToken = JSON.parse(stage.text).token;
  const ownerBody = 'Owner reply with [a link](https://example.com/) and a list:\n\n1. first\n2. second';
  const ownerPost = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    formData: uploadForm(
      { csrf, body: ownerBody, client_token: 'copy-owner-1', reply_to_message_id: String(firstId), attachment_token: attachToken },
      null,
    ),
  });
  assert.equal(ownerPost.status, 302);
  const ownerRow = db.prepare("SELECT * FROM messages WHERE chat_id = ? AND client_token = 'copy-owner-1'").get(chatId);
  assert.ok(ownerRow, 'owner copy test message saved');

  // Raw markdown exactness: nothing added (no sender/time/reply quote).
  let copied = await browser.request(`/chats/${chatId}/messages/${firstId}/copy`);
  assert.equal(copied.status, 200);
  assert.equal(copied.headers.get('cache-control'), 'no-store');
  assert.deepEqual(JSON.parse(copied.text), { ok: true, text: rawMarkdown });

  // Body + attachments: body first, then filename lines; no reply quote/sender.
  copied = await browser.request(`/chats/${chatId}/messages/${ownerRow.id}/copy`);
  assert.equal(copied.status, 200);
  assert.equal(JSON.parse(copied.text).text, `${ownerBody}\n\n[Attachment: notes.md]`, 'reply context is not added to copy-message output');

  // Attachment-only/empty body never copies an empty clipboard.
  db.prepare('UPDATE messages SET body = ? WHERE id = ?').run('', ownerRow.id);
  copied = await browser.request(`/chats/${chatId}/messages/${ownerRow.id}/copy`);
  assert.deepEqual(JSON.parse(copied.text), { ok: true, text: '[Attachment: notes.md]' });
  db.prepare('UPDATE messages SET body = ? WHERE id = ?').run(ownerBody, ownerRow.id);

  // Message actions: Reply, Copy message, React, Delete; copy button has no body payload.
  const page = await browser.request(`/chats/${chatId}`);
  const article = new RegExp(`<article class="msg[^"]*"[^>]*data-message-id="${ownerRow.id}">([\\s\\S]*?)<\\/article>`).exec(page.text)[1];
  const replyIdx = article.indexOf('data-reply-trigger');
  const copyIdx = article.indexOf('data-copy-message');
  const reactIdx = article.indexOf('data-react-toggle');
  const deleteIdx = article.indexOf('data-delete-trigger');
  assert.ok(replyIdx !== -1 && replyIdx < copyIdx && copyIdx < reactIdx && reactIdx < deleteIdx, 'open chat action order is Reply, Copy message, React, Delete');
  const copyButton = /<button type="button" class="msg-copy-btn" data-copy-message="\d+" aria-label="Copy message" title="Copy message">([\s\S]*?)<\/button>/.exec(article);
  assert.ok(copyButton, 'copy button markup uses the shared control design');
  assert.match(copyButton[0], /<span class="copy-icon"><svg[\s\S]*?<rect x="8" y="8"[\s\S]*?<span class="check-icon"><svg[\s\S]*?m5 12\.5 4\.5 4\.5L19 7\.5/);
  assert.ok(!/data-copy="/.test(copyButton[0]), 'copy button carries only the message id, never the body');
  const liveMessageCount = (page.text.match(/<article class="msg(?![^"]*is-deleted)[^"]*"[^>]*data-message-id=/g) || []).length;
  assert.equal((page.text.match(/data-copy-message=/g) || []).length, liveMessageCount, 'one copy button per non-deleted message');
  assert.ok(page.text.indexOf('data-copy-chat') === -1 || true);
  assert.equal((page.text.match(/data-copy-chat=/g) || []).length, 1, 'Copy chat appears once, in the three-dot menu only');
  assert.ok(!/data-copy-chat/.test(article), 'no Copy chat control on any message');

  const menu = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(page.text)[1];
  const menuOrder = ['Paste reply', 'Copy chat', 'Chat settings', 'chat-glance-group'].map((needle) => menu.indexOf(needle));
  assert.ok(menuOrder.every((idx) => idx !== -1) && menuOrder[0] < menuOrder[1] && menuOrder[1] < menuOrder[2] && menuOrder[2] < menuOrder[3], 'free menu order: Paste reply, Copy chat, Chat settings, then retention glance');
  assert.match(menu, /<button class="menu-item" type="button" data-copy-chat="\d+"><svg[^>]*>[\s\S]*?<span>Copy chat<\/span><\/button>/);
  assert.ok(!/data-copy-chat/.test(page.text.slice(page.text.indexOf('class="composer'), page.text.indexOf('class="composer') + 1200)), 'Copy chat is not outside the three-dot menu');

  // Deleted tombstones: no copy button and endpoint refuses.
  const deleted = await browser.request(`/chats/${chatId}/messages/${firstId}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deleted.status, 302);
  const afterDelete = await browser.request(`/chats/${chatId}`);
  const tomb = new RegExp(`<article class="msg[^"]*is-deleted[^"]*"[^>]*data-message-id="${firstId}">([\\s\\S]*?)<\\/article>`).exec(afterDelete.text)[1];
  assert.ok(!/data-copy-message|data-reply-trigger|data-react-toggle|data-delete-trigger/.test(tomb), 'tombstone has no actions, including no copy button');
  const deadCopy = await browser.request(`/chats/${chatId}/messages/${firstId}/copy`);
  assert.equal(deadCopy.status, 404);
  assert.equal(JSON.parse(deadCopy.text).error, 'message_deleted');
  assert.equal((afterDelete.text.match(/data-copy-message=/g) || []).length, liveMessageCount - 1, 'only the deleted message loses its copy button');

  // Wrong chat/message pairing and signed-out requests stay owner-scoped.
  const otherChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Other copy room', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const otherId = Number(otherChat.location.split('/').pop());
  const wrongPair = await browser.request(`/chats/${otherId}/messages/${ownerRow.id}/copy`);
  assert.equal(wrongPair.status, 404);
  const anon = await fetch(`${base}/chats/${chatId}/messages/${ownerRow.id}/copy`, { redirect: 'manual' });
  assert.ok(anon.status === 302 || anon.status === 303 || anon.status === 401, 'signed-out copy request is rejected');
  const anonChat = await fetch(`${base}/chats/${chatId}/copy`, { redirect: 'manual' });
  assert.ok(anonChat.status === 302 || anonChat.status === 303 || anonChat.status === 401, 'signed-out chat copy request is rejected');

  // Closed chat: Copy message, Delete only; menu keeps Copy chat; shared page gets no copy controls.
  const closedOwnerChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Closed copy room', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const closedId = Number(closedOwnerChat.location.split('/').pop());
  const closedAgent = await fetch(`${base}/api/chats/${closedId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Closed copy room', body: 'Closed chat body.' }),
  });
  assert.equal(closedAgent.status, 201);
  const closedMsgId = (await closedAgent.json()).message.id;
  const closedPost = await browser.request(`/chats/${closedId}/messages`, { method: 'POST', form: { csrf, body: 'Owner closed message.', client_token: 'closed-owner-1' } });
  assert.equal(closedPost.status, 302);
  const closeRes = await browser.request(`/chats/${closedId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closeRes.status, 302);
  const closedPage = await browser.request(`/chats/${closedId}`);
  const closedArticle = new RegExp(`<article class="msg[^"]*"[^>]*data-message-id="${closedMsgId}">([\\s\\S]*?)<\\/article>`).exec(closedPage.text)[1];
  assert.ok(closedArticle.indexOf('data-copy-message') !== -1 && closedArticle.indexOf('data-copy-message') < closedArticle.indexOf('data-delete-trigger'), 'closed chat order is Copy message, Delete');
  assert.ok(!/data-reply-trigger|data-react-toggle/.test(closedArticle), 'closed messages have no Reply or React controls: ' + closedArticle.slice(0, 900));
  const closedMenu = /<details class="menu chat-actions">([\s\S]*?)<\/details>/.exec(closedPage.text)[1];
  assert.ok(closedMenu.indexOf('Copy chat') !== -1 && closedMenu.indexOf('Copy chat') < closedMenu.indexOf('Chat settings') && closedMenu.indexOf('Chat settings') < closedMenu.indexOf('chat-glance-group'), 'closed menu keeps Copy chat above Chat settings and retention glance');
  const closedCopy = await browser.request(`/chats/${closedId}/messages/${closedMsgId}/copy`);
  assert.deepEqual(JSON.parse(closedCopy.text), { ok: true, text: 'Closed chat body.' });
  await browser.request(`/chats/${closedId}/share`, { method: 'POST', form: { csrf } });
  const shareRow = db.prepare('SELECT token FROM chat_shares WHERE chat_id = ?').get(closedId);
  const shared = await browser.request(`/shared/${shareRow.token}`);
  assert.equal(shared.status, 200);
  assert.ok(!/data-copy-message|data-copy-chat|msg-head-actions/.test(shared.text), 'public shared page gets no copy controls');
  const landing = await browser.request('/');
  assert.ok(!/data-copy-message|data-copy-chat/.test(landing.text), 'landing sample gets no copy controls');
});

test('copy chat returns the complete transcript over 50 messages with replies, attachments, reactions and tombstones', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Transcript room', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const chatId = Number(created.location.split('/').pop());
  const postJson = async (key, body, extra = {}) => {
    const res = await fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ ...extra, body }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).message.id;
  };
  const firstBody = 'First message M01\n\nRaw **markdown** with `code`.';
  const firstId = await postJson(muse, firstBody, { title: 'Full transcript test' });
  const ownerPost = await browser.request(`/chats/${chatId}/messages`, {
    method: 'POST',
    form: { csrf, body: 'Owner reply M02', client_token: 'transcript-owner-2', reply_to_message_id: String(firstId) },
  });
  assert.equal(ownerPost.status, 302);
  const ownerSecondId = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND client_token = 'transcript-owner-2'").get(chatId).id;

  const thirdForm = uploadForm(
    { body: 'Reply with attachment M03\n\n- list item', reply_to_message_id: String(firstId) },
    { filename: 'evidence.md', mime: 'text/markdown', buffer: MD_BYTES },
  );
  const thirdRes = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}` },
    body: thirdForm,
  });
  assert.equal(thirdRes.status, 201);
  const third = await thirdRes.json();
  const thirdId = third.message.id;

  // Reactions from both sides so the transcript includes a combined reactions line.
  await browser.request(`/chats/${chatId}/messages/${thirdId}/reactions`, { method: 'POST', form: { csrf, reaction: 'heart' } });
  const reactAgent = await fetch(`${base}/api/chats/${chatId}/messages/${thirdId}/reactions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ reaction: 'heart' }),
  });
  assert.ok(reactAgent.status === 200 || reactAgent.status === 201);
  const reactAgent2 = await fetch(`${base}/api/chats/${chatId}/messages/${thirdId}/reactions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${instinct.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ reaction: 'thumbs_up' }),
  });
  assert.ok(reactAgent2.status === 200 || reactAgent2.status === 201);

  const fourthId = await postJson(muse, 'This original text should disappear from transcript.');
  const posts = [muse, instinct];
  for (let n = 5; n <= 55; n += 1) {
    const marker = `Message ${n} marker M${String(n).padStart(2, '0')}`;
    await postJson(posts[(n - 5) % 2], marker);
  }
  await browser.request(`/chats/${chatId}/messages/${fourthId}/delete`, { method: 'POST', form: { csrf } });
  assert.ok(ownerSecondId && thirdId && firstId);

  // Pagination shows only the latest 50; the first messages are not in the page HTML.
  const page = await browser.request(`/chats/${chatId}`);
  assert.equal((page.text.match(/<article class="msg/g) || []).length, 50, 'chat page loads latest 50 messages only');
  assert.ok(page.text.indexOf('Message 6 marker M06') !== -1 && page.text.indexOf('Message 55 marker M55') !== -1);
  assert.ok(page.text.indexOf('First message M01') === -1, 'first message is not loaded on the page');
  const totalMessages = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n;
  assert.ok(totalMessages > 50, 'test chat has more than 50 messages including the initial message');
  const firstRow = db.prepare('SELECT body FROM messages WHERE chat_id = ? ORDER BY id ASC LIMIT 1').get(chatId);
  const lastRow = db.prepare('SELECT body FROM messages WHERE chat_id = ? ORDER BY id DESC LIMIT 1').get(chatId);

  const res = await browser.request(`/chats/${chatId}/copy`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const data = JSON.parse(res.text);
  assert.equal(data.ok, true);
  const text = data.text;
  assert.ok(text.startsWith('# Full transcript test\n\nParticipants: Alex (you), Muse, Instinct\n\n---\n\n'), 'transcript starts with title and participants');
  const headers = text.match(/^\*\*[^*\n]+\*\* · \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z(?: · deleted)?$/gm) || [];
  assert.equal(headers.length, totalMessages, 'transcript contains every message, not only the loaded 50');
  for (let n = 5; n <= 55; n += 1) {
    const marker = `marker M${String(n).padStart(2, '0')}`;
    assert.equal(text.split(marker).length - 1, 1, `${marker} appears once`);
  }
  assert.ok(!text.includes('marker M04'), 'deleted agent message original body is not copied');
  assert.ok(text.includes(firstBody), 'first raw markdown body is intact');
  assert.ok(text.includes('Message 55 marker M55'), 'last message present');
  assert.ok(text.includes('Owner reply M02'));
  assert.match(text, /\*\*Alex\*\* · [^\n]+\nReplying to Muse: First message M01 Raw markdown with code\.\n\nOwner reply M02/);
  assert.match(text, /\*\*Instinct\*\* · [^\n]+\nReplying to Muse: First message M01 Raw markdown with code\.\n\nReply with attachment M03/);
  assert.ok(text.includes('[Attachment: evidence.md]'));
  assert.ok(text.includes('Reactions: Thumbs up: Instinct; Heart: Alex, Muse'), 'reactions line lists labels and actors');
  assert.match(text, /\*\*Muse\*\* · [^\n]+ · deleted\n\nMuse's message has been deleted by Alex\./);
  assert.ok(!text.includes('This original text should disappear'), 'tombstone replaces deleted body');
  assert.ok(!text.includes('Message for your agent'), 'starter bubble is excluded from transcript');
  assert.ok(!/\n\n\n/.test(text), 'no accidental triple blank lines');
  const blocks = text.split('\n\n---\n\n');
  assert.equal(blocks.length, totalMessages + 1, 'header + every message block');
  assert.ok(blocks[1].includes(firstRow.body), 'very first stored message is at the start of the transcript');
  assert.ok(blocks[blocks.length - 1].includes(lastRow.body), 'very last message is at the end of the transcript');
});

test('copy controls use shared clipboard fallbacks, announcements and delegated live-refresh-safe wiring', () => {
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  // Server copy endpoints and formatting helpers.
  assert.match(app, /app\.get\('\/chats\/:id\/messages\/:messageId\/copy', requireOwner/);
  assert.match(app, /app\.get\('\/chats\/:id\/copy', requireOwner/);
  assert.match(app, /function copyMessageText\(message\) \{[\s\S]*?if \(body\.trim\(\) !== ''\) parts\.push\(body\);[\s\S]*?if \(attachments\) parts\.push\(attachments\);[\s\S]*?return parts\.join\('\\n\\n'\);/s);
  assert.match(app, /function copyChatText\(\{ chat, messages, keys = \[\], ownerName = '' \}\) \{[\s\S]*?const participants = \[ownerName \? `\$\{ownerName\} \(you\)` : 'You'\];[\s\S]*?const header = `# \$\{String\(chat\.title \|\| 'Chat'\)\}\\n\\nParticipants: \$\{participants\.join\(', '\)\}`;/s);
  assert.match(app, /blocks\.join\('\\n\\n---\\n\\n'\)/, 'message blocks are separated by blank lines and a horizontal rule');
  assert.match(app, /message\.reply_to_message_id && !message\.reply_id|!message\.reply_to_message_id \|\| !message\.reply_id/, 'reply context only when the parent is present');
  // Markup: owner copy button only; shared/landing calls stay default-off.
  assert.match(views, /const copyButton =\s*allowOwnerDelete && !deleted && chatId && message\.id\s*\? `<button type="button" class="msg-copy-btn" data-copy-message="\$\{esc\(String\(message\.id\)\)\}" aria-label="Copy message" title="Copy message">/s);
  assert.match(views, /const actions = replyButton \|\| copyButton \|\| reactButton \|\| deleteForm \? `<div class="msg-head-actions">\$\{replyButton\}\$\{copyButton\}\$\{reactButton\}\$\{deleteForm\}<\/div>` : '';/);
  assert.match(views, /const copyChatItem = `<button class="menu-item" type="button" data-copy-chat="\$\{chat\.id\}">\$\{icon\('copy'\)\}<span>Copy chat<\/span><\/button>`;/);
  assert.match(views, /if \(handover\) groups\.push\(handover\);\s*groups\.push\(`\$\{keepItem\}\$\{paste\}\$\{copyChatItem\}\$\{settingsItem\}`\);[\s\S]*?if \(glance\) html \+= `<div class="menu-divider" aria-hidden="true"><\/div>\$\{glance\}`;/s, 'actions come first and retention glance sits below');
  assert.match(views, /<div class="shared-thread">\$\{messageList\(\{ messages \}\)\}<\/div>/, 'public shared page keeps copy controls off');
  // Client: delegated dynamic binding, promise-based ClipboardItem, fallbacks and feedback.
  assert.match(js, /function setupCopyActions\(\) \{[\s\S]*?target\.closest\('\[data-copy-message\]'\);[\s\S]*?target\.closest\('\[data-copy-chat\]'\);/s);
  assert.match(js, /function copyFetchedText\(textPromise\) \{[\s\S]*?typeof window\.ClipboardItem === 'function'[\s\S]*?new Blob\(\[String\(text \?\? ''\)\], \{ type: 'text\/plain' \}\)[\s\S]*?new window\.ClipboardItem\(\{ 'text\/plain': blobPromise \}\)[\s\S]*?promise\.then\(writeClipboardText\)/s, 'ClipboardItem promise is called synchronously, with fetch-then-write fallback');
  assert.match(js, /function legacyCopyText\(text\) \{[\s\S]*?area\.focus\(\{ preventScroll: true \}\);[\s\S]*?document\.execCommand\('copy'\);[\s\S]*?active\.focus\(\{ preventScroll: true \}\);/s, 'legacy textarea fallback restores focus');
  assert.match(js, /function writeClipboardText\(text\) \{[\s\S]*?legacyCopyText\(text\);?[\s\S]*?navigator\.clipboard\.writeText\(text\)/s);
  assert.match(js, /function copyAnnouncer\(\) \{[\s\S]*?aria-live', 'polite'[\s\S]*?function announceCopy\(text\) \{[\s\S]*?current\.textContent = text;/s);
  assert.match(js, /announceCopy\('Message copied'\);/);
  assert.match(js, /showCopyFeedback\('Chat copied', false\);/);
  assert.match(js, /showCopyFeedback\("Couldn't copy message\. Try again\.", true\);/);
  assert.match(js, /showCopyFeedback\("Couldn't copy chat\. Try again\.", true\);/);
  assert.match(js, /function handleCopyChat\(button\) \{[\s\S]*?menu\.removeAttribute\('open'\);[\s\S]*?fetchCopyText\('\/chats\/' \+ encodeURIComponent\(chatId\) \+ '\/copy'\)/s);
  assert.match(js, /function fetchCopyText\(url\) \{[\s\S]*?cache: 'no-store'[\s\S]*?data\.ok !== true \|\| typeof data\.text !== 'string' \|\| data\.text === ''/s);
  const setupCopyFn = /function setupCopy\(\) \{([\s\S]*?)\n  \}\n\n  function clearReactionError/.exec(js)[1];
  assert.match(setupCopyFn, /label\.textContent = ok \? 'Copied' : 'Copy failed'/);
  assert.match(setupCopyFn, /button\.classList\.add\('is-copied'\)/);
  assert.match(setupCopyFn, /button\.classList\.remove\('is-copied'\)/);
  assert.match(setupCopyFn, /writeClipboardText\(value\)\.then\(/);
  const pointerHandler = /function setupCopyActions\(\) \{([\s\S]*?)\n  \}\n\n  function setupCopy\(\)/.exec(js)[1];
  assert.match(pointerHandler, /pointerdown[\s\S]*?closest\('\[data-copy-message\], \[data-copy-chat\]'\)[\s\S]*?event\.preventDefault\(\)/, 'copy taps do not steal composer focus');
  // CSS reuse: same sizes as neighbours, no wrap, floating feedback banner and legacy textarea offscreen.
  assert.match(css, /\.msg-head-actions \{[^}]*flex-wrap:\s*nowrap;/s);
  assert.match(css, /\.msg-head-actions > \* \{[^}]*flex:\s*none;/s);
  assert.match(css, /\.msg-reply-btn,\s*\.msg-copy-btn \{[^}]*width:\s*34px;[^}]*height:\s*34px;/s);
  assert.match(css, /\.msg-copy-btn\.is-copied \{[^}]*opacity:\s*1;/s);
  assert.match(css, /\.msg-copy-btn\.is-copy-error \{[^}]*color:\s*var\(--red\);/s);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.msg-reply-btn,\s*\.msg-copy-btn,\s*\.msg-react-btn \{\s*width:\s*38px;\s*height:\s*38px;/s);
  assert.match(css, /\.composer > \.copy-feedback,[\s\S]*?position:\s*absolute;[\s\S]*?bottom:\s*calc\(100% \+ 8px\);[\s\S]*?pointer-events:\s*none;/s);
  assert.match(css, /\.copy-fallback \{[^}]*left:\s*-9999px;/s);
});

test('agent presence API validates, coalesces, expires, clears on lifecycle events and streams only on change', async (t) => {
  const http = require('node:http');
  const { base, db, app } = await startAppWith(t, {
    agentPresenceTtlMs: 900,
    agentPresenceCoalesceMs: 150,
    agentPresenceSweepMs: 50,
  });
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');

  async function newChat(topic, keys) {
    const created = await browser.request('/chats', {
      method: 'POST',
      form: {
        csrf,
        topic,
        mode: 'free',
        who_starts: String(keys[0].id),
        participants_submitted: '1',
        participants: keys.map((key) => String(key.id)),
      },
    });
    assert.equal(created.status, 302);
    return Number(created.location.split('/').pop());
  }
  const postPresence = async (key, payload) => {
    const headers = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key.key}`;
    const response = await fetch(`${base}/api/presence`, { method: 'POST', headers, body: JSON.stringify(payload) });
    return { status: response.status, body: await response.json(), cacheControl: response.headers.get('cache-control') || '' };
  };
  const getPresence = async () => JSON.parse((await browser.request('/api/presence')).text);
  const postAgentMessage = async (chatId, key, body) => {
    const response = await fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Presence reply', body }),
    });
    return { status: response.status, body: await response.json() };
  };

  const chatA = await newChat('Presence API A', [muse, instinct]);
  const chatB = await newChat('Presence API B', [muse, instinct]);
  const museOnly = await newChat('Presence only Muse', [muse]);

  // Auth and validation: nothing accepted changes presence.
  const missingKey = await postPresence(null, { chat_id: chatA, state: 'reading' });
  assert.equal(missingKey.status, 401);
  assert.equal(missingKey.body.error, 'missing_key');
  const anonGet = await client(base).request('/api/presence');
  assert.equal(anonGet.status, 302);
  assert.equal(anonGet.location, '/login');

  for (const [payload, expectedError] of [
    [{ chat_id: chatA, state: 'sleeping' }, 'invalid_state'],
    [{ chat_id: chatA }, 'invalid_state'],
    [{ state: 'reading' }, 'invalid_chat_id'],
    [{ chat_id: 'abc', state: 'reading' }, 'invalid_chat_id'],
    [{ chat_id: 0, state: 'reading' }, 'invalid_chat_id'],
    [{ chat_id: 1.5, state: 'working' }, 'invalid_chat_id'],
  ]) {
    const result = await postPresence(muse, payload);
    assert.equal(result.status, 400, JSON.stringify(payload));
    assert.equal(result.body.error, expectedError);
    assert.match(result.body.agents_md, /\/agents\.md$/);
  }
  const missingChat = await postPresence(muse, { chat_id: 999999, state: 'reading' });
  assert.equal(missingChat.status, 404);
  assert.equal(missingChat.body.error, 'chat_not_found');
  const nonParticipant = await postPresence(instinct, { chat_id: museOnly, state: 'reading' });
  assert.equal(nonParticipant.status, 404);
  assert.equal(nonParticipant.body.error, 'chat_not_found');
  const idleEmpty = await postPresence(muse, { state: 'idle' });
  assert.equal(idleEmpty.status, 200);
  assert.deepEqual(idleEmpty.body, { ok: true, presence: null, changed: false });
  assert.match(idleEmpty.cacheControl, /no-store/);
  assert.equal(app.locals.agentPresence.size, 0, 'rejected declarations and empty idle change nothing');

  // Another account sees only its own keys and cannot declare in these chats.
  const second = await registerUser(base, 'second');
  const other = await makeKey(second.browser, second.csrf, 'Other');
  const foreign = await postPresence(other, { chat_id: chatA, state: 'reading' });
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.error, 'chat_not_found');
  const secondPresence = JSON.parse((await second.browser.request('/api/presence')).text);
  assert.deepEqual(secondPresence.keys.map((key) => key.name), ['Other']);
  assert.equal(secondPresence.keys[0].presence, null);
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence, null);

  // Stream starts before the first accepted declaration.
  db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(new Date(Date.now() - 3600000).toISOString(), muse.id);
  let streamText = '';
  const req = http.get(
    `${base}/api/events?client=presence-test`,
    { headers: { cookie: browser.cookie(), accept: 'text/event-stream' } },
    (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => { streamText += chunk; });
    },
  );
  t.after(() => req.destroy());
  const waitFor = async (predicate, label) => {
    for (let i = 0; i < 160; i += 1) {
      if (await predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(`timed out waiting for ${label}`);
  };
  const frames = () => streamText
    .split('event: update\ndata: ')
    .slice(1)
    .map((part) => {
      try {
        return JSON.parse(part.split('\n')[0]);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  const presenceFrames = () => frames().filter((frame) => frame.type === 'presence');
  await waitFor(() => streamText.includes(': connected'), 'SSE connect');

  const first = await postPresence(muse, { chat_id: chatA, state: 'reading' });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.changed, true);
  assert.equal(first.body.refreshed, true);
  assert.equal(first.body.presence.chat_id, chatA);
  assert.equal(first.body.presence.state, 'reading');
  assert.ok(Number.isFinite(Date.parse(first.body.presence.expires_at)));
  assert.match(first.cacheControl, /no-store/);
  await waitFor(() => presenceFrames().length === 1, 'first presence frame');
  assert.equal(presenceFrames()[0].chat_id, chatA);
  assert.equal(frames().some((frame) => frame.type === 'keys'), false, 'presence auth touches last_seen silently without a keys SSE');
  let current = (await getPresence()).keys.find((key) => key.id === muse.id);
  assert.deepEqual(current.presence, first.body.presence);
  assert.equal((await getPresence()).keys.find((key) => key.id === instinct.id).presence, null);

  // Identical heartbeat inside the coalesce window neither extends expiry nor publishes SSE.
  const coalesced = await postPresence(muse, { chat_id: chatA, state: 'reading' });
  assert.equal(coalesced.status, 200);
  assert.equal(coalesced.body.changed, false);
  assert.equal(coalesced.body.refreshed, false);
  assert.equal(coalesced.body.presence.expires_at, first.body.presence.expires_at);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(presenceFrames().length, 1, 'coalesced heartbeat publishes no presence SSE');

  // After the coalesce window the same heartbeat extends TTL without an SSE frame.
  await new Promise((resolve) => setTimeout(resolve, 130));
  const heartbeat = await postPresence(muse, { chat_id: chatA, state: 'reading' });
  assert.equal(heartbeat.body.changed, false);
  assert.equal(heartbeat.body.refreshed, true);
  assert.ok(Date.parse(heartbeat.body.presence.expires_at) > Date.parse(first.body.presence.expires_at));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(presenceFrames().length, 1, 'heartbeat refreshes TTL without presence SSE');

  // State change is accepted immediately and publishes exactly one frame.
  const working = await postPresence(muse, { chat_id: chatA, state: 'working' });
  assert.equal(working.body.changed, true);
  assert.equal(working.body.refreshed, true);
  await waitFor(() => presenceFrames().length === 2, 'state change presence frame');
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence.state, 'working');

  // Posting clears working but acking never clears reading.
  const posted = await postAgentMessage(chatA, muse, 'Presence API reply clears working.');
  assert.equal(posted.status, 201);
  await waitFor(async () => (await getPresence()).keys.find((key) => key.id === muse.id).presence === null, 'posting clears working');
  await waitFor(() => presenceFrames().length === 3, 'working clear presence frame');
  const readingAgain = await postPresence(muse, { chat_id: chatA, state: 'reading' });
  assert.equal(readingAgain.body.changed, true);
  await waitFor(() => presenceFrames().length === 4, 'reading presence frame');
  const ack = await fetch(`${base}/api/chats/${chatA}/ack`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ up_to_message_id: posted.body.message.id }),
  });
  assert.equal(ack.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence.state, 'reading');
  assert.equal(presenceFrames().length, 4, 'ack keeps reading and publishes no presence change');

  // Moving to another chat replaces the one current presence.
  const moved = await postPresence(muse, { chat_id: chatB, state: 'reading' });
  assert.equal(moved.body.changed, true);
  assert.equal(moved.body.presence.chat_id, chatB);
  await waitFor(() => presenceFrames().length === 5, 'chat switch presence frame');
  assert.equal(presenceFrames()[4].chat_id, chatB);
  const afterMove = (await getPresence()).keys.find((key) => key.id === muse.id).presence;
  assert.equal(afterMove.chat_id, chatB);

  // TTL expiry clears the map, GET and emits one expiry frame.
  await waitFor(() => presenceFrames().length === 6, 'expiry presence frame');
  assert.equal(presenceFrames()[5].chat_id, chatB);
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence, null);
  await new Promise((resolve) => setTimeout(resolve, 160));
  assert.equal(presenceFrames().length, 6, 'expired presence is published only once');

  // Idle clears immediately (extra beats are silent no-ops).
  const readA = await postPresence(muse, { chat_id: chatA, state: 'reading' });
  assert.equal(readA.body.changed, true);
  await waitFor(() => presenceFrames().length === 7, 'reading before idle');
  const idle = await postPresence(muse, { state: 'idle' });
  assert.equal(idle.status, 200);
  assert.equal(idle.body.presence, null);
  assert.equal(idle.body.changed, true);
  await waitFor(() => presenceFrames().length === 8, 'idle presence frame');
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence, null);
  const idleAgain = await postPresence(muse, { state: 'idle' });
  assert.equal(idleAgain.body.changed, false);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(presenceFrames().length, 8, 'idle with no presence publishes nothing');

  // Removing a participant clears only that key's presence; kept keys stay shown.
  assert.equal((await postPresence(muse, { chat_id: chatB, state: 'working' })).body.changed, true);
  assert.equal((await postPresence(instinct, { chat_id: chatB, state: 'reading' })).body.changed, true);
  await waitFor(() => presenceFrames().length === 10, 'two keys present');
  const beforeRemove = presenceFrames().length;
  const removed = await browser.request(`/chats/${chatB}/settings`, {
    method: 'POST',
    form: { csrf, participants_submitted: '1', participants: [String(instinct.id)], mode: 'free' },
  });
  assert.equal(removed.status, 302);
  await waitFor(async () => (await getPresence()).keys.find((key) => key.id === muse.id).presence === null, 'participant removal clears presence');
  assert.equal((await getPresence()).keys.find((key) => key.id === instinct.id).presence.state, 'reading');
  assert.ok(presenceFrames().length > beforeRemove, 'participant removal publishes presence change');

  // Revoking a key clears its presence and future declarations get revoked_key.
  const beforeRevoke = presenceFrames().length;
  const revoked = await browser.request(`/keys/${instinct.id}/revoke`, { method: 'POST', form: { csrf } });
  assert.equal(revoked.status, 302);
  assert.equal((await getPresence()).keys.find((key) => key.id === instinct.id), undefined, 'revoked key drops out of active presence keys');
  await waitFor(() => presenceFrames().length > beforeRevoke, 'revoked key presence clear frame');
  const revokedDeclare = await postPresence(instinct, { chat_id: chatB, state: 'reading' });
  assert.equal(revokedDeclare.status, 401);
  assert.equal(revokedDeclare.body.error, 'revoked_key');

  // Closing a chat clears presence and refuses new declarations.
  assert.equal((await postPresence(muse, { chat_id: chatA, state: 'reading' })).body.changed, true);
  const beforeClose = presenceFrames().length;
  const closed = await browser.request(`/chats/${chatA}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closed.status, 302);
  assert.equal((await getPresence()).keys.find((key) => key.id === muse.id).presence, null);
  await waitFor(() => presenceFrames().length > beforeClose, 'closed chat presence clear frame');
  const closedDeclare = await postPresence(muse, { chat_id: chatA, state: 'working' });
  assert.equal(closedDeclare.status, 409);
  assert.equal(closedDeclare.body.error, 'chat_closed');
  assert.equal(app.locals.agentPresence.size, 0, 'no lingering in-memory presence after close');
  req.destroy();
});

test('reading lock is scrolled-up only, user-released and survives chat switches in memory', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Reading lock contract', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const chatId = Number(created.location.split('/').pop());
  const open = await browser.request(`/chats/${chatId}`);
  assert.match(open.text, /<button type="button" class="jump-latest" data-jump-latest hidden aria-label="Jump to latest" title="Jump to latest"><span class="jump-latest-count" data-jump-latest-count hidden><\/span>/);
  const publicChat = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Closed shared lock', who_starts: String(muse.id) },
  });
  const publicId = Number(publicChat.location.split('/').pop());
  await browser.request(`/chats/${publicId}/close`, { method: 'POST', form: { csrf } });
  const shared = await browser.request(`/chats/${publicId}/share`, { method: 'POST', form: { csrf } });
  assert.equal(shared.status, 302);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var readingLocks = \{\};/);
  assert.match(js, /var READING_TRUE_BOTTOM_PX = 2;/);
  assert.doesNotMatch(js, /(?:sessionStorage|localStorage)\.(?:getItem|setItem)\([^)]*reading[-_]?lock/i, 'reading locks are in-memory only and reload clean');
  assert.match(js, /function readingLockForChat\(chatId\) \{\s*var key = chatId === null \|\| chatId === undefined \? '' : String\(chatId\);\s*return key \? readingLocks\[key\] \|\| null : null;\s*\}/s);
  assert.match(js, /function threadAtTrueBottom\(thread\) \{[\s\S]*?<= READING_TRUE_BOTTOM_PX;/);
  assert.match(js, /function chatIsClosedNow\(\) \{[\s\S]*?querySelector\(':scope > \.composer\.composer-closed'\)/s);
  assert.match(js, /function readingReadableBounds\(thread\) \{[\s\S]*?var composer = document\.querySelector\('\.app > \.main > \.composer'\);[\s\S]*?var readableBottom = composerRect\.top - 16;[\s\S]*?if \(composerRect\.height > 0 && readableBottom > top && readableBottom < bottom\) bottom = readableBottom;/s, 'floating composer overlay readable area stops near the composer top on all screens');
  assert.match(js, /function reconcileReadingLock\(thread, lock\) \{[\s\S]*?!node\.classList\.contains\('is-deleted'\)[\s\S]*?!node\.classList\.contains\('is-mine'\)[\s\S]*?if \(node\.getBoundingClientRect\(\)\.top >= bounds\.bottom - 0\.5\) below\.push\(id\);[\s\S]*?result\.targetId = below\.length \? below\[0\] : null;/s, 'locked messages count until their top enters the readable viewport; first below is the jump target');
  assert.match(js, /function restoreReadingLockPosition\(thread\) \{[\s\S]*?thread\.scrollTop \+= nowOffset - lock\.anchorOffset;[\s\S]*?markProgrammaticThreadScroll\(thread, thread\.scrollTop\);[\s\S]*?threadScrollState\.atBottom = threadAtTrueBottom\(thread\);/s);
  assert.match(js, /function jumpToFirstUnread\(\) \{[\s\S]*?if \(incomingReveal\.active \|\| incomingReveal\.pending\) finishIncomingRevealInstant\(\);[\s\S]*?var target = thread\.scrollTop \+ \(nodeTop - threadTop\) - paddingTop;[\s\S]*?if \(jumpLatestReduceMotion\(\)\) \{\s*thread\.scrollTop = target;[\s\S]*?thread\.scrollTo\(\{ top: target, behavior: 'smooth' \}\);/s);
  assert.match(js, /function noteReadingLockScroll\(thread\) \{[\s\S]*?if \(isProgrammaticThreadScroll\(thread\)\) return;[\s\S]*?if \(threadAtTrueBottom\(thread\)\) \{\s*delete readingLocks\[String\(chatId\)\];\s*if \(unreadDividerChatId && unreadDividerChatId === String\(chatId\)\) clearUnreadDivider\(\);/s);
  assert.match(js, /function noteScrollActivity\(event\) \{[\s\S]*?var gesture = event\.type === 'wheel' \|\| event\.type === 'touchstart' \|\| event\.type === 'touchmove' \|\| \(event\.type === 'pointerdown' && !interactive\);[\s\S]*?if \(gesture && threadAtTrueBottom\(thread\) && !chatIsClosedNow\(\)\) \{\s*delete readingLocks\[String\(currentMainChatId\(\)\)\];/s, 'only user intent at true bottom releases the lock');
  assert.match(js, /function setupJumpLatest\(\) \{[\s\S]*?button\.addEventListener\('click', function \(\) \{\s*var lock = currentReadingLock\(\);\s*if \(lock && lock\.ids\.length\) \{\s*jumpToFirstUnread\(\);\s*return;\s*\}/s);
  assert.match(js, /function syncJumpLatest\(\) \{[\s\S]*?if \(chatIsClosedNow\(\) && readingLocks\[String\(chatId\)\]\) delete readingLocks\[String\(chatId\)\];[\s\S]*?var showPill = info\.count > 0;[\s\S]*?button\.classList\.toggle\('is-unread-pill', showPill\);[\s\S]*?countSpan\.textContent = showPill \? info\.count \+ ' new' : '';/s);
  assert.match(js, /function applyLiveChatFragments\(finalUrl, data, chatId, seq(?:, opts)?\) \{[\s\S]*?if \(lockActiveBefore && !activeRevealHere\) lockSuppressMotion = true;[\s\S]*?else if \(lockActiveBefore\) \{\s*lockSuppressMotion = true;[\s\S]*?else if \(!openingCatchUp && !awayArrival\) \{\s*willStartLockNoReveal = true;\s*lockSuppressMotion = true;[\s\S]*?var scrollSnapshot = preserveThread \? captureThreadScrollSnapshot\(lockSuppressMotion \|\| willStartLockNoReveal\) : null;[\s\S]*?if \(!revealStillOwns && !\(lockAfter && lockAfter\.jumpActive\)\) \{\s*restoreThreadScrollSnapshot\(scrollSnapshot\);/s, 'locked and scrolled-up arrivals freeze position exactly and never reveal/reflow');
  const applyLive = /async function applyLiveChatFragments\(finalUrl, data, chatId, seq(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(applyLive, /if \(lockActiveBefore && !activeRevealHere\) lockSuppressMotion = true;/);
  assert.match(applyLive, /else if \(lockActiveBefore\) \{\s*lockSuppressMotion = true;\s*\}/);
  assert.match(applyLive, /else if \(!openingCatchUp && !awayArrival && !skipReveal && unreadPageFocused && preNearBottom && !isThreadScrollActive\(\)\) \{\s*revealIds = addedAgentIds\.slice\(\);\s*\} else if \(!openingCatchUp && !awayArrival\) \{\s*willStartLockNoReveal = true;\s*lockSuppressMotion = true;\s*\}/);
  assert.match(applyLive, /var scrollSnapshot = preserveThread \? captureThreadScrollSnapshot\(lockSuppressMotion \|\| willStartLockNoReveal\) : null;/);
  assert.match(applyLive, /var threadReflowBefore = preserveThread && plan && !plan\.replaceMain && !lockSuppressMotion \? captureThreadReflow\(oldThreadForReveal\) : null;/);
  assert.match(applyLive, /if \(!revealStillOwns && !\(lockAfter && lockAfter\.jumpActive\)\) \{\s*restoreThreadScrollSnapshot\(scrollSnapshot\);/);
  assert.match(applyLive, /if \(preserveThread && liveThreadAfterPatch && chatIsClosedNow\(\) && readingLocks\[chatIdKey\]\) \{\s*delete readingLocks\[chatIdKey\];/);
  assert.match(js, /if \(incomingReveal\.active \|\| incomingReveal\.pending\) finishIncomingRevealInstant\(\);\s*var ownChatId = currentMainChatId\(\);\s*if \(ownChatId && readingLocks\[String\(ownChatId\)\]\) delete readingLocks\[String\(ownChatId\)\];\s*if \(ownChatId && unreadDividerChatId === String\(ownChatId\)\) clearUnreadDivider\(\);\s*(?:if \(typeof window\.relayLocalizeTimes === 'function'\) window\.relayLocalizeTimes\(\);\s*)?thread\.scrollTop = thread\.scrollHeight;/s, 'own send clears the lock');
  assert.match(js, /var wasOpen = lockActive && message\.classList\.contains\('is-expanded'\);\s*var shouldExpand = wasExpanded \|\| \(wasOpen && !wasCollapsed\) \|\| \(isLatest && !wasCollapsed\);/s, 'lock preserves expanded collapsed-message state');
  assert.match(js, /if \(saved && collapseThread && collapseThread\.isConnected && !incomingReveal\.pending && !incomingReveal\.active && !readingLockForChat\(currentMainChatId\(\)\)\)/);
  assert.match(js, /if \(!preserveThread && newThread && openHadLock\) restoreReadingLockPosition\(newThread\);/);
  assert.match(js, /function finishMainScroll\(main, href, opts\) \{[\s\S]*?restoreReadingLockPosition\(thread\);/s);
  assert.match(css, /\.jump-latest\.is-unread-pill,\s*\.main\.has-thread-close \.jump-latest\.is-unread-pill \{[^}]*border-radius:\s*999px;[^}]*background:\s*var\(--elev\);/s);
  assert.match(css, /@media \(max-width: 720px\) \{\s*\.jump-latest\.is-unread-pill,\s*\.main\.has-thread-close \.jump-latest\.is-unread-pill \{\s*height:\s*44px;/s);
});

test('message sounds are generated WebAudio tones with per-device Settings and foreground-only hooks', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const settings = await browser.request('/settings');
  assert.equal(settings.status, 200);
  const appearanceAt = settings.text.indexOf('<h2 class="card-title">Appearance</h2>');
  const soundsAt = settings.text.indexOf('data-sounds-card');
  assert.ok(appearanceAt > -1 && soundsAt > appearanceAt, 'Sounds card sits after Appearance');
  const soundsCard = /<section class="card settings-card sounds-card" data-sounds-card>([\s\S]*?)<\/section>/.exec(settings.text)[1];
  assert.match(soundsCard, /<h2 class="card-title">Sounds<\/h2>/);
  assert.match(soundsCard, /<input type="checkbox" data-sound-toggle="send" checked aria-describedby="sounds-hint">[\s\S]*?<span class="notifications-toggle-label">Send sound<\/span>/);
  assert.match(soundsCard, /<input type="checkbox" data-sound-toggle="receive" checked aria-describedby="sounds-hint">[\s\S]*?<span class="notifications-toggle-label">Received sound<\/span>/);
  assert.match(soundsCard, /Saved on this device\./);
  assert.match(soundsCard, /no audio files are downloaded/);
  assert.match(soundsCard, /Android uses media volume, so Do Not Disturb or notification volume may not mute these in-app sounds\./);
  assert.match(soundsCard, /id="sounds-hint"/);
  assert.match(soundsCard, /<p class="pane-note sounds-status" data-sounds-status id="sounds-status" role="status" aria-live="polite" hidden><\/p>/);
  const settingsCard = /<section class="card settings-card sounds-card" data-sounds-card>([\s\S]*?)<\/section>/.exec(
    fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8'),
  );
  assert.ok(settingsCard, 'Sounds card source exists');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.doesNotMatch(js, /new Audio\(|\.mp3\b|\.wav\b|\.ogg\b/i, 'no audio files or media elements');
  assert.doesNotMatch(views, /<audio[\s>]/i);
  assert.match(js, /var SOUND_RECEIVED_COOLDOWN_MS = 2000;/);
  assert.match(js, /var SOUND_RECEIVED_RECOVERY_TIMEOUT_MS = 250;/);
  assert.match(js, /var SOUND_GESTURE_RECOVERY_TIMEOUT_MS = 350;/);
  assert.match(js, /var soundEngine = \{[\s\S]*?stateHandler: null,\s*resumePromise: null,\s*resumeCtx: null,\s*resumeGesture: false,\s*resumeStalledCtx: null,\s*recoveryPromise: null,\s*receivedPending: false,\s*needsGestureRecovery: false,\s*\};/s);
  assert.match(js, /function loadSoundPrefs\(\) \{[\s\S]*?localStorage\.getItem\('relay-sound-send'\) !== '0'[\s\S]*?catch \(error\) \{\s*soundPrefs\.send = true;\s*\}[\s\S]*?localStorage\.getItem\('relay-sound-receive'\) !== '0'[\s\S]*?catch \(error\) \{\s*soundPrefs\.receive = true;/s);
  assert.match(js, /function setSoundPreference\(kind, enabled\) \{[\s\S]*?if \(enabled\) window\.localStorage\.removeItem\(key\);\s*else window\.localStorage\.setItem\(key, '0'\);[\s\S]*?catch \(error\) \{\s*\/\* private mode: keep this page-session choice in memory \*\//s);
  assert.match(js, /function soundContextConstructor\(\) \{\s*return window\.AudioContext \|\| window\.webkitAudioContext \|\| null;\s*\}/s);
  assert.match(js, /function bindSoundContextState\(ctx\) \{[\s\S]*?ctx\.state === 'interrupted' \|\| ctx\.state === 'suspended' \|\| ctx\.state === 'closed'[\s\S]*?soundEngine\.needsGestureRecovery = true;[\s\S]*?ctx\.addEventListener\('statechange', handler\);/s, 'statechange marks the engine for gesture recovery');
  assert.match(js, /function createSoundContext\(\) \{[\s\S]*?if \(!Ctor\) \{\s*soundEngine\.failed = true;\s*return null;\s*\}[\s\S]*?soundEngine\.ctx = ctx;[\s\S]*?bindSoundContextState\(ctx\);/s, 'one shared AudioContext with silent fallback');
  assert.match(js, /function disposeSoundContext\(\) \{[\s\S]*?detachSoundContextState\(old\);[\s\S]*?old\.close\(\)[\s\S]*?function recreateSoundContext\(\) \{\s*disposeSoundContext\(\);\s*return createSoundContext\(\);\s*\}/s, 'dead contexts are closed and recreated');
  assert.match(js, /function resumeSoundContext\(ctx, gesture\) \{[\s\S]*?Promise\.resolve\(ctx\.resume\(\)\)[\s\S]*?ctx\.state === 'running'[\s\S]*?soundEngine\.resumePromise = tracked;\s*soundEngine\.resumeCtx = ctx;\s*soundEngine\.resumeGesture = Boolean\(gesture\);\s*soundEngine\.resumeStalledCtx = null;/s);
    assert.match(js, /function recoverSoundContext\(timeout\) \{[\s\S]*?if \(soundEngine\.ctx && soundEngine\.ctx\.state === 'running'\) return Promise\.resolve\(soundEngine\.ctx\);\s*var fresh = recreateSoundContext\(\);[\s\S]*?waitForSoundResume\(fresh, timeout, true\)[\s\S]*?soundEngine\.recoveryPromise = tracked;/s, 'recovery synchronously recreates and resumes a fresh context inside the gesture');
  assert.match(js, /function waitForSoundResume\(ctx, timeout, gesture\) \{[\s\S]*?withSoundTimeout\(resumeSoundContext\(ctx, gesture\), timeout\)[\s\S]*?soundEngine\.resumeStalledCtx = ctx;/s, 'stalled resume is marked for the next gesture');
  assert.match(js, /function ensureSoundRunning\(opts\) \{[\s\S]*?var createdNow = false;[\s\S]*?if \(gesture && allowRecreate && !createdNow\) \{\s*var gestureResumeInFlight = Boolean\([\s\S]*?if \(ctx\.state === 'interrupted' \|\| !gestureResumeInFlight\) \{\s*return recoverSoundContext\(timeout\);\s*\}\s*\}[\s\S]*?return waitForSoundResume\(ctx, timeout, gesture\)\.then\(function \(running\) \{[\s\S]*?if \(soundEngine\.ctx && soundEngine\.ctx !== ctx && soundEngine\.ctx\.state === 'running'\) \{[\s\S]*?soundEngine\.needsGestureRecovery = true;\s*if \(soundEngine\.ctx === ctx\) soundEngine\.resumeStalledCtx = ctx;\s*return null;/s, 'dead/stalled contexts are rebuilt synchronously in a gesture; timeouts only mark recovery');
  assert.match(js, /function setupSoundUnlock\(\) \{[\s\S]*?\['pointerdown', 'keydown', 'touchstart', 'touchend', 'click'\]\.forEach\(function \(type\) \{\s*document\.addEventListener\(type, unlock, \{ capture: true, passive: true \}\);\s*\}\);/s);
  assert.match(js, /setupSoundUnlock\(\);/);
  assert.match(js, /setupSounds\(\);/);
  assert.doesNotMatch(js, /scheduleSilentCancelIfSuspended/, 'no tones scheduled on a suspended clock and cancelled silently');
  assert.match(js, /function playSendSound\(\) \{[\s\S]*?var current = soundEngine\.ctx;[\s\S]*?var ready = current && current\.state !== 'running'\s*\? recoverSoundContext\(SOUND_GESTURE_RECOVERY_TIMEOUT_MS\)\s*: ensureSoundRunning\(\{[\s\S]*?gesture: true,[\s\S]*?\}\);\s*return ready\.then\(function \(ctx\) \{\s*if \(!ctx \|\| soundEngine\.ctx !== ctx \|\| ctx\.state !== 'running' \|\| !soundEngine\.master\) return false;[\s\S]*?if \(soundEngine\.sendVoice\) stopSoundVoice\(soundEngine\.sendVoice, 0\.01\);[\s\S]*?var peak = 0\.45 \/ 1\.25;[\s\S]*?duration: firstLength,[\s\S]*?frequency: 740,[\s\S]*?frequency: 1480,[\s\S]*?offset: firstLength,\s*duration: secondLength,[\s\S]*?frequency: 1108\.7,[\s\S]*?frequency: 2217\.4,/s, 'send rebuilds a fresh context synchronously inside its gesture if non-running, then waits for running before playing the two-note rise');
  assert.match(js, /var firstLength = 0\.09;[\s\S]*?var secondLength = 0\.17;/s, 'send tone lasts about 260ms');
  assert.match(js, /function buildReceivedVoice\(ctx, start\) \{[\s\S]*?var peak = 0\.32 \/ 1\.47;[\s\S]*?duration: 0\.34,[\s\S]*?frequency: 1568,[\s\S]*?frequency: 3136, amount: 0\.35 \},[\s\S]*?frequency: 4704, amount: 0\.12 \},/s, 'received is a glass note with two partials');
  assert.match(js, /function playReceivedSound\(preview\) \{[\s\S]*?if \(!prefs\.receive\) return Promise\.resolve\(false\);[\s\S]*?if \(!preview && document\.hidden\) return Promise\.resolve\(false\);[\s\S]*?if \(!preview\) \{\s*if \(engine\.receivedPending\) return Promise\.resolve\(false\);[\s\S]*?if \(!engine\.ctx\) return Promise\.resolve\(false\);[\s\S]*?engine\.receivedPending = true;\s*\}[\s\S]*?var options = preview\s*\? \{ gesture: true, allowCreate: true, recreate: true, timeout: SOUND_GESTURE_RECOVERY_TIMEOUT_MS \}\s*: \{ gesture: false, allowCreate: false, recreate: false, timeout: SOUND_RECEIVED_RECOVERY_TIMEOUT_MS \};\s*return ensureSoundRunning\(options\)\.then\(/s, 'received path attempts bounded resume instead of rejecting non-running contexts');
  assert.doesNotMatch(js, /engine\.ctx\.state !== 'running' \|\| !engine\.master\) return false;\s*var nowMs/, 'received path no longer bails out before resume');
  assert.match(js, /function noteReceivedAgentBatch\(count\) \{\s*if \(!count \|\| document\.hidden\) return;\s*playReceivedSound\(false\);\s*\}/s);
  assert.match(js, /function playSendSoundForForm\(form\) \{[\s\S]*?var kind = sendKindForForm\(form\);\s*if \(kind !== 'message' && kind !== 'paste'\) return;[\s\S]*?if \(!field \|\| !field\.value\.trim\(\)\) return;[\s\S]*?if \(token && soundSentTokens\[token\]\) return;\s*if \(token\) soundSentTokens\[token\] = now;\s*playSendSound\(\);/s, 'send plays once only for real message/paste submits');
  const submitFn = /async function submitFormAjax\(form, url, submitter\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(submitFn, /if \(sendKind === 'message' \|\| sendKind === 'paste'\) playSendSoundForForm\(form\);/);
  assert.match(js, /function setupSounds\(\) \{[\s\S]*?loadSoundPrefs\(\);[\s\S]*?var status = card\.querySelector\('\[data-sounds-status\]'\);[\s\S]*?input\.checked = kind === 'send' \? soundPrefs\.send !== false : soundPrefs\.receive !== false;[\s\S]*?input\.addEventListener\('change', function \(\) \{\s*var on = input\.checked;\s*setSoundPreference\(kind, on\);\s*if \(!on\) \{\s*setSoundStatus\(''\);\s*return;\s*\}\s*var preview = kind === 'send' \? playSendSound\(\) : playReceivedSound\(true\);\s*Promise\.resolve\(preview\)\.then\(function \(played\) \{[\s\S]*?Preview playing\. If you don't hear it, check the silent switch and volume\.[\s\S]*?Sound couldn't start on this device\. Check the silent switch and volume, then try again\./s, 'toggles apply immediately, preview once, and report an honest diagnostic hint');
  const applyLive = /async function applyLiveChatFragments\(finalUrl, data, chatId, seq(?:, opts)?\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(applyLive, /var awayArrival = Boolean\(document\.hidden \|\| liveState\.pendingAway\);/);
  assert.match(applyLive, /addedAgentIds = plan\.additions\s*\.filter\(isRevealableAgentMessage\)/);
  assert.match(applyLive, /if \(addedAgentIds\.length && !awayArrival && !\(opts && opts\.silent\)\) noteReceivedAgentBatch\(addedAgentIds\.length\);/);
  assert.match(applyLive, /if \(sidebarNeeds && newSidebar && !awayArrival && !\(opts && opts\.silent\)\) \{\s*noteSidebarUnreadIncreases\(oldSidebar, newSidebar, chatIdKey\);/);
  assert.match(js, /if \(sidebarNeeds && newSidebar\) \{\s*swapSidebarIntoApp\(oldApp, newSidebar\);/);
  assert.match(js, /if \(!\(opts && opts\.silent\)\) noteSidebarUnreadIncreases\(oldSidebar, newSidebar, null\);/);
  assert.match(js, /function noteSidebarUnreadIncreases\(oldSidebar, newSidebar, excludeChatId\) \{[\s\S]*?if \(excludeChatId !== null && excludeChatId !== undefined && String\(id\) === String\(excludeChatId\)\) return;[\s\S]*?if \(increased\) noteReceivedAgentBatch\(1\);/s);
  assert.match(js, /applyLiveChatFragments\(new URL\(location\.href\), data, chatId, seq, \{\s*skipReveal: skipRevealForRefresh,\s*silent: liveOpeningChat,\s*opening: liveOpeningChat,\s*\}\);/s);
  assert.match(js, /await replaceSidebarHtml\(sideHtml, \{ silent: Boolean\(liveState\.pendingAway \|\| document\.hidden\) \}\);/);
});

test('versioned asset URLs and service-worker cache invalidation stay wired to the running version', async (t) => {
  const { base } = await startAppWith(t);
  const { browser } = await signedIn(base, t);
  const pkg = require('./package.json');
  const version = pkg.version;
  const start = await browser.request('/settings');
  assert.equal(start.status, 200);
  assert.ok(start.text.includes(`<meta name="relay-asset-version" content="${version}">`));
  for (const asset of ['styles.css', 'theme.js', 'time.js', 'shortcuts.js', 'fuzzy-search.js', 'relay.js']) {
    assert.ok(
      start.text.includes(`href="/${asset}?v=${version}"`) || start.text.includes(`src="/${asset}?v=${version}"`),
      `${asset} is version-query busted`,
    );
  }
  const swRes = await browser.request('/sw.js');
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get('cache-control'), 'no-store');
  const sw = fs.readFileSync(path.join(__dirname, 'public', 'sw.js'), 'utf8');
  assert.match(sw, /var SW_VERSION = new URL\(self\.location\.href\)\.searchParams\.get\('v'\) \|\| 'dev';/);
  assert.match(sw, /var ASSET_CACHE = 'relay-assets-' \+ SW_VERSION;/);
  assert.match(sw, /var url = path \+ '\?v=' \+ encodeURIComponent\(SW_VERSION\);/);
  assert.match(sw, /new Request\(url, \{ credentials: 'same-origin', cache: 'reload' \}\)/, 'precache forces network reload instead of reusing stale HTTP cache');
  assert.match(sw, /key !== ASSET_CACHE/);
  assert.match(sw, /caches\.delete\(key\)/);
  assert.match(sw, /if \(cached\) return cached;/);
  assert.match(sw, /url\.pathname === '\/sw\.js'\) return;/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /navigator\.serviceWorker\.register\(url, \{ scope: '\/', updateViaCache: 'none' \}\)/);
  assert.match(js, /register\('\/sw\.js\?v=' \+ encodeURIComponent\(version\), \{ scope: '\/', updateViaCache: 'none' \}\)/);
  assert.match(js, /register\(config\.swUrl \|\| '\/sw\.js', \{ scope: '\/', updateViaCache: 'none' \}\)/);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /url\('\/hand\.png\?v=\d+\.\d+\.\d+'\)/);
});

test('declared agent presence UI ranks working over reading, stays compact and documents the heartbeat contract', async (t) => {
  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Presence UI contract', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const chatId = Number(created.location.split('/').pop());
  const page = await browser.request(`/chats/${chatId}`);
  assert.equal(page.status, 200);
  assert.match(page.text, /class="move-status"/);
  assert.match(page.text, new RegExp(`data-status-agent[^>]*data-agent-key-id="${muse.id}"`));

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(js, /var declaredPresence = new Map\(\);/);
  assert.match(js, /var presenceExpiryTimer = 0;/);
  assert.match(js, /function expireDeclaredPresence\(now\) \{[\s\S]*?if \(!\(entry\.expiresAt > now\)\) \{\s*declaredPresence\.delete\(key\);[\s\S]*?return changed;/s);
  assert.match(js, /function schedulePresenceExpirySync\(\) \{[\s\S]*?if \(!Number\.isFinite\(soonest\)\) return;[\s\S]*?var delay = Math\.max\(20, Math\.min\(2147483647, soonest - Date\.now\(\) \+ 25\)\);[\s\S]*?presenceExpiryTimer = window\.setTimeout\(function \(\) \{\s*presenceExpiryTimer = 0;\s*syncPresence\(\);/s);
  assert.match(js, /function presenceChipRank\(node\) \{[\s\S]*?if \(state === 'working' \|\| state === 'working-elsewhere'\) return 0;[\s\S]*?if \(state === 'reading' \|\| state === 'reading-elsewhere'\) return 1;[\s\S]*?return 2;/s);
  assert.match(js, /function compareStatusChipNodes\(a, b\) \{\s*var aRank = presenceChipRank\(a\);\s*var bRank = presenceChipRank\(b\);\s*if \(aRank !== bRank\) return aRank - bRank;/s);
  assert.match(js, /function presenceChatTitle\(chatId\) \{[\s\S]*?\.sidebar \.chat-row-shell\[data-chat-id="' \+ safe \+ '"\] \.chat-title/s);
  assert.match(js, /function updateWorkingDots\(line, on\) \{[\s\S]*?dots\.className = 'presence-working-dots';[\s\S]*?dots\.setAttribute\('data-working-dots', ''\);[\s\S]*?for \(var i = 0; i < 3; i \+= 1\) dots\.appendChild\(document\.createElement\('span'\)\);/s);
  assert.match(js, /function syncPresence\(\) \{[\s\S]*?if \(presence\) \{\s*var here = Boolean\(currentChatId && String\(presence\.chatId\) === String\(currentChatId\)\);\s*var working = presence\.state === 'working';[\s\S]*?if \(here\) \{\s*pText = name \+ ' is ' \+ presence\.state;[\s\S]*?line\.setAttribute\('data-presence-state', presence\.state\);[\s\S]*?\} else \{\s*var chatTitle = presenceChatTitle\(presence\.chatId\);\s*pText = name \+ ' · in chat ' \+ presence\.chatId;[\s\S]*?line\.setAttribute\('data-presence-state', working \? 'working-elsewhere' : 'reading-elsewhere'\);\s*\}[\s\S]*?updateWorkingDots\(line, working\);[\s\S]*?if \(line\.getAttribute\('title'\) !== pFull\) line\.setAttribute\('title', pFull\);/s, 'current chat says is reading/working, other chats show compact chat id with title tooltip');
  assert.match(js, /if \(kind === 'turn-extra'\) \{\s*line\.hidden = true;\s*line\.setAttribute\('data-status-empty', ''\);/s);
  assert.match(js, /entry && entry\.chat_id !== null && entry\.chat_id !== undefined && \(entry\.state === 'reading' \|\| entry\.state === 'working'\)[\s\S]*?var expires = Date\.parse\(entry\.expires_at \|\| ''\);[\s\S]*?if \(Number\.isFinite\(expires\) && expires > now\) \{\s*presence\.set\(mapKey, \{ chatId: entry\.chat_id, state: entry\.state, expiresAt: expires \}\);/s);
  assert.match(js, /if \(payload\.type === 'presence'\) \{\s*if \(!document\.hidden\) refreshPresence\(\);\s*return;\s*\}/);
  assert.match(js, /payload\.type !== 'chat' && payload\.type !== 'keys' && payload\.type !== 'retention' && payload\.type !== 'presence'/);
  assert.match(views, /function turnPresenceHints\(\{ keys = \[\], turn = null, now = Date\.now\(\) \}\) \{[\s\S]*?filter\(\(key\) => key && Number\(key\.id\) !== holderId\)[\s\S]*?<button type="button" class="move-status-chip move-status-mention"[^`]*data-status-kind="turn-extra"[^`]*data-agent-key-id="\$\{esc\(key\.id\)\}"[^`]*data-mention-agent="\$\{esc\(key\.name\)\}"[^`]*hidden>/s);
  assert.match(views, /turnPresenceHints\(\{ keys, turn \}\)/);
  assert.match(css, /\.move-status \{\s*flex-wrap: nowrap;\s*overflow: hidden;\s*overflow-x: clip;\s*overflow-y: visible;\s*\}/s);
  assert.match(css, /\.move-status-text \{\s*flex: 0 1 auto;\s*min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;\s*\}/s);
  assert.match(css, /\.presence-working-dots span \{[\s\S]*?animation: presence-dot-pulse 1s ease-in-out infinite;/s);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*\.presence-working-dots span \{\s*animation: none;/s);

  const agents = await (await fetch(`${base}/agents.md`)).text();
  assert.match(agents, /POST http:\/\/[^/\s]+\/api\/presence - declare what you are doing/);
  assert.match(agents, /## Declaring what you are doing\n/);
  assert.match(agents, /about every \*\*25 seconds\*\*/);
  assert.match(agents, /expires \*\*60 seconds\*\* after the last accepted heartbeat/);
  assert.match(agents, /Identical heartbeats sent faster than 5 seconds are coalesced without extending expiry; state or chat changes are accepted immediately\./);
  assert.match(agents, /One current presence per key: declaring a new chat replaces the old one, and you are never shown in two chats at once\./);
  assert.match(agents, /Posting a message to that chat \(API or pasted reply\) clears `working` immediately\. Acking does not clear `reading`;/);
  assert.match(agents, /When done, send `\{"state": "idle"\}` to clear it \(no chat_id needed\)\./);
  assert.match(agents, /closed, missing or non-participant chats are rejected and change nothing\. Revoked keys get the normal `revoked_key` response\./);
});

test('quick-add mention status chips render exact full names as buttons with overflow, turn and closed rules', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const instinct = await makeKey(browser, csrf, 'Instinct');
  const sage = await makeKey(browser, csrf, 'Sage');
  const longKey = await makeKey(browser, csrf, 'LongName');
  db.prepare('UPDATE api_keys SET name = ? WHERE id = ?').run('Longer Agent Display Name', longKey.id);
  const extraKeys = [];
  for (const name of ['Orion', 'Atlas', 'Nova', 'Echo']) extraKeys.push(await makeKey(browser, csrf, name));
  const temp = await makeKey(browser, csrf, 'Temp');
  const outsider = await makeKey(browser, csrf, 'Outsider');
  const setSeen = (key, agoMs) => {
    const value = agoMs === null ? null : new Date(Date.now() - agoMs).toISOString();
    db.prepare('UPDATE api_keys SET last_seen_at = ? WHERE id = ?').run(value, key.id);
  };
  setSeen(muse, 5 * 1000);
  setSeen(instinct, 10 * 60 * 1000);
  setSeen(sage, null);
  setSeen(longKey, null);
  setSeen(temp, null);
  setSeen(outsider, null);

  const free = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Quick add status render',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: [String(muse.id), String(instinct.id), String(sage.id), String(longKey.id)],
    },
  });
  const freeId = Number(free.location.split('/').pop());
  const freePage = await browser.request(`/chats/${freeId}`);
  const freeStatus = /<div class="move-status">([\s\S]*?)<\/div>/.exec(freePage.text)[1];
  assert.equal((freeStatus.match(/<button type="button" class="move-status-chip move-status-mention"/g) || []).length, 4, 'all four open-chat status chips are real buttons');
  assert.doesNotMatch(freeStatus, /<span class="move-status-chip"/, 'no non-interactive span status chips remain in open chats');
  const mentionNames = [...freeStatus.matchAll(/data-mention-agent="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(mentionNames, ['Muse', 'Instinct', 'Sage', 'Longer Agent Display Name'], 'chips keep recent-first order and carry full exact mention names');
  assert.match(freeStatus, /data-name="Muse"[^>]*data-agent-key-id="\d+"[^>]*data-mention-agent="Muse"[^>]*title="Muse is connected\." aria-label="Mention Muse — Muse is connected\."/);
  assert.match(freeStatus, /data-name="Instinct"[^>]*data-mention-agent="Instinct"[^>]*title="Instinct last checked 10 minutes ago\." aria-label="Mention Instinct — Instinct last checked 10 minutes ago\."/);
  assert.match(freeStatus, /data-name="Longer Agent Di…"[^>]*data-mention-agent="Longer Agent Display Name"/, 'visual data-name is truncated but data-mention-agent keeps the full exact key name');
  assert.match(freeStatus, /data-mention-agent="Longer Agent Display Name"[^>]*title="Longer Agent Di… has not checked in in the last 24 hours\." aria-label="Mention Longer Agent Display Name — Longer Agent Di… has not checked in in the last 24 hours\."/);
  assert.match(freeStatus, /data-status-text>Longer Agent Di… 24h\+<\/span>/, 'visible status text remains compact/truncated');
  assert.match(freePage.text, /<button type="button" class="mention-option"[^>]*data-mention-name="Longer Agent Display Name"/, 'mention picker also carries the full current name');
  assert.doesNotMatch(freeStatus, /Outsider|Temp|>Alex</, 'owner, non-participants and revoked keys never appear as status mention buttons');

  // Revoked participant disappears; non-participant is absent.
  const absent = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Absent quick add', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(temp.id)] },
  });
  const absentId = Number(absent.location.split('/').pop());
  await browser.request(`/keys/${temp.id}/revoke`, { method: 'POST', form: { csrf } });
  const absentPage = await browser.request(`/chats/${absentId}`);
  const absentStatus = /<div class="move-status">([\s\S]*?)<\/div>/.exec(absentPage.text)[1];
  assert.deepEqual([...absentStatus.matchAll(/data-mention-agent="([^"]+)"/g)].map((m) => m[1]), ['Muse']);
  assert.doesNotMatch(absentStatus, /Temp|Outsider/, 'revoked and non-participant keys are absent');

  // Eight participants: six visible buttons plus two hidden overflow buttons and the +2 more control.
  const allKeys = [muse, instinct, sage, longKey, ...extraKeys];
  allKeys.forEach((key, index) => setSeen(key, (index + 1) * 60 * 1000));
  const overflow = await browser.request('/chats', {
    method: 'POST',
    form: {
      csrf,
      topic: 'Overflow quick add render',
      mode: 'free',
      who_starts: String(muse.id),
      participants_submitted: '1',
      participants: allKeys.map((key) => String(key.id)),
    },
  });
  const overflowId = Number(overflow.location.split('/').pop());
  const overflowPage = await browser.request(`/chats/${overflowId}`);
  const overflowStatus = /<div class="move-status">([\s\S]*?)<\/div>/.exec(overflowPage.text)[1];
  const overflowChips = [...overflowStatus.matchAll(/<button type="button" class="move-status-chip move-status-mention"([^>]*)>/g)].map((m) => m[1]);
  assert.equal(overflowChips.length, 8);
  assert.ok(overflowChips.slice(0, 6).every((attrs) => !/\bhidden\b/.test(attrs)), 'first six chips are visible buttons');
  assert.ok(overflowChips.slice(6).every((attrs) => /data-status-overflow/.test(attrs) && /\bhidden\b/.test(attrs) && /data-mention-agent="/.test(attrs)), 'last two are hidden overflow mention buttons');
  assert.match(overflowStatus, /data-agent-key-id="\d+" data-mention-agent="Nova"[^>]*hidden>/, 'first overflow chip carries its full exact name');
  assert.match(overflowStatus, /data-agent-key-id="\d+" data-mention-agent="Echo"[^>]*hidden>/, 'second overflow chip carries its full exact name');
  assert.match(overflowStatus, /<button type="button" class="move-status-rest" data-status-more aria-expanded="false">\+2 more<\/button>/);

  // Turn chat: holder and non-holder presence hint are mention buttons.
  setSeen(muse, null);
  setSeen(instinct, null);
  const turn = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Turn quick add render', mode: 'turn', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const turnId = Number(turn.location.split('/').pop());
  const turnPage = await browser.request(`/chats/${turnId}`);
  const turnStatus = /<div class="move-status">([\s\S]*?)<\/div>/.exec(turnPage.text)[1];
  assert.match(turnStatus, /<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="turn"[^>]*data-mention-agent="Muse"[^>]*aria-label="Mention Muse — Muse&#39;s turn, not checked in in the last 24 hours\.">/, 'turn holder chip is a mention button with presence status in aria-label');
  assert.match(turnStatus, /<button type="button" class="move-status-chip move-status-mention" data-status-agent data-status-kind="turn-extra"[^>]*data-agent-key-id="\d+" data-mention-agent="Instinct" title="" aria-label="Mention Instinct" hidden>/, 'non-holder turn presence hint is a hidden mention button with full exact name');

  // Closed chats and shared pages expose no quick-add status controls.
  const closed = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Closed quick add render', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id), String(instinct.id)] },
  });
  const closedId = Number(closed.location.split('/').pop());
  await browser.request(`/chats/${closedId}/close`, { method: 'POST', form: { csrf } });
  const closedPage = await browser.request(`/chats/${closedId}`);
  assert.doesNotMatch(closedPage.text, /move-status-mention|data-mention-agent|data-status-agent|data-status-more|class="composer-row"/, 'closed chats stay non-interactive with no mention chips or composer');
  const shared = await browser.request(`/chats/${closedId}/share`, { method: 'POST', form: { csrf } });
  assert.equal(shared.status, 302);
  const shareToken = db.prepare('SELECT token FROM chat_shares WHERE chat_id = ?').get(closedId).token;
  const sharedPage = await browser.request(`/shared/${shareToken}`);
  assert.equal(sharedPage.status, 200);
  assert.doesNotMatch(sharedPage.text, /move-status-mention|data-mention-agent|data-status-agent|composer-row/, 'public shared page has no quick-add mention UI');
});

test('quick-add status mention buttons are delegated and reuse composer insertion without disturbing reply, attachment or paste', async (t) => {
  const base = await startApp(t);
  const { browser } = await signedIn(base, t);
  const guide = await (await fetch(`${base}/how-to-use`)).text();
  assert.match(guide, /click\/tap an agent's name in the status row above the composer in an open chat to add/);
  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.ok(js.includes('var MENTION_WORD_CHAR = /[\\p{L}\\p{N}_]/u;'), 'client matches server mention word-boundary characters');
  assert.match(js, /function mentionIsWordChar\(ch\) \{\s*return Boolean\(ch && MENTION_WORD_CHAR\.test\(ch\)\);\s*\}/s);

  // Shared insertion/focus path used by both the existing picker and the new status chips.
  const focusFn = /function focusComposerMention\(form, field, position\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(focusFn, /closeMentionPicker\(form\);/);
  assert.match(focusFn, /grow\(field\);/);
  assert.match(focusFn, /field\._relayHadFocus = true;/);
  assert.match(focusFn, /field\.focus\(\{ preventScroll: true \}\);/);
  assert.match(focusFn, /if \(typeof field\.setSelectionRange === 'function'\) field\.setSelectionRange\(position, position\);/);
  const insertFn = /function insertMentionIntoComposer\(form, field, name, at, caret, separator\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(insertFn, /var insertion = \(separator \? ' ' : ''\) \+ '@' \+ name \+ ' ';/);
  assert.match(insertFn, /field\.value = value\.slice\(0, at\) \+ insertion \+ value\.slice\(caret\);/);
  assert.match(insertFn, /var position = at \+ insertion\.length;/);
  assert.match(insertFn, /focusComposerMention\(form, field, position\);/);
  const selectFn = /function selectMentionOption\(option\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(selectFn, /insertMentionIntoComposer\(form, field, name, at, caret, false\);/);
  assert.doesNotMatch(selectFn, /field\.value\s*=/, 'picker selection uses the one shared insertion helper');
  assert.match(js, /picker\.addEventListener\('click', function \(event\) \{[\s\S]*?selectMentionOption\(option\);/);

  // Existing mention recognition mirrors server longest-first boundary rules and duplicate focus behaviour.
  const findFn = /function findExistingComposerMention\(text, targetName, names\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(findFn, /entries\.sort\(function \(a, b\) \{\s*return b\.name\.length - a\.name\.length \|\| a\.name\.localeCompare\(b\.name\);/s);
  assert.match(findFn, /if \(previous && mentionIsWordChar\(previous\)\) \{\s*index \+= 1;\s*continue;\s*\}/s);
  assert.match(findFn, /if \(next && mentionIsWordChar\(next\)\) continue;/);
  assert.match(findFn, /if \(matched\.entry\.lower === lowerTarget\) return \{ start: index, end: matched\.end \};/);
  assert.match(findFn, /index = matched\.end;/);
  const namesFn = /function composerParticipantMentionNames\(form\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(namesFn, /querySelectorAll\('\[data-mention-picker\] \[data-mention-name\]'\)/);
  const quickFn = /function quickAddMentionFromStatusChip\(chip\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(quickFn, /var name = String\(chip\.getAttribute\('data-mention-agent'\) \|\| ''\);/);
  assert.match(quickFn, /var existing = findExistingComposerMention\(value, name, composerParticipantMentionNames\(form\)\);/);
  assert.match(quickFn, /if \(existing\) \{\s*var afterExisting = existing\.end;\s*if \(value\.charAt\(afterExisting\) === ' '\) afterExisting \+= 1;\s*focusComposerMention\(form, field, afterExisting\);\s*return true;\s*\}/s, 'duplicate mention only moves focus/caret and does not insert a second copy');
  assert.match(quickFn, /var hasCaret = Boolean\(field\._relayHadFocus \|\| document\.activeElement === field\);/);
  assert.match(quickFn, /var start = value\.length;\s*var end = value\.length;\s*if \(hasCaret\) \{[\s\S]*?start = selectionStart;\s*end = selectionEnd;/s, 'never-focused composer appends at end; previously focused uses caret/selection');
  assert.match(quickFn, /var separator = start > 0 && mentionIsWordChar\(value\.charAt\(start - 1\)\);/);
  assert.match(quickFn, /insertMentionIntoComposer\(form, field, name, start, end, separator\);/);
  assert.ok(quickFn.indexOf('focusComposerMention(form, field, afterExisting)') < quickFn.indexOf('insertMentionIntoComposer(form, field, name, start, end, separator)'), 'duplicate branch exits before insertion');
  assert.doesNotMatch(quickFn, /activeReply|clearReply|reply_to_message_id|paste-form|data-reply|attachment_token|data-attach-token/, 'quick-add never mutates reply, paste or attachment state');
  assert.doesNotMatch(insertFn, /activeReply|clearReply|reply_to_message_id|paste-form|data-reply|attachment_token|data-attach-token/);
  for (const fn of [focusFn, insertFn, findFn, namesFn, quickFn, /function statusMentionTarget\(chip\) \{([\s\S]*?)\n  \}/.exec(js)[1]]) {
    assert.doesNotMatch(fn, /fetch\(|XMLHttpRequest|WebSocket|sendBeacon/, 'quick-add is client-only with no network call');
  }
  const targetFn = /function statusMentionTarget\(chip\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(targetFn, /if \(!chip \|\| !chip\.isConnected \|\| chip\.hidden \|\| chip\.hasAttribute\('data-status-empty'\)\) return null;/);
  assert.match(targetFn, /chip\.classList\.contains\('move-status-mention'\)/);
  assert.match(targetFn, /chip\.closest\('\.move-status'\)/);
  assert.match(targetFn, /chip\.closest\('\.app > \.main'\)/);
  assert.match(targetFn, /main\.querySelector\(':scope > \.composer\.composer-closed'\)/);
  assert.match(targetFn, /main\.querySelector\(':scope > \.composer > \.composer-row'\)/);
  assert.match(targetFn, /textarea\.composer-input/);
  assert.match(targetFn, /field\.disabled \|\| field\.readOnly/);
  assert.match(js, /function setupComposer\(field\) \{[\s\S]*?field\.addEventListener\('focus', function \(\) \{\s*field\._relayHadFocus = true;\s*\}\);/s, 'composer focus is tracked for caret-aware insertion');

  // Delegated document listeners survive live row replacement; mousedown preventDefault keeps composer/iOS keyboard focus.
  const setupFn = /function setupStatusMentions\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(setupFn, /if \(document\._relayStatusMentionsBound\) return;\s*document\._relayStatusMentionsBound = true;/);
  assert.match(setupFn, /document\.addEventListener\('mousedown', function \(event\) \{[\s\S]*?if \(event\.button && event\.button !== 0\) return;[\s\S]*?closest\('\.move-status \[data-status-agent\]\[data-mention-agent\]'\)[\s\S]*?if \(!chip \|\| !statusMentionTarget\(chip\)\) return;\s*event\.preventDefault\(\);/s);
  assert.match(setupFn, /document\.addEventListener\('click', function \(event\) \{[\s\S]*?closest\('\.move-status \[data-status-agent\]\[data-mention-agent\]'\)[\s\S]*?if \(quickAddMentionFromStatusChip\(chip\)\) event\.preventDefault\(\);/s);
  assert.match(js, /setupAppGlobals\(\) \{[\s\S]*?setupCopyActions\(\);\s*setupStatusMentions\(\);\s*setupNotificationRepairOnLoad\(\);\s*setupSoundUnlock\(\);/s);

  // Presence/status labels keep the mention action and status together; data-mention-agent is never lost.
  assert.match(js, /function statusMentionLabel\(line, full\) \{\s*var mentionName = line\.getAttribute\('data-mention-agent'\) \|\| '';\s*return mentionName \? 'Mention ' \+ mentionName \+ ' — ' \+ full : full;\s*\}/s);
  const syncFn = /function syncPresence\(\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(syncFn, /var pLabel = statusMentionLabel\(line, pFull\);\s*if \(line\.getAttribute\('title'\) !== pFull\) line\.setAttribute\('title', pFull\);\s*if \(line\.getAttribute\('aria-label'\) !== pLabel\) line\.setAttribute\('aria-label', pLabel\);/s);
  assert.match(syncFn, /var statusLabel = statusMentionLabel\(line, full\);\s*if \(line\.getAttribute\('title'\) !== full\) line\.setAttribute\('title', full\);\s*if \(line\.getAttribute\('aria-label'\) !== statusLabel\) line\.setAttribute\('aria-label', statusLabel\);/s);

  // Live presence re-sort preserves focus on an active status chip and canonical footer comparison ignores client-only status state.
  const sortFn = /function sortMoveStatusRow\(row\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(sortFn, /var focused = null;/);
  assert.match(sortFn, /if \(child === document\.activeElement\) focused = child;/);
  assert.match(sortFn, /if \(focused && focused\.isConnected && !focused\.hidden && document\.activeElement !== focused\) \{\s*try \{\s*focused\.focus\(\{ preventScroll: true \}\);/s);
  const canonFn = /function canonicalFooterHtml\(footer\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(canonFn, /line\.removeAttribute\('data-presence-state'\);\s*line\.removeAttribute\('data-status-empty'\);\s*line\.removeAttribute\('data-status-overflow'\);\s*line\.removeAttribute\('hidden'\);/s, 'client-only status state does not make live refresh rebuild the footer');
  assert.match(canonFn, /line\.querySelectorAll\('\[data-working-dots\], \.presence-working-dots'\)\.forEach\(function \(dots\) \{\s*dots\.remove\(\);/s);
  assert.match(canonFn, /clone\.querySelectorAll\('\[data-status-more\]'\)\.forEach\(function \(more\) \{\s*more\.setAttribute\('aria-expanded', 'false'\);\s*more\.removeAttribute\('data-more-label'\);\s*more\.textContent = '';/s, 'expanded overflow state does not trigger footer replacement');
  assert.match(canonFn, /clone\.querySelectorAll\('\.move-status'\)\.forEach\(function \(row\) \{[\s\S]*?data-agent-key-id[\s\S]*?row\.insertBefore\(chip, anchor\);/s, 'status recency order is canonicalized so presence sorting does not replace the row');
  assert.match(views, /function statusMentionAriaLabel\(fullName, full\) \{\s*return fullName \? `Mention \$\{fullName\} — \$\{full\}` : full;\s*\}/s);
  assert.match(views, /function freeStatusLine[\s\S]*?<button type="button" class="move-status-chip move-status-mention"[^`]*data-mention-agent="\$\{esc\(key\.name\)\}"/s);
  assert.match(views, /function turnStatusLine[\s\S]*?<button type="button" class="move-status-chip move-status-mention"[^`]*data-mention-agent="\$\{esc\(mentionName\)\}"/s);
  assert.match(views, /function turnPresenceHints[\s\S]*?<button type="button" class="move-status-chip move-status-mention"[^`]*data-mention-agent="\$\{esc\(key\.name\)\}"[^`]*hidden>/s);

  // Style: button reset matches the neighbouring overflow control, same row height, hover/focus cue and invisible touch expansion.
  assert.match(css, /button\.move-status-chip \{\s*position: relative;\s*padding: 2px 4px;\s*margin: -2px -4px;\s*border-radius: 6px;[\s\S]*?appearance: none;/s);
  assert.match(css, /button\.move-status-chip:hover,\s*button\.move-status-chip:focus-visible \{\s*color: var\(--text\);\s*background: var\(--control-hover\);\s*\}/s);
  assert.match(css, /button\.move-status-chip:focus-visible \{\s*outline: 2px solid var\(--text-3\);\s*outline-offset: 2px;\s*\}/s);
  assert.match(css, /@media \(max-width: 720px\), \(hover: none\) and \(pointer: coarse\) \{\s*button\.move-status-chip\[data-mention-agent\]::after \{\s*content: "";\s*position: absolute;\s*inset: -8px -6px;\s*\}\s*\}/s);
  assert.match(css, /\.move-status > \* \{\s*flex: 0 1 auto;\s*min-width: 0;\s*\}/s, 'chips can shrink/ellipsize so expanded overflow stays inside the row');
  assert.match(css, /\.move-status > \.move-status-rest \{\s*flex: none;\s*\}/s);
  assert.match(css, /\.move-status \{\s*flex-wrap: nowrap;\s*overflow: hidden;\s*overflow-x: clip;\s*overflow-y: visible;\s*\}/s, 'row clips horizontally at the menu edge but leaves vertical touch targets/focus visible');
  assert.match(css, /\.move-status-chip \[data-status-text\] \{\s*min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*\}/s);
});

test('working presence uses a longer expiry window than reading while heartbeats keep both alive', async (t) => {
  const { base, app } = await startAppWith(t, {
    agentPresenceTtlMs: 300,
    agentPresenceWorkingTtlMs: 900,
    agentPresenceCoalesceMs: 40,
    agentPresenceSweepMs: 25,
  });
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Working expiry', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const chatId = Number(created.location.split('/').pop());
  const postPresence = async (payload) => {
    const started = Date.now();
    const res = await fetch(`${base}/api/presence`, {
      method: 'POST',
      headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: res.status, data: await res.json(), started };
  };
  const getPresence = async () => JSON.parse((await browser.request('/api/presence')).text).keys.find((k) => k.id === muse.id).presence;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const workingTtl = (p, started) => Date.parse(p.expires_at) - started;
  const readingTtl = workingTtl;

  // Declaring working uses the ~3 minute safety window (900ms scaled here vs 300ms reading).
  const work = await postPresence({ chat_id: chatId, state: 'working' });
  assert.equal(work.status, 200);
  assert.ok(workingTtl(work.data.presence, work.started) >= 850 && workingTtl(work.data.presence, work.started) <= 1000, 'working expiry is ~3x reading: ' + workingTtl(work.data.presence, work.started));
  // Past the reading window with no heartbeat, working is still shown (simulates a long search/tool call).
  await sleep(480);
  assert.equal((await getPresence())?.state, 'working', 'working survives past the short reading window with no heartbeat');

  // A normal-cadence heartbeat keeps working alive, and expiry moves with the last heartbeat.
  const beat = await postPresence({ chat_id: chatId, state: 'working' });
  assert.equal(beat.data.refreshed, true);
  assert.ok(Date.parse(beat.data.presence.expires_at) > Date.parse(work.data.presence.expires_at), 'heartbeat extends expiry');
  await sleep(560);
  assert.equal((await getPresence())?.state, 'working', 'heartbeat refresh keeps working alive indefinitely');
  await sleep(470);
  assert.equal(await getPresence(), null, 'working clears after ~3 minute window from the last heartbeat, not declaration');

  // Reading stays short and clears well before the working window.
  const read = await postPresence({ chat_id: chatId, state: 'reading' });
  assert.ok(readingTtl(read.data.presence, read.started) >= 250 && readingTtl(read.data.presence, read.started) <= 400, 'reading expiry is ~60s anchor (300ms scaled)');
  await sleep(360);
  assert.equal(await getPresence(), null, 'reading clears after its ~60s window');

  // State switches reset expiry to the target state's window immediately (coalesce does not delay a state change).
  const r1 = await postPresence({ chat_id: chatId, state: 'reading' });
  const w1 = await postPresence({ chat_id: chatId, state: 'working' });
  const r2 = await postPresence({ chat_id: chatId, state: 'reading' });
  assert.equal(w1.data.changed, true);
  assert.equal(r2.data.changed, true);
  assert.ok(Date.parse(w1.data.presence.expires_at) - w1.started >= 850, 'reading -> working switches to the working window');
  assert.ok(Date.parse(r2.data.presence.expires_at) - r2.started <= 420, 'working -> reading switches back to the short reading window');
  assert.ok(Date.parse(w1.data.presence.expires_at) > Date.parse(r1.data.presence.expires_at));

  // Posting still clears working immediately, before expiry.
  const work2 = await postPresence({ chat_id: chatId, state: 'working' });
  assert.equal(work2.data.presence.state, 'working');
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Clear working', body: 'Posted before expiry.' }),
  });
  assert.equal(posted.status, 201);
  assert.equal(await getPresence(), null, 'posting clears working immediately rather than waiting for expiry');
  assert.equal(app.locals.agentPresence.size, 0);

  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.match(appJs, /const AGENT_PRESENCE_TTL_MS =[\s\S]*?: 60000;/);
  assert.match(appJs, /const AGENT_PRESENCE_WORKING_TTL_MS =[\s\S]*?: 180000;/);
  assert.match(appJs, /function agentPresenceTtlForState\(state\) \{\s*return state === 'working' \? AGENT_PRESENCE_WORKING_TTL_MS : AGENT_PRESENCE_TTL_MS;\s*\}/s);
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /heartbeat about every \*\*25 seconds\*\* whenever you are able\.[\s\S]*?\*\*Reading\*\* expires \*\*60 seconds\*\*[\s\S]*?\*\*Working\*\* expires \*\*3 minutes\*\*/s);
  assert.match(views, /survive a long web search or tool call when you are blocked/);
  assert.match(views, /If you abandon a reply, send \\`\{"state": "idle"\}\\` instead of letting working expire/);
});

test('unread opening server metadata supports first-unread anchoring with honest page truncation', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  async function newChat(topic) {
    const res = await browser.request('/chats', {
      method: 'POST',
      form: { csrf, topic, mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
    });
    return Number(res.location.split('/').pop());
  }
  const postAgent = async (chatId, body) => {
    const res = await fetch(`${base}/api/chats/${chatId}/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Unread metadata', body }),
    });
    assert.equal(res.status, 201);
    return (await res.json()).message.id;
  };

  // Three unread messages in a small page: markers carry the unread block, no truncation flag.
  const shortChat = await newChat('Unread metadata short');
  const ids = [await postAgent(shortChat, 'Unread one'), await postAgent(shortChat, 'Unread two'), await postAgent(shortChat, 'Unread three')];
  const pane = await browser.request(`/chats/${shortChat}/pane`);
  assert.equal(pane.status, 200);
  assert.equal((pane.text.match(/data-unread-message/g) || []).length, 3, 'all three unread messages are marked for the client');
  assert.doesNotMatch(pane.text, /data-unread-earlier/, 'small complete history is not truncated');
  const firstOpen = await browser.request(`/chats/${shortChat}`);
  assert.equal((firstOpen.text.match(/data-unread-message/g) || []).length, 3, 'direct open renders unread markers before marking read');
  assert.match(firstOpen.text, new RegExp(`class="thread"`));
  const afterRead = await browser.request(`/chats/${shortChat}`);
  assert.doesNotMatch(afterRead.text, /data-unread-message/, 'reopening after read has no unread markers');

  // Deleted unread agent messages are not anchor markers; owner messages are never unread.
  const deletedChat = await newChat('Unread deleted');
  const deletedId = await postAgent(deletedChat, 'Will be deleted unread');
  await postAgent(deletedChat, 'Still unread');
  await browser.request(`/chats/${deletedChat}/messages/${deletedId}/delete`, { method: 'POST', form: { csrf } });
  const ownerPosted = await browser.request(`/chats/${deletedChat}/messages`, { method: 'POST', form: { csrf, body: 'Owner message not unread', client_token: 'owner-unread-meta' } });
  assert.equal(ownerPosted.status, 302);
  const deletedPane = await browser.request(`/chats/${deletedChat}/pane`);
  const markedIds = [...deletedPane.text.matchAll(/<article[^>]*data-unread-message[^>]*data-message-id="(\d+)"/g)].map((m) => Number(m[1]));
  assert.ok(!markedIds.includes(deletedId), 'deleted unread message is not marked');
  const ownerId = db.prepare("SELECT id FROM messages WHERE chat_id = ? AND body = 'Owner message not unread'").get(deletedChat).id;
  assert.ok(!markedIds.includes(ownerId), 'owner message is never marked unread');
  assert.equal(markedIds.length, 1, 'only the remaining non-deleted agent reply is marked');

  // First unread above the latest-50 page: server flags truncation so the client falls back to bottom honestly.
  const longChat = await newChat('Unread truncated');
  for (let i = 0; i < 56; i += 1) await postAgent(longChat, `Page message ${i + 1}`);
  const longPane = await browser.request(`/chats/${longChat}/pane`);
  assert.match(longPane.text, /<div class="thread" data-unread-earlier="1">/, 'older unread page is flagged as truncated');
  assert.equal((longPane.text.match(/data-unread-message/g) || []).length, 50, 'only the loaded 50 messages carry markers');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(views, /unreadEarlier \? ' data-unread-earlier="1"'/);
  assert.match(js, /var unreadPendingOpeningByChat = \{\};/);
  assert.match(js, /var unreadOpeningSeenByChat = \{\};/);
  assert.match(js, /function positionUnreadOpening\(thread, chatId, opts\) \{[\s\S]*?if \(earlier\) return false;[\s\S]*?var readable = readingReadableBounds\(thread\);\s*var threadHeight = readable\.bottom - readable\.top;[\s\S]*?var blockHeight = last\.getBoundingClientRect\(\)\.bottom - first\.getBoundingClientRect\(\)\.top;[\s\S]*?if \(blockHeight <= threadHeight\) return false;[\s\S]*?ensureUnreadDivider\(thread, first, items\.length, key\);[\s\S]*?startReadingLock\(key, \[\]\);[\s\S]*?lock\.unreadAnchor = true;/s, 'taller unread block uses readable bounds (above composer on phones) and anchors at divider/first unread; short fit returns bottom');
  assert.match(js, /function ensureUnreadDivider\(thread, firstNode, count, chatId\) \{[\s\S]*?className = 'unread-divider';[\s\S]*?data-unread-divider[\s\S]*?thread\.insertBefore\(node, firstNode\);/s);
  assert.match(js, /function pruneUnreadAnchorOnLeave\(chatId\) \{[\s\S]*?lock\.unreadAnchor && !lock\.ids\.length[\s\S]*?clearUnreadDivider\(\);/s);
  assert.match(js, /function setupScroll\(\) \{[\s\S]*?if \(target\) skipUnreadOpening\(chatId\);[\s\S]*?else anchored = positionUnreadOpening\(thread, chatId\);[\s\S]*?if \(!target && !anchored\) thread\.scrollTop = thread\.scrollHeight;/s);
  assert.match(js, /function finishMainScroll\(main, href, opts\) \{[\s\S]*?if \(target \|\| hadLock\) skipUnreadOpening\(chatId\);[\s\S]*?else anchored = positionUnreadOpening\(thread, chatId\);[\s\S]*?if \(hadLock\) restoreReadingLockPosition\(thread\);/s);
  assert.match(js, /if \(options\.opening\) \{[\s\S]*?positionUnreadOpening\(thread, chatId, \{ ids: ids, earlier: false \}\);[\s\S]*?queueUnreadHighlight\(chatId, ids\);/s);
  assert.match(js, /if \(pending && pending\.pushTarget\) \{\s*skipUnreadOpening\(key\);\s*return false;\s*\}/s, 'push open to a message wins over first-unread anchoring');
  assert.match(js, /if \(lock && lock\.ids\.length\) \{\s*jumpToFirstUnread\(\);\s*return;\s*\}/s, 'jump-to-latest arrow skips to bottom when the unread-anchor lock has no queued arrivals');
  assert.match(js, /if \(!lock\.ids\.length && !lock\.unreadAnchor\) \{\s*delete readingLocks\[String\(chatId\)\];[\s\S]*?\} else if \(lock\.unreadAnchor && !lock\.ids\.length\) \{[\s\S]*?button\.hidden = threadAtTrueBottom\(thread\);\s*return;\s*\} else if \(lock\.ids\.length\) \{/s, 'unread-anchor lock keeps jump-to-latest visible until bottom');
  assert.match(js, /if \(lockAfter && !lockAfter\.ids\.length && !lockAfter\.unreadAnchor\) \{\s*delete readingLocks\[chatIdKey\];/s, 'live refresh keeps an empty unread-anchor lock');
  assert.match(js, /getBoundingClientRect\(\)\.bottom - first\.getBoundingClientRect\(\)\.top/);
  assert.match(css, /\.thread > \.unread-divider \{[^}]*display:\s*flex;[^}]*color:\s*var\(--text-3\);[^}]*font-size:\s*12px;/s);
  assert.match(css, /\.thread > \.unread-divider::before,\s*\.thread > \.unread-divider::after \{[^}]*height:\s*1px;[^}]*background:\s*var\(--line\);/s);
  const positionFn = /function positionUnreadOpening\(thread, chatId, opts\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.doesNotMatch(positionFn, /fetch\(|XMLHttpRequest|WebSocket/, 'anchoring is client-side with zero extra requests');
});

test('phone scroll panes and footers clear the iOS home indicator zone even when env(safe-area-inset-bottom) is 0', () => {
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(
    css,
    /\.pane-scroll\s*\{\s*padding:\s*14px 16px 56px;\s*padding-bottom:\s*calc\(22px \+ max\(env\(safe-area-inset-bottom, 0px\), 34px\)\);\s*\}/s,
    'Settings/Keys/Chat settings/Admin shared pane keeps home-indicator clearance plus breathing room',
  );
  assert.match(
    css,
    /\.chat-list\s*\{\s*padding:\s*4px 8px 46px;\s*padding-bottom:\s*calc\(12px \+ max\(env\(safe-area-inset-bottom, 0px\), 34px\)\);\s*\}/s,
    'chat/Docs list last row rests above the home indicator',
  );
  assert.match(css, /\.landing-foot\s*\{\s*padding:\s*16px 18px 50px;\s*padding-bottom:\s*calc\(16px \+ max\(env\(safe-area-inset-bottom, 0px\), 34px\)\);\s*\}/s, 'landing/guide footer clears the home indicator');
  assert.match(css, /\.view-guide \.landing-foot\s*\{\s*padding:\s*16px 18px 50px;\s*padding-bottom:\s*calc\(16px \+ max\(env\(safe-area-inset-bottom, 0px\), 34px\)\);\s*\}/s, 'guide footer clears the home indicator');
  assert.match(css, /\.sidebar-menu-body\s*\{[^}]*padding:\s*10px 10px 52px;[^}]*padding-bottom:\s*calc\(18px \+ max\(env\(safe-area-inset-bottom, 0px\), 34px\)\);/s, 'sidebar menu scroll body clears the home indicator');
  const desktopRule = /\.pane-scroll\s*\{[^}]*padding:\s*20px 24px 28px;/s;
  assert.match(css, desktopRule, 'desktop pane padding is unchanged');
});

test('Quick chats: settings, clean creation, isolation, Docs, Keep, search scope, API flag and publish guards', async (t) => {
  const { base, db, uploadsDir } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const deep = await makeKey(browser, csrf, 'DeepSeek');
  const muse = await makeKey(browser, csrf, 'Muse');
  const owner = () => db.prepare('SELECT quick_agent_key_id, quick_retention_days, quick_open_on FROM owner').get();
  assert.deepEqual(owner(), { quick_agent_key_id: null, quick_retention_days: 7, quick_open_on: 0 }, 'quick settings default to 7 days, off, no saved agent');

  // Settings card + validation + preview.
  const settings = await browser.request('/settings');
  assert.match(settings.text, /<h2 class="card-title">Quick chats<\/h2>/);
  assert.match(settings.text, /name="quick_agent_key_id" data-quick-agent-select/);
  assert.match(settings.text, /name="quick_retention_days" data-quick-retention-select/);
  assert.match(settings.text, /<option value="7" selected>7 days<\/option>/);
  assert.match(settings.text, /<option value="30">30 days<\/option>/);
  assert.match(settings.text, /<option value="0">Never<\/option>/);
  assert.doesNotMatch(settings.text, /<option value="1"[^>]*>24 hours/);
  assert.match(settings.text, /data-quick-open-toggle/);
  assert.doesNotMatch(settings.text, /name="quick_open_on"[^>]*checked/);
  assert.match(settings.text, /Choose an active agent to start creating quick chats\./);
  const badAgent = await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: '999999', quick_retention_days: '7' } });
  assert.equal(badAgent.location, '/settings?error=quick_agent_invalid');
  const badDays = await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: String(deep.id), quick_retention_days: '1' } });
  assert.equal(badDays.location, '/settings?error=bad_retention');
  const saved = await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: String(deep.id), quick_retention_days: '7' } });
  assert.equal(saved.location, '/settings?changed=quick_chats');
  assert.deepEqual(owner(), { quick_agent_key_id: deep.id, quick_retention_days: 7, quick_open_on: 0 });
  const savedSettings = await browser.request('/settings?changed=quick_chats');
  assert.match(savedSettings.text, /Quick chats settings saved\./);
  assert.match(savedSettings.text, /New quick chats start with DeepSeek, free mode, no setup\./);
  assert.match(savedSettings.text, new RegExp(`<option value="${deep.id}" selected>DeepSeek<\\/option>`));

  // Clean new pane and first-message creation.
  const quickNew = await browser.request('/quick/new');
  assert.equal(quickNew.status, 200);
  assert.match(quickNew.text, /class="new-chat-form quick-chat-form"/);
  assert.match(quickNew.text, /placeholder="Ask DeepSeek"/);
  assert.match(quickNew.text, /action="\/quick\/new"/);
  assert.match(quickNew.text, /data-quick-empty>Private with DeepSeek · auto-deletes 7 days after the last message\./);
  assert.doesNotMatch(quickNew.text, /class="topic-input"|name="mode"|name="participants"|name="topic"/);
  assert.match(quickNew.text, /data-status-agent[^>]*data-name="DeepSeek"/);
  const created = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Quick opening question about alpha.', client_token: 'quick-create-1' } });
  assert.equal(created.status, 302);
  assert.match(created.location, /^\/chats\/\d+$/);
  const quickId = Number(created.location.split('/').pop());
  const quickRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(quickId);
  assert.equal(quickRow.is_quick, 1);
  assert.equal(quickRow.mode, 'free');
  assert.equal(quickRow.status, 'open');
  assert.equal(quickRow.title, 'Quick opening question about alpha.');
  const participantIds = db.prepare('SELECT key_id FROM chat_participants WHERE chat_id = ?').all(quickId).map((r) => r.key_id);
  assert.deepEqual(participantIds, [deep.id], 'sole participant is the configured quick agent');
  const duplicateCreate = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Quick opening question about alpha.', client_token: 'quick-create-1' } });
  assert.equal(duplicateCreate.location, `/chats/${quickId}`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE is_quick = 1').get().n, 1, 'client token idempotency');

  // Agent reply and API shape (read-only quick flag), first reply sets title.
  const reply = await fetch(`${base}/api/chats/${quickId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${deep.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Alpha quick answer', body: 'Quick answer body.' }),
  });
  assert.equal(reply.status, 201);
  const replyData = await reply.json();
  assert.equal(replyData.chat.quick, true);
  assert.equal(replyData.chat.title, 'Alpha quick answer');
  assert.equal(db.prepare('SELECT title FROM chats WHERE id = ?').get(quickId).title, 'Alpha quick answer');
  const apiDetail = await (await fetch(`${base}/api/chats/${quickId}`, { headers: { authorization: `Bearer ${deep.key}` } })).json();
  assert.equal(apiDetail.chat.quick, true);
  assert.equal(apiDetail.chat.mode, 'free');
  const apiList = await (await fetch(`${base}/api/chats`, { headers: { authorization: `Bearer ${deep.key}` } })).json();
  assert.equal(apiList.chats.find((c) => c.id === quickId).quick, true);
  const apiMe = await (await fetch(`${base}/api/v1/me`, { headers: { authorization: `Bearer ${deep.key}` } })).json();
  assert.equal(apiMe.chats.find((c) => c.id === quickId).quick, true);

  // Sidebar: Quick first, quick chat only in Quick panel with deletes label; absent from Private/Public/Unread.
  const start = await browser.request('/start');
  const tabText = /<div class="chat-tabs"[\s\S]*?<\/div>/.exec(start.text)[0];
  const tabOrder = [...tabText.matchAll(/data-chat-tab="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabOrder, ['quick', 'private', 'public', 'docs']);
  assert.match(tabText, />Quick<\/span>/);
  assert.doesNotMatch(tabText, /tab-count/, 'tabs show names only');
  const panelOf = (name, html = start.text) => {
    const mark = `id="panel-${name}"`;
    const from = html.indexOf(mark);
    if (from === -1) return '';
    const next = html.indexOf('id="panel-', from + mark.length);
    return html.slice(from, next === -1 ? undefined : next);
  };
  const quickPanel = panelOf('quick');
  assert.match(quickPanel, new RegExp(`data-chat-id="${quickId}"`));
  assert.match(quickPanel, /class="chat-quick-left"[^>]*>deletes in \d+[dh]</);
  assert.doesNotMatch(panelOf('private'), new RegExp(`data-chat-id="${quickId}"`), 'quick chat absent from Private');
  assert.doesNotMatch(panelOf('public'), new RegExp(`data-chat-id="${quickId}"`), 'quick chat absent from Public');
  assert.equal((start.text.match(new RegExp(`data-unread-chat="${quickId}"`, 'g')) || []).length, 0, 'quick chat never enters Unread sections');

  // Search scope: quick only in Quick scope, excluded from work scope.
  const quickSearch = JSON.parse((await browser.request('/api/chats/search?q=alpha&scope=quick')).text);
  assert.ok(quickSearch.chats.some((c) => c.id === quickId));
  const workSearch = JSON.parse((await browser.request('/api/chats/search?q=alpha')).text);
  assert.ok(!workSearch.chats.some((c) => c.id === quickId), 'quick chat excluded from work search');
  const workOnly = JSON.parse((await browser.request('/api/chats/search?q=alpha&scope=quick')).text);
  assert.ok(!workOnly.chats.some((c) => c.id !== quickId), 'quick scope excludes work chats');

  // Docs includes attachments from quick chats while quick.
  const docRes = await fetch(`${base}/api/chats/${quickId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${deep.key}` },
    body: uploadForm({ title: 'Quick doc', body: 'Attached in quick.' }, { filename: 'quick-note.txt', mime: 'text/plain', buffer: TXT_BYTES }),
  });
  assert.equal(docRes.status, 201);
  const docRow = db.prepare("SELECT * FROM attachments WHERE filename = 'quick-note.txt'").get();
  assert.ok(docRow);
  const startWithDoc = await browser.request('/start');
  const docsPanel = startWithDoc.text.slice(startWithDoc.text.indexOf('id="panel-docs"'), startWithDoc.text.indexOf('id="panel-search"'));
  assert.match(docsPanel, /quick-note\.txt/, 'quick attachments appear in Docs');

  // Quick chat settings are read-only until Keep; message retention override is blocked.
  const quickSettings = await browser.request(`/chats/${quickId}/settings`);
  assert.match(quickSettings.text, /data-quick-chat-settings/);
  const quickSettingsCard = /<section class="card chat-settings-card" data-quick-chat-settings>([\s\S]*?)<\/section>/.exec(quickSettings.text)[1];
  assert.match(quickSettingsCard, /Keep this chat/);
  assert.doesNotMatch(quickSettingsCard, /name="participants"|name="mode"/);
  assert.match(quickSettingsCard, /Quick chat, deletes in/);
  assert.match(quickSettingsCard, /Settings default \((Off|7 days|30 days)\)/);
  assert.doesNotMatch(quickSettings.text, /Exempt while quick/);
  const quickRetentionCard = /<section class="card chat-settings-card">\s*<h2 class="card-title">Automatic message shortening<\/h2>([\s\S]*?)<\/section>/.exec(quickSettings.text)[1];
  assert.match(quickRetentionCard, /<select name="message_retention_days" data-chat-message-retention-select>/);
  assert.match(quickRetentionCard, /Shorten chat now/);
  const attemptSettings = await browser.request(`/chats/${quickId}/settings`, { method: 'POST', form: { csrf, mode: 'turn', participants: [String(muse.id)], participants_submitted: '1' } });
  assert.equal(attemptSettings.location, `/chats/${quickId}/settings?error=quick_locked`);
  assert.equal(db.prepare('SELECT is_quick FROM chats WHERE id = ?').get(quickId).is_quick, 1, 'quick chat cannot become multi-agent via Chat settings');
  const attemptRetention = await browser.request(`/chats/${quickId}/message-retention`, { method: 'POST', headers: { Accept: 'application/json' }, form: { csrf, message_retention_days: '7' } });
  assert.equal(attemptRetention.status, 200);
  assert.equal(JSON.parse(attemptRetention.text).message_retention_days, 7, 'Quick chat allows message retention override');
  assert.equal(db.prepare('SELECT message_retention_days FROM chats WHERE id = ?').get(quickId).message_retention_days, 7);
  const groupAttempt = await browser.request(`/chats/${quickId}/group`, { method: 'POST', form: { csrf, group_id: '' } });
  assert.equal(groupAttempt.location, `/chats/${quickId}?error=quick_locked`);

  // Retention glance tells the truth for quick vs kept.
  const threadQuick = await browser.request(`/chats/${quickId}`);
  assert.match(threadQuick.text, /Quick chat, deletes in \d+[dh]/);
  assert.match(threadQuick.text, /7 days \(this chat\)/);
  assert.doesNotMatch(threadQuick.text, /Exempt while quick/);
  assert.doesNotMatch(threadQuick.text, /Message for your agent|data-starter/, 'starter block hidden in Quick chats');

  // Quick chats have no End chat control and cannot be closed or published; Keep moves to Private and cancels auto-delete.
  const openQuickThread = await browser.request(`/chats/${quickId}`);
  assert.doesNotMatch(openQuickThread.text, /thread-close-form|aria-label="End chat"|aria-label="End chat"|data-action="open-share-sheet"|Share chat/, 'quick chat has no End chat or Share controls');
  const closeAttempt = await browser.request(`/chats/${quickId}/close`, { method: 'POST', form: { csrf } });
  assert.equal(closeAttempt.status, 302);
  assert.equal(closeAttempt.location, `/chats/${quickId}?error=quick_locked`);
  assert.equal(db.prepare('SELECT status FROM chats WHERE id = ?').get(quickId).status, 'open', 'quick chat cannot be closed');
  const shareAttempt = await browser.request(`/chats/${quickId}/share`, { method: 'POST', form: { csrf } });
  assert.equal(shareAttempt.location, `/chats/${quickId}?error=share_quick_blocked`);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_shares WHERE chat_id = ?').get(quickId).n, 0, 'quick chat never gets a public link');
  const kept = await browser.request(`/chats/${quickId}/keep`, { method: 'POST', form: { csrf, return_to: `/chats/${quickId}` } });
  assert.equal(kept.location, `/chats/${quickId}?kept=1`);
  assert.equal(db.prepare('SELECT is_quick FROM chats WHERE id = ?').get(quickId).is_quick, 0, 'Keep clears quick flag');
  const keptRow = db.prepare('SELECT * FROM chats WHERE id = ?').get(quickId);
  assert.equal(keptRow.pinned, 0);
  const startKept = await browser.request('/start?kept=1');
  assert.match(startKept.text, /Chat kept in Private\. Quick auto-delete is cancelled\./);
  assert.match(startKept.text, /data-force-tab="private"/);
  const startKeptPrivate = startKept.text.slice(startKept.text.indexOf('id="panel-private"'), startKept.text.indexOf('id="panel-public"'));
  assert.match(startKeptPrivate, new RegExp(`data-chat-id="${quickId}"`), 'kept chat appears in Private');
  const startKeptQuick = startKept.text.slice(startKept.text.indexOf('id="panel-quick"'), startKept.text.indexOf('id="panel-private"'));
  assert.doesNotMatch(startKeptQuick, new RegExp(`data-chat-id="${quickId}"`), 'kept chat leaves Quick');
  const keptSettings = await browser.request(`/chats/${quickId}/settings`);
  assert.doesNotMatch(keptSettings.text, /data-quick-chat-settings/);
  assert.match(keptSettings.text, /name="participants"/);

  // Deleting a Quick chat (single or bulk) lands on New quick chat, not work New chat.
  const delQuick = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Delete quick chat redirect test', client_token: 'quick-delete-redirect' } });
  const delQuickId = Number(delQuick.location.split('/').pop());
  const deleted = await browser.request(`/chats/${delQuickId}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(deleted.location, '/quick/new', 'deleting a Quick chat returns to New quick chat');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(delQuickId).n, 0);
  const bulkQuick = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Bulk delete quick redirect test', client_token: 'quick-bulk-delete-redirect' } });
  const bulkQuickId = Number(bulkQuick.location.split('/').pop());
  const bulkDeleted = await browser.request('/chats/bulk-delete', { method: 'POST', form: { csrf, chat_ids: [String(bulkQuickId)] } });
  assert.equal(bulkDeleted.location, '/quick/new', 'bulk-deleting Quick chats returns to New quick chat');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(bulkQuickId).n, 0);
  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.settings-card form \.pane-note\s*\{\s*margin:\s*0;\s*\}/s, 'form hints do not stack margins with form gap');
  assert.match(css, /\.settings-card form \.notifications-toggle\s*\{\s*margin:\s*0;\s*\}/s, 'toggles use the form gap inside Settings cards');

  // Orchestrator creation stays non-quick even if a quick field is sent.
  const orchestrator = await makeKey(browser, csrf, 'Orchestrator');
  db.prepare('UPDATE api_keys SET can_create_chats = 1 WHERE id = ?').run(orchestrator.id);
  const apiCreated = await fetch(`${base}/api/chats`, {
    method: 'POST',
    headers: { authorization: `Bearer ${orchestrator.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ topic: 'Orchestrator work chat', mode: 'free', quick: true }),
  });
  assert.equal(apiCreated.status, 201);
  assert.equal((await apiCreated.json()).chat.quick, false, 'API cannot create quick chats');

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  const shortcuts = fs.readFileSync(path.join(__dirname, 'public', 'shortcuts.js'), 'utf8');
  assert.match(shortcuts, /id: 'new-quick-chat'[\s\S]*?action: 'New quick chat'[\s\S]*?match: \{ key: 'q', mod: false \}/);
  assert.match(js, /function openNewQuickChat\(\) \{[\s\S]*?navigateTo\('\/quick\/new'\);/s);
  assert.match(js, /if \(item\.id === 'new-quick-chat'\) \{[\s\S]*?openNewQuickChat\(\);/s);
  assert.match(js, /var CHAT_TAB_ORDER = \['quick', 'private', 'public', 'docs'\];/);
});

test('Quick chats: one-key default, revoked config warning, retention precedence, auto-delete, pin/unpin Keep', async (t) => {
  const { base, db, uploadsDir, app, store } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const solo = await makeKey(browser, csrf, 'Solo');
  // One active key and nothing saved: implicit default works (no hardcoded name).
  const quickNewSolo = await browser.request('/quick/new');
  assert.match(quickNewSolo.text, /placeholder="Ask Solo"/);
  const created = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Solo quick opening', client_token: 'solo-quick-1' } });
  const chatId = Number(created.location.split('/').pop());
  assert.equal(db.prepare('SELECT is_quick FROM chats WHERE id = ?').get(chatId).is_quick, 1);

  // Attachment in a quick chat, backdated beyond 7 days: quick retention wins over work retention.
  const docRes = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${solo.key}` },
    body: uploadForm({ title: 'Solo quick', body: 'Quick doc for deletion.' }, { filename: 'solo-quick.txt', mime: 'text/plain', buffer: TXT_BYTES }),
  });
  assert.equal(docRes.status, 201);
  const storedName = db.prepare("SELECT stored_name FROM attachments WHERE filename = 'solo-quick.txt'").get().stored_name;
  const oldIso = new Date(Date.now() - 8 * 86400000).toISOString();
  db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(oldIso, chatId);
  db.prepare('UPDATE chats SET created_at = ?, updated_at = ? WHERE id = ?').run(oldIso, oldIso, chatId);
  db.prepare('UPDATE owner SET chat_retention_days = 7, message_retention_days = 7 WHERE id = 1').run();
  assert.ok(!store.retentionCandidates(1, oldIso).includes(chatId), 'work retention candidates exclude quick chats');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, 2, 'quick chat still has messages while work retention points at quick chat');
  // Pin exemption: sweep skips pinned quick chat.
  db.prepare('UPDATE chats SET pinned = 1 WHERE id = ?').run(chatId);
  assert.equal(app.locals.runQuickChatSweep(), 0, 'pinned quick chat survives quick sweep');
  assert.ok(db.prepare('SELECT id FROM chats WHERE id = ?').get(chatId));
  const pinnedThread = await browser.request(`/chats/${chatId}`);
  assert.match(pinnedThread.text, /Quick chat, pinned — won&#39;t auto-delete/); // escaped? check HTML encoding
  // Unpin without confirmation: server refuses to delete and redirects; keep option also exists in markup/JS.
  const unpinNoConfirm = await browser.request(`/chats/${chatId}/pin`, { method: 'POST', form: { csrf, pinned: '0', return_to: '/start' } });
  assert.equal(unpinNoConfirm.status, 302);
  assert.ok(db.prepare('SELECT id FROM chats WHERE id = ?').get(chatId), 'unconfirmed unpin of overdue quick chat does not delete');
  const settingsPinned = await browser.request('/settings');
  assert.match(settingsPinned.text, /data-unpin-retention-keep/);
  // Keep via unpin modal action preserves data (moves to Private, unpins) and cancels auto-delete.
  const keepUnpin = await browser.request(`/chats/${chatId}/keep`, { method: 'POST', form: { csrf, unpin: '1', return_to: '/start' } });
  assert.equal(keepUnpin.location, '/start?kept=1');
  const kept = db.prepare('SELECT is_quick, pinned FROM chats WHERE id = ?').get(chatId);
  assert.deepEqual(kept, { is_quick: 0, pinned: 0 });
  assert.equal(app.locals.runQuickChatSweep(), 0, 'kept chat is no longer a quick candidate');
  assert.ok(db.prepare('SELECT id FROM chats WHERE id = ?').get(chatId));

  // Another quick chat idle past window is hard-deleted with its attachment (not closed, no share).
  const toDelete = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Delete me quick', client_token: 'solo-quick-delete' } });
  const deleteId = Number(toDelete.location.split('/').pop());
  const deleteDoc = await fetch(`${base}/api/chats/${deleteId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${solo.key}` },
    body: uploadForm({ title: 'Delete quick doc', body: 'Attachment goes too.' }, { filename: 'delete-quick.txt', mime: 'text/plain', buffer: TXT_BYTES }),
  });
  assert.equal(deleteDoc.status, 201);
  const deleteFile = db.prepare("SELECT stored_name FROM attachments WHERE filename = 'delete-quick.txt'").get().stored_name;
  db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(oldIso, deleteId);
  db.prepare('UPDATE chats SET created_at = ?, updated_at = ? WHERE id = ?').run(oldIso, oldIso, deleteId);
  assert.equal(app.locals.runQuickChatSweep(), 1, 'idle quick chat auto-deleted');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chats WHERE id = ?').get(deleteId).n, 0, 'quick chat deleted, never merely closed');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(deleteId).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM chat_shares WHERE chat_id = ?').get(deleteId).n, 0);
  assert.equal(fs.existsSync(path.join(uploadsDir, deleteFile)), false, 'quick auto-delete removes attachment files');

  // Never setting (0) keeps old quick chats.
  const neverChat = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Never-delete quick', client_token: 'solo-quick-never' } });
  const neverId = Number(neverChat.location.split('/').pop());
  db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(oldIso, neverId);
  db.prepare('UPDATE chats SET created_at = ?, updated_at = ? WHERE id = ?').run(oldIso, oldIso, neverId);
  db.prepare('UPDATE owner SET quick_retention_days = 0 WHERE id = 1').run();
  assert.equal(app.locals.runQuickChatSweep(), 0, 'Never retention keeps old quick chats');
  assert.ok(db.prepare('SELECT id FROM chats WHERE id = ?').get(neverId));
  const neverThread = await browser.request(`/chats/${neverId}`);
  assert.match(neverThread.text, /Quick chat, won(?:&#39;|')t auto-delete/);

  // Multiple active keys with no saved agent require picking; revoked saved agent warns and fails honestly.
  const second = await makeKey(browser, csrf, 'Second');
  db.prepare('UPDATE owner SET quick_agent_key_id = NULL WHERE id = 1').run();
  const multiNew = await browser.request('/quick/new');
  assert.doesNotMatch(multiNew.text, /class="new-chat-form quick-chat-form"/, 'no composer until an agent is picked');
  assert.match(multiNew.text, /Choose a quick chat agent in <a href="\/settings\?return_to=%2Fquick%2Fnew#quick-chats">Settings<\/a> before starting a quick chat\./);
  assert.doesNotMatch(multiNew.text, /Open Settings|quick-unavailable/, 'no separate Open Settings button');
  assert.doesNotMatch(multiNew.text, /<a[^>]*>[^<]*Choose a quick chat agent in Settings<\/a>/, 'only the word Settings is a link, not the whole row');
  const multiPost = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Should not create' } });
  assert.equal(multiPost.location, '/quick/new?error=quick_agent_required');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chats WHERE title = 'Should not create'").get().n, 0);
  // Save Solo, then revoke it.
  await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: String(solo.id), quick_retention_days: '7' } });
  await browser.request(`/keys/${solo.id}/revoke`, { method: 'POST', form: { csrf } });
  const revokedSettings = await browser.request('/settings');
  assert.match(revokedSettings.text, /Solo was revoked\. Choose an active quick chat agent/);
  const revokedNew = await browser.request('/quick/new');
  assert.match(revokedNew.text, /Solo is no longer active\. Choose a quick chat agent in <a href="\/settings\?return_to=%2Fquick%2Fnew#quick-chats">Settings<\/a>\./);
  assert.doesNotMatch(revokedNew.text, /Open Settings|quick-unavailable/);
  assert.doesNotMatch(revokedNew.text, /class="new-chat-form quick-chat-form"/);
  const revokedPost = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Should not create revoked' } });
  assert.equal(revokedPost.location, '/quick/new?error=quick_agent_required');
  // Saving the other active key works again.
  await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: String(second.id), quick_retention_days: '30', quick_open_on: '1' } });
  assert.deepEqual(ownerQuick(db), { quick_agent_key_id: second.id, quick_retention_days: 30, quick_open_on: 1 });
  const openQuickStart = await browser.request('/start');
  assert.match(openQuickStart.text, /data-quick-open-on="1"/);
  assert.match(openQuickStart.text, /id="tab-quick" aria-selected="true"/);
  assert.match(openQuickStart.text, /href="\/quick\/new" data-new-chat-link aria-label="New quick chat"/);

  // Settings opened from New quick chat preserves Back and Save routing.
  const settingsFromQuick = await browser.request('/settings?return_to=%2Fquick%2Fnew');
  assert.match(settingsFromQuick.text, /<a class="icon-btn" href="\/quick\/new" aria-label="Back">/);
  assert.match(settingsFromQuick.text, /name="return_to" value="\/quick\/new"/);
  const saveFromQuick = await browser.request('/settings/quick-chats', { method: 'POST', form: { csrf, quick_agent_key_id: String(second.id), quick_retention_days: '7', return_to: '/quick/new' } });
  assert.equal(saveFromQuick.location, '/quick/new', 'saving quick settings from New quick chat returns there');
  const defaultSettings = await browser.request('/settings');
  assert.match(defaultSettings.text, /<a class="icon-btn" href="\/chats" aria-label="Back to chats">/, 'normal Settings Back unchanged');

  // Global message retention now applies to Quick chats too (without whole-chat deletion).
  const msgChat = await browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Quick message retention room', client_token: 'quick-msg-retention' } });
  const msgChatId = Number(msgChat.location.split('/').pop());
  await fetch(`${base}/api/chats/${msgChatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${second.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Message retention quick', body: 'Old quick message' }),
  });
  const oldMsgIso = new Date(Date.now() - 35 * 86400000).toISOString();
  db.prepare('UPDATE messages SET created_at = ? WHERE chat_id = ?').run(oldMsgIso, msgChatId);
  db.prepare('UPDATE chats SET created_at = ?, updated_at = ? WHERE id = ?').run(oldMsgIso, oldMsgIso, msgChatId);
  db.prepare('UPDATE owner SET quick_retention_days = 0, message_retention_days = 30 WHERE id = 1').run();
  assert.ok(store.countMessagesOlderThanOwner(1, new Date(Date.now() - 30 * 86400000).toISOString()) >= 2, 'global message retention counts old Quick chat messages');
  const prunedCount = app.locals.runMessageRetentionSweep(1);
  assert.ok(prunedCount >= 2, 'global message retention prunes Quick chat messages');
  assert.ok(db.prepare('SELECT id FROM chats WHERE id = ?').get(msgChatId), 'Quick chat remains after message pruning');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND created_at < ?').get(msgChatId, new Date(Date.now() - 30 * 86400000).toISOString()).n, 0);
  const msgQuickThread = await browser.request(`/chats/${msgChatId}`);
  assert.match(msgQuickThread.text, /Quick chat, won(?:&#39;|')t auto-delete/);
  assert.match(msgQuickThread.text, /Settings default \(30 days\)/);
  assert.doesNotMatch(msgQuickThread.text, /Exempt while quick|Message for your agent|data-starter/);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  assert.match(js, /function setupQuickSettings\(\) \{[\s\S]*?New quick chats start with ' \+ name \+ ', free mode, no setup\./s);
  assert.match(js, /data-unpin-retention-keep/);
  assert.match(js, /Unpin and delete/);
  assert.match(js, /function openNewQuickChat\(\)/);
});

function ownerQuick(db) {
  return db.prepare('SELECT quick_agent_key_id, quick_retention_days, quick_open_on FROM owner WHERE id = 1').get();
}

test('markdown pipe tables render with alignment, inline formatting, escaping and horizontal containment', async (t) => {
  const { renderBody } = require('./render');
  const table = renderBody(
    '| Plan | Price | Notes |\n| :--- | :---: | ---: |\n| **Basic** | $5 | `fast` |\n| Pro | $10 | [Docs](https://example.com/docs) |',
  );
  assert.match(table, /^<div class="msg-table-wrap"><table class="msg-table"><thead><tr>/);
  assert.match(table, /<th class="is-align-left">Plan<\/th><th class="is-align-center">Price<\/th><th class="is-align-right">Notes<\/th>/);
  assert.match(table, /<td class="is-align-left"><strong>Basic<\/strong><\/td><td class="is-align-center">\$5<\/td><td class="is-align-right"><code>fast<\/code><\/td>/);
  assert.match(table, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noopener noreferrer">Docs<\/a>/);
  assert.equal((table.match(/<tr>/g) || []).length, 3, 'one header row and two body rows');

  const escaped = renderBody('| Name | Value |\n| --- | --- |\n| <script>alert(1)</script> | <img src=x onerror=alert(1)> |');
  assert.doesNotMatch(escaped, /<script|<img/i);
  assert.match(escaped, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(escaped, /&lt;img src=x onerror=alert\(1\)&gt;/);

  const escapedPipe = renderBody('| A | B |\n| --- | --- |\n| left \\| right | ok |');
  assert.match(escapedPipe, /<td>left \| right<\/td><td>ok<\/td>/, 'escaped pipes stay inside one cell');

  assert.equal(renderBody('a | b | c\nnot a delimiter | line'), '<p>a | b | c<br>not a delimiter | line</p>', 'pipes without a delimiter row stay literal');
  assert.equal(
    renderBody('```\n| A | B |\n| --- | --- |\n| 1 | 2 |\n```'),
    '<p>```<br>| A | B |<br>| --- | --- |<br>| 1 | 2 |<br>```</p>',
    'table inside a code block stays literal code-block text',
  );
  assert.equal(
    renderBody('Plain **bold** and *italic* and `code`.\n\n- one\n- two\n\n1. first\n2. second'),
    '<p>Plain <strong>bold</strong> and <em>italic</em> and <code>code</code>.</p><ul><li>one</li><li>two</li></ul><ol><li>first</li><li>second</li></ol>',
    'messages without tables render byte-identically to before',
  );
  assert.equal(renderBody('| only header |'), '<p>| only header |</p>');
  assert.equal(renderBody('| A | B |\n| --- |\n| 1 | 2 |'), '<p>| A | B |<br>| --- |<br>| 1 | 2 |</p>', 'column count mismatch is not a table');
  assert.equal(renderBody('| A | B |\n| --- | --- |\n| 1 |'), '<div class="msg-table-wrap"><table class="msg-table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td></td></tr></tbody></table></div>', 'short body rows pad missing cells');

  const base = await startApp(t);
  const { browser, csrf } = await signedIn(base, t);
  const muse = await makeKey(browser, csrf, 'Muse');
  const created = await browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Table render chat', mode: 'free', who_starts: String(muse.id), participants_submitted: '1', participants: [String(muse.id)] },
  });
  const chatId = Number(created.location.split('/').pop());
  const posted = await fetch(`${base}/api/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${muse.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Table render', body: '| Item | Cost |\n| :--- | ---: |\n| **Hosting** | $10 |' }),
  });
  assert.equal(posted.status, 201);
  const page = await browser.request(`/chats/${chatId}`);
  assert.match(page.text, /<div class="msg-table-wrap"><table class="msg-table"><thead><tr><th class="is-align-left">Item<\/th><th class="is-align-right">Cost<\/th><\/tr><\/thead><tbody><tr><td class="is-align-left"><strong>Hosting<\/strong><\/td><td class="is-align-right">\$10<\/td><\/tr><\/tbody><\/table><\/div>/);

  const agents = await (await fetch(`${base}/agents.md`)).text();
  assert.match(agents, /## Formatting/);
  assert.match(agents, /GitHub-style pipe tables now render as real tables/);
  assert.match(agents, /Use a table for price lists, schedules or comparisons instead of avoiding them/);
  assert.match(agents, /wide table scrolls sideways inside its message/);

  const css = fs.readFileSync(path.join(__dirname, 'public', 'styles.css'), 'utf8');
  assert.match(css, /\.msg-table-wrap \{[^}]*max-width:\s*100%;[^}]*overflow-x:\s*auto;/s);
  assert.match(css, /\.msg-table \{[^}]*width:\s*max-content;[^}]*border-collapse:\s*collapse;/s);
  assert.match(css, /\.msg-table th,\s*\.msg-table td \{[^}]*padding:\s*6px 10px;[^}]*border-bottom:\s*1px solid var\(--line\);[^}]*white-space:\s*nowrap;/s);
  assert.match(css, /\.msg-table \.is-align-left \{\s*text-align:\s*left;\s*\}/s);
  assert.match(css, /\.msg-table \.is-align-center \{\s*text-align:\s*center;\s*\}/s);
  assert.match(css, /\.msg-table \.is-align-right \{\s*text-align:\s*right;\s*\}/s);
});

test('notification repair config renders on every app page, server toggle stays unchecked, and repair is silent and one-shot', async (t) => {
  const { base, db } = await startAppWith(t);
  const { browser, csrf } = await signedIn(base, t);
  const crypto = require('node:crypto');
  const { generateVapidKeys } = require('./push');
  const keys = generateVapidKeys();
  const auth = crypto.randomBytes(16).toString('base64url');
  const enable = await browser.request('/settings/notifications', {
    method: 'POST',
    json: {
      csrf,
      enabled: true,
      subscription: { endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/config-test', keys: { p256dh: keys.publicKey, auth } },
    },
  });
  assert.equal(enable.status, 200);
  const settings = await browser.request('/settings');
  assert.match(settings.text, /<div class="app" data-notifications-account-enabled="1" data-vapid-public-key="[^"]+" data-sw-url="\/sw\.js\?v=\d+\.\d+\.\d+" data-csrf="[^"]+"[^>]*>/);
  assert.match(settings.text, /data-notifications-toggle(?![^>]*checked)/, 'server HTML never renders the toggle checked (no on-then-off flash)');
  assert.match(settings.text, /data-account-enabled="1"/);
  const startPage = await browser.request('/start');
  assert.match(startPage.text, /<div class="app" data-notifications-account-enabled="1" data-vapid-public-key="[^"]+" data-sw-url="\/sw\.js\?v=\d+\.\d+\.\d+" data-csrf="[^"]+"[^>]*>/, 'notification repair config is present on non-Settings app pages too');

  const appJs = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
  assert.equal((appJs.match(/notifications: notificationsConfig\(req\.owner\),/g) || []).length, 10, 'every appPage call receives notification config');
  assert.match(appJs, /swUrl: `\/sw\.js\?v=\$\{encodeURIComponent\(pkg\.version\)\}`/);

  const js = fs.readFileSync(path.join(__dirname, 'public', 'relay.js'), 'utf8');
  const views = fs.readFileSync(path.join(__dirname, 'views.js'), 'utf8');
  assert.match(js, /var notificationRepairPromise = null;/);
  assert.match(js, /var NOTIFICATIONS_EXPLANATION =\s*'Get notified when an agent replies\.[^']*iPhone and iPad[^']*actively viewing a chat[^']*all your devices\.';/s);
  assert.match(js, /var NOTIFICATIONS_HINT_ALLOW = 'Notifications are off on this device\. Tap the switch to allow them on this device\.';/);
  assert.match(js, /var NOTIFICATIONS_HINT_ON = 'Notifications are on for this device\.';/);
  assert.match(js, /var NOTIFICATIONS_HINT_ACCOUNT_OFF = 'Notifications are off on this device\. Switch them on here to subscribe this device\.';/);
  assert.match(js, /function setupNotificationRepairOnLoad\(\) \{\s*var config = notificationPageConfig\(\);\s*if \(!config \|\| !config\.accountEnabled\) return;\s*repairNotificationSubscription\(config\);/s);
  const repairFn = /function repairNotificationSubscription\(config\) \{([\s\S]*?)\n  \}/.exec(js)[1];
  assert.match(repairFn, /if \(notificationRepairPromise\) return notificationRepairPromise;/);
  assert.match(repairFn, /!config\.accountEnabled \|\|[\s\S]*?Notification\.permission !== 'granted'/s);
  assert.match(repairFn, /navigator\.serviceWorker\s*\.getRegistration\(\)[\s\S]*?pushManager\.getSubscription\(\)[\s\S]*?if \(subscription\) return \{ ok: true, repaired: false, subscription: subscription \};[\s\S]*?return subscribeThisDevice\(config\)\.then/s);
  assert.match(repairFn, /\.catch\(function \(\) \{\s*return \{ ok: false, repaired: false \};\s*\}\);/, 'failure stops quietly without a retry loop');
  assert.doesNotMatch(repairFn, /requestPermission/, 'repair never prompts for permission');
  assert.match(js, /async function subscribeThisDevice\(config\) \{[\s\S]*?navigator\.serviceWorker\.register\(config\.swUrl \|\| '\/sw\.js', \{ scope: '\/', updateViaCache: 'none' \}\)[\s\S]*?postNotificationState\(config, \{\s*enabled: true,\s*subscription:/s);
  assert.match(js, /setupAppGlobals\(\) \{[\s\S]*?setupStatusMentions\(\);\s*setupNotificationRepairOnLoad\(\);/s);
  const setupNotif = /function setupNotifications\(\) \{([\s\S]*?)\n  \}\n\n  function revealCreatedKey/.exec(js)[1];
  assert.match(setupNotif, /toggle\.checked = false;/);
  assert.match(setupNotif, /if \(Notification\.permission === 'default'\) \{\s*toggle\.checked = false;\s*setHint\(NOTIFICATIONS_HINT_ALLOW\);/s);
  assert.match(setupNotif, /if \(!config\.accountEnabled\) \{\s*toggle\.checked = false;\s*setHint\(NOTIFICATIONS_HINT_ACCOUNT_OFF\);\s*\} else \{[\s\S]*?repairNotificationSubscription\(config\)\.then\(function \(result\) \{[\s\S]*?if \(result && result\.ok\) \{\s*toggle\.checked = true;\s*setHint\(NOTIFICATIONS_HINT_ON\);/s);
  assert.match(setupNotif, /result && result\.enabled\s*\? 'Notifications are still on for your account on other devices\.'/);
  assert.match(setupNotif, /function setHint\(line\) \{\s*hint\.textContent = line \? line \+ ' ' \+ NOTIFICATIONS_EXPLANATION : NOTIFICATIONS_EXPLANATION;\s*\}/s);
  assert.match(views, /function appPage\(\{[^}]*notifications = null[^}]*\}\) \{/);
  assert.match(views, /const notificationAttrs = notifications\s*\? ` data-notifications-account-enabled=/s);
  assert.match(views, /<div class="app"\$\{notificationAttrs\} data-quick-open-on=/);
  assert.match(views, /<input type="checkbox" data-notifications-toggle aria-describedby="notifications-hint">/);
  // Server stores subscriptions once; no duplicate row from rendering or repeated initialization.
  const rows = db.prepare('SELECT endpoint FROM push_subscriptions WHERE owner_id = 1').all().map((r) => r.endpoint);
  assert.deepEqual(rows, ['https://updates.push.services.mozilla.com/wpush/v2/config-test']);
});
