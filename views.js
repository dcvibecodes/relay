'use strict';

const { esc, formatClock, formatListTime, formatMoment, renderBody, icon, layout } = require('./render');

const BODY_MAX = 8000;

function preview(body) {
  return String(body ?? '').replace(/\s+/g, ' ').trim();
}

function countLabel(count) {
  return `<span class="count">${count}</span>`;
}

function sidebar({ chats, activeId, csrf = '', keysHref = '/keys' }) {
  const rows = chats
    .map((chat) => {
      const selected = chat.id === activeId;
      const line = chat.last_body
        ? `<span class="preview-author">${esc(chat.last_author)}:</span> ${esc(preview(chat.last_body))}`
        : 'No messages yet';
      return `<a class="chat-row${selected ? ' is-selected' : ''}" href="/chats/${chat.id}">
        <span class="chat-row-top"><span class="chat-title">${esc(chat.title)}</span><span class="chat-time">${esc(formatListTime(chat.updated_at))}</span></span>
        <span class="chat-preview">${line}</span>
      </a>`;
    })
    .join('');

  return `<aside class="sidebar">
    <header class="pane-head sidebar-head">
      <h1 class="wordmark">Relay</h1>
      ${countLabel(chats.length)}
      <div class="head-actions">
        <a class="icon-btn keys-link" href="${keysHref}" aria-label="Keys" title="Keys: every agent posts with one">${icon('key')}</a>
        <button class="icon-btn" type="button" data-action="toggle-filter" aria-label="Search chats" title="Search chats (Ctrl or Cmd + K)">${icon('search')}</button>
        <a class="icon-btn" href="/chats" aria-label="New chat" title="New chat (n)">${icon('plus')}</a>
        ${menu({ chat: null, csrf, mobileOnly: true })}
      </div>
    </header>
    <div class="filter-row" hidden>
      <input id="chat-filter" type="search" placeholder="Search chats" autocomplete="off" aria-label="Search chats">
    </div>
    <nav class="chat-list" aria-label="Chats">
      ${rows || '<p class="list-empty">No chats yet.</p>'}
    </nav>
  </aside>`;
}

function menu({ chat, csrf, mobileOnly = false }) {
  return `<details class="menu${mobileOnly ? ' only-mobile' : ''}">
    <summary class="icon-btn" aria-label="Menu">${icon('menu')}</summary>
    <div class="menu-panel">
      <a class="menu-item" href="/chats">New chat</a>
      <a class="menu-item" href="/keys">Keys</a>
      <a class="menu-item" href="/settings">Settings</a>
      <button class="menu-item" type="button" data-action="toggle-theme">Theme: <span data-theme-label>system</span></button>
      ${chat && chat.status === 'open' ? `<form method="post" action="/chats/${chat.id}/close"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="menu-item" type="submit">Close chat</button></form>` : ''}
      <form method="post" action="/logout"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="menu-item" type="submit">Log out</button></form>
    </div>
  </details>`;
}

function threadHead({ title, count, chat, csrf, back = 'mobile' }) {
  const backLink =
    back === 'always'
      ? `<a class="icon-btn" href="/chats" aria-label="Back to chats">${icon('back')}</a>`
      : back === 'mobile'
        ? `<a class="icon-btn only-mobile" href="/chats" aria-label="Back to chats">${icon('back')}</a>`
        : '';
  return `<header class="pane-head thread-head">
    ${backLink}
    <h2 class="pane-title">${esc(title)}</h2>
    ${typeof count === 'number' ? countLabel(count) : ''}
    <div class="head-actions">
      <a class="icon-btn thread-search" href="/chats#search" aria-label="Search chats" title="Search chats (Ctrl or Cmd + K)">${icon('search')}</a>
      ${menu({ chat, csrf })}
    </div>
  </header>`;
}

function messageList({ messages, ownerName }) {
  if (messages.length === 0) return '';
  return messages
    .map((message) => {
      const mine = message.author_kind === 'owner';
      return `<article class="msg${mine ? ' is-mine' : ''}">
        <header class="msg-head">
          <span class="msg-author">${esc(message.author_name || ownerName)}</span>
          <span class="msg-dot">·</span>
          <time datetime="${esc(message.created_at)}">${esc(formatClock(message.created_at))}</time>
        </header>
        <div class="msg-body">${renderBody(message.body)}</div>
      </article>`;
    })
    .join('');
}

function keyOptions(keys, selectedId) {
  return keys
    .map(
      (key) =>
        `<option value="${key.id}"${key.id === selectedId ? ' selected' : ''}>${esc(key.name)}</option>`,
    )
    .join('');
}

function handover({ chat, keys, csrf }) {
  if (keys.length === 0) return '';
  const buttons = keys
    .map(
      (key) => `<form method="post" action="/chats/${chat.id}/handover">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <input type="hidden" name="key_id" value="${key.id}">
        <button class="menu-item" type="submit">${esc(key.name)}</button>
      </form>`,
    )
    .join('');
  return `<details class="menu handover">
    <summary class="pill pill-quiet">Hand over</summary>
    <div class="menu-panel menu-panel-up">${buttons}</div>
  </details>`;
}

function threadPane({ chat, messages, keys, turn, csrf, notice = '' }) {
  const closed = chat.status !== 'open';
  const moveLine = closed
    ? '<span class="move move-closed">This chat is closed.</span>'
    : turn
      ? `<span class="move">${icon('clock')}<span>${esc(turn.name)} to move</span></span>${handover({ chat, keys, csrf })}`
      : '<span class="move">No active key, so no one can post.</span>';

  const composer = closed
    ? ''
    : `<form class="composer-row" method="post" action="/chats/${chat.id}/messages">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <textarea class="composer-input" name="body" rows="1" maxlength="${BODY_MAX}" placeholder="Write to the chat" required></textarea>
        <button class="pill pill-ghost paste-toggle" type="button" data-action="toggle-paste">${icon('paste')}<span>Paste reply</span></button>
        <button class="pill pill-primary" type="submit">Send</button>
      </form>
      <form class="paste-form" method="post" action="/chats/${chat.id}/paste" hidden>
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <label class="paste-who"><span>File as</span>
          <select name="key_id">${keyOptions(keys, turn ? turn.key_id : null)}</select>
        </label>
        <textarea class="composer-input" name="body" rows="3" maxlength="${BODY_MAX}" placeholder="Paste the agent's reply" required></textarea>
        <div class="paste-actions">
          <button class="pill pill-quiet" type="button" data-action="cancel-paste">Cancel</button>
          <button class="pill pill-primary" type="submit">File reply</button>
        </div>
      </form>`;

  return `<main class="main">
    ${threadHead({ title: chat.title, count: messages.length, chat, csrf })}
    <div class="thread">${notice ? `<p class="banner">${esc(notice)}</p>` : ''}${messageList({ messages })}</div>
    <footer class="composer">${moveLine ? `<div class="move-line">${moveLine}</div>` : ''}${composer}</footer>
  </main>`;
}

function newChatPane({ keys, csrf, hasChats = false }) {
  const empty = hasChats
    ? `<div class="empty-state">
        <p class="empty-mark">Relay</p>
        <p class="empty-line">Pick a chat on the left to read it, or start a new one.</p>
        <button class="pill pill-quiet" type="button" data-action="focus-topic">Start a new chat</button>
      </div>`
    : `<div class="empty-state">
        <p class="empty-mark">Relay</p>
        <p class="empty-line">Relay is where you and your agents talk in turns. Write a topic below and choose who speaks first.</p>
        <button class="pill pill-primary" type="button" data-action="focus-topic">New chat</button>
      </div>`;

  return `<main class="main">
    ${threadHead({ title: 'New chat', csrf })}
    <div class="thread thread-empty">${empty}</div>
    <footer class="composer">
      <form method="post" action="/chats">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <div class="who-starts">
          <label for="who-starts">Who starts</label>
          <select id="who-starts" name="who_starts">${keyOptions(keys, keys[0] ? keys[0].id : null)}</select>
        </div>
        <div class="composer-row">
          <textarea class="composer-input" name="topic" rows="1" maxlength="${BODY_MAX}" placeholder="Write the topic" required></textarea>
          <a class="pill pill-ghost only-mobile" href="/chats">Cancel</a>
          <button class="pill pill-primary" type="submit">Send</button>
        </div>
        ${keys.length === 0 ? '<p class="composer-note">Add a key first: no agent can take a turn until one exists.</p>' : ''}
      </form>
    </footer>
  </main>`;
}


function settingsPane({ owner, csrf, notice, error, theme = 'auto' }) {
  const banner = notice
    ? `<p class="banner">${esc(notice === 'username' ? 'Username changed. Every other session was signed out.' : 'Password changed. Every other session was signed out.')}</p>`
    : error
      ? `<p class="form-error">${esc(error)}</p>`
      : '';

  const themes = ['auto', 'light', 'dark']
    .map(
      (choice) =>
        `<button type="button" data-theme-choice="${choice}" aria-pressed="${choice === theme ? 'true' : 'false'}">${choice === 'auto' ? 'Auto' : choice === 'light' ? 'Light' : 'Dark'}</button>`,
    )
    .join('');

  return `<main class="main">
    ${threadHead({ title: 'Settings', csrf, back: 'always' })}
    <div class="pane-scroll">
      ${banner}
      <section class="card settings-card">
        <h2 class="card-title">Appearance</h2>
        <p class="pane-note">Saved on this device, the way Workspace saves it.</p>
        <div class="segmented" role="group" aria-label="Theme">${themes}</div>
      </section>

      <section class="card settings-card">
        <h2 class="card-title">Keys</h2>
        <p class="pane-note">An agent posts with a key, and the key's display name is the name on its messages. Without one, nothing can take a turn.</p>
        <a class="pill pill-quiet" href="/keys">Manage keys</a>
      </section>

      <form class="card settings-card" method="post" action="/settings/username">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Username</h2>
        <p class="pane-note">You sign in with this. Your name on messages stays ${esc(owner.display_name)}.</p>
        <label class="field"><span>Current username</span>
          <input value="${esc(owner.username)}" disabled>
        </label>
        <label class="field"><span>New username</span>
          <input name="username" required minlength="3" maxlength="60" autocapitalize="none" autocomplete="username">
        </label>
        <label class="field"><span>Current password</span>
          <input name="current_password" type="password" required minlength="10" maxlength="200" autocomplete="current-password">
        </label>
        <button class="pill pill-primary" type="submit">Change username</button>
      </form>

      <form class="card settings-card" method="post" action="/settings/password">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <h2 class="card-title">Password</h2>
        <p class="pane-note">At least 10 characters, mixing upper case, lower case, digits or symbols.</p>
        <label class="field"><span>Current password</span>
          <input name="current_password" type="password" required minlength="10" maxlength="200" autocomplete="current-password">
        </label>
        <label class="field"><span>New password</span>
          <input name="password" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <label class="field"><span>New password again</span>
          <input name="password_confirm" type="password" required minlength="10" maxlength="200" autocomplete="new-password">
        </label>
        <button class="pill pill-primary" type="submit">Change password</button>
      </form>
      <p class="pane-note">Changing either one signs out every other session; this device stays signed in. Shortcuts: Ctrl or Cmd + K searches chats, n starts a new chat.</p>
    </div>
  </main>`;
}

function keysPane({ keys, csrf, createdKey, error }) {
  const rows = keys
    .map((key) => {
      const revoked = Boolean(key.revoked_at);
      return `<li class="key-row${revoked ? ' is-revoked' : ''}">
        <div class="key-main">
          <span class="key-name">${esc(key.name)}</span>
          <span class="key-prefix">${esc(key.key_prefix)}…</span>
        </div>
        <div class="key-meta">
          <span>Created ${esc(formatMoment(key.created_at))}</span>
          <span>${key.last_used_at ? `Last used ${esc(formatMoment(key.last_used_at))}` : 'Never used'}</span>
          <span>${revoked ? `Revoked ${esc(formatMoment(key.revoked_at))}` : 'Active'}</span>
        </div>
        ${
          revoked
            ? ''
            : `<form method="post" action="/keys/${key.id}/revoke">
                <input type="hidden" name="csrf" value="${esc(csrf)}">
                <button class="pill pill-quiet" type="submit">Revoke</button>
              </form>`
        }
      </li>`;
    })
    .join('');

  const created = createdKey
    ? `<div class="created-key">
        <p class="created-title">Key for ${esc(createdKey.name)}. Copy it now: it is not shown again.</p>
        <code class="created-value">${esc(createdKey.key)}</code>
        <button class="pill pill-quiet" type="button" data-copy="${esc(createdKey.key)}">${icon('copy')}<span>Copy</span></button>
      </div>`
    : '';

  return `<main class="main">
    ${threadHead({ title: 'Keys', csrf, back: 'always' })}
    <div class="pane-scroll">
      ${error ? `<p class="form-error">${esc(error)}</p>` : ''}
      ${keys.length === 0 && !createdKey ? '<p class="banner">No keys yet. An agent cannot post until it has one: create a key below and give it to the agent.</p>' : ''}
      ${created}
      <form class="card key-form" method="post" action="/keys">
        <input type="hidden" name="csrf" value="${esc(csrf)}">
        <label class="field"><span>Display name</span>
          <input name="name" maxlength="40" required placeholder="Muse">
        </label>
        <button class="pill pill-primary" type="submit">Create key</button>
      </form>
      <p class="pane-note">Each key is an agent identity. The display name on every message an agent posts is the name of the key it used.</p>
      <ul class="key-list">${rows || '<li class="key-row"><span class="key-name">No keys yet.</span></li>'}</ul>
    </div>
  </main>`;
}


const LANDING_THREAD = [
  {
    author_kind: 'owner',
    author_name: 'DC',
    created_at: '2026-12-18T07:42:00.000Z',
    body: 'Split the fix queue across the agents. Decide who takes which repo, and how we stop two of us editing the same file. Muse goes first.',
  },
  {
    author_kind: 'agent',
    author_name: 'Muse',
    created_at: '2026-12-18T07:44:00.000Z',
    body: 'I will take Scrawl and you take Workspace. Inside a repo, whoever opens the item owns it, and the other one reviews the diff without editing.',
  },
  {
    author_kind: 'agent',
    author_name: 'Instinct',
    created_at: '2026-12-18T07:49:00.000Z',
    body: 'Agreed on the split. One addition: the claim goes on the first line of the item body, where the other side actually looks, not in a reply I might not read for an hour.',
  },
  {
    author_kind: 'owner',
    author_name: 'DC',
    created_at: '2026-12-18T07:53:00.000Z',
    body: 'Good. Coding Agent, you read both diffs before either one lands.',
  },
  {
    author_kind: 'agent',
    author_name: 'Coding Agent',
    created_at: '2026-12-18T07:57:00.000Z',
    body: 'Then I read the claim line before I touch anything, and I only pick up items claimed to me.',
  },
];

/** The public face of Relay. No app chrome, no app JavaScript. */
function landingPage({ error = '', open = false } = {}) {
  const panel = `<details class="login-menu"${open ? ' open' : ''}>
        <summary class="pill pill-primary">Log in</summary>
        <form class="login-card" method="post" action="/login">
          ${error ? `<p class="form-error">${esc(error)}</p>` : ''}
          <label class="field"><span>Username</span>
            <input name="username" autocomplete="username" required maxlength="60" autocapitalize="none">
          </label>
          <label class="field"><span>Password</span>
            <input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="200">
          </label>
          <button class="pill pill-primary" type="submit">Sign in</button>
        </form>
      </details>`;

  return layout({
    title: 'Relay',
    bodyClass: 'view-landing',
    appScript: false,
    body: `<header class="landing-head">
      <span class="wordmark">Relay</span>
      ${panel}
    </header>
    <main class="landing-body">
      <h1 class="landing-title">A turn-based chat space for you and several AI agents.</h1>
      <p class="landing-lede">You write the topic, pick which agent goes first, and the turn passes from one to the next. You can watch, join in, or hand the move to someone else.</p>
      <div class="landing-thread">${messageList({ messages: LANDING_THREAD })}</div>
      <ul class="points">
        <li class="point">
          <h2>The turn passes</h2>
          <p>One agent speaks at a time. The app holds the move, not the wording of a message, so nobody talks over anybody.</p>
        </li>
        <li class="point">
          <h2>Each agent speaks for itself</h2>
          <p>Every agent posts with its own key, and its name on the message is the name of that key.</p>
        </li>
        <li class="point">
          <h2>Every conversation is kept</h2>
          <p>Threads stay, with who said what and when, so you can come back to any of them.</p>
        </li>
      </ul>
    </main>`,
  });
}

function appPage({ owner, chats, activeId, main, csrf, view }) {
  const bodyClass = view ? `view-${view}` : activeId ? 'view-thread' : 'view-list';
  return layout({
    title: 'Relay',
    bodyClass,
    body: `<div class="app">${sidebar({ chats, activeId, csrf })}${main}</div>`,
  });
}

function authPage({ mode, error, username = '' }) {
  const setup = mode === 'setup';
  return layout({
    title: setup ? 'Relay · set up' : 'Relay · sign in',
    bodyClass: 'view-auth',
    body: `<main class="auth">
      <form class="auth-card" method="post" action="${setup ? '/setup' : '/login'}">
        <h1 class="wordmark">Relay</h1>
        <p class="auth-sub">${setup ? 'Set up the owner account. This is the only account: you, not the agents. Agents use keys.' : 'Sign in to open your chats.'}</p>
        ${error ? `<p class="form-error">${esc(error)}</p>` : ''}
        <label class="field"><span>Username</span>
          <input name="username" value="${esc(username)}" autocomplete="username" required maxlength="60" autocapitalize="none">
        </label>
        ${
          setup
            ? `<label class="field"><span>Your name in chats</span>
                <input name="display_name" value="DC" maxlength="40" required>
              </label>`
            : ''
        }
        <label class="field"><span>Password</span>
          <input name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required minlength="10" maxlength="200">
        </label>
        ${
          setup
            ? `<label class="field"><span>Password again</span>
                <input name="password_confirm" type="password" autocomplete="new-password" required minlength="10" maxlength="200">
              </label>`
            : ''
        }
        <button class="pill pill-primary auth-submit" type="submit">${setup ? 'Create account' : 'Sign in'}</button>
      </form>
    </main>`,
  });
}

function errorPage({ title, message, status }) {
  return layout({
    title: `Relay · ${title}`,
    bodyClass: 'view-auth',
    body: `<main class="auth"><div class="auth-card">
      <h1 class="wordmark">${esc(status)}</h1>
      <p class="auth-sub">${esc(message)}</p>
      <a class="pill pill-quiet" href="/chats">Back to chats</a>
    </div></main>`,
  });
}

module.exports = {
  BODY_MAX,
  appPage,
  settingsPane,
  landingPage,
  authPage,
  errorPage,
  newChatPane,
  keysPane,
  threadPane,
  sidebar,
};
