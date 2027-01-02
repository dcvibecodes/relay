'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Database = require('better-sqlite3');

const { createApp } = require('./app');
const { openDatabase } = require('./db');
const planRules = require('./plans');

function parseCookies(response) {
  const jar = {};
  for (const line of response.headers.getSetCookie ? response.headers.getSetCookie() : []) {
    const pair = line.split(';')[0];
    const idx = pair.indexOf('=');
    jar[pair.slice(0, idx)] = decodeURIComponent(pair.slice(idx + 1));
  }
  return jar;
}

function client(base) {
  let cookie = '';
  async function request(urlPath, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.cookie = cookie;
    let body;
    if (options.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(options.form)) {
        if (Array.isArray(value)) value.forEach((item) => params.append(key, item));
        else params.append(key, value);
      }
      body = params.toString();
    } else if (options.json) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    }
    const response = await fetch(base + urlPath, { method: options.method || 'GET', headers, body, redirect: 'manual' });
    const setCookie = parseCookies(response);
    if (setCookie.relay_session) cookie = `relay_session=${encodeURIComponent(setCookie.relay_session)}`;
    const text = await response.text();
    return { status: response.status, location: response.headers.get('location'), text, headers: response.headers };
  }
  return { request, cookie: () => cookie };
}

function csrfOf(html) {
  const match = /name="csrf" value="([^"]+)"/.exec(html);
  return match ? match[1] : '';
}

async function startApp(t, options = {}) {
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plans-uploads-'));
  const { app, db, store } = createApp({
    dbPath: ':memory:',
    uploadsDir,
    linkPreviewFetcher: async () => null,
    silentKeys: true,
    ...options,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => {
    server.close();
    db.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  });
  return { base, db, store, app };
}

async function startFakeHarness(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plans-harness-'));
  const socketPath = path.join(dir, 'harness.sock');
  const token = 'plans-test-token';
  const state = {
    provider: {
      configured: true,
      base_url: 'https://provider.invalid/v1',
      model: 'secret-provider-model-xyz',
      enabled: true,
      max_monthly_tokens: 0,
      has_key: true,
      ...(options.provider || {}),
    },
    agents: new Map(),
    agentCalls: [],
    entitlements: new Map(),
    usage: { '1': { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } },
    nextId: 1,
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const parsed = raw ? JSON.parse(raw) : {};
      const url = new URL(req.url, 'http://harness.local');
      const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (req.headers['x-harness-token'] !== token) return send(401, { ok: false, error: 'unauthorized' });
      if (url.pathname === '/health') return send(200, { ok: true, version: '1.10.0', protocol: 1, agents: state.agents.size, enabled_agents: state.agents.size });
      if (url.pathname === '/managed-provider' && req.method === 'GET') return send(200, { ok: true, provider: state.provider });
      if (url.pathname === '/usage/owner') {
        const owner = url.searchParams.get('owner_id');
        const usage = state.usage[owner] || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
        return send(200, { ok: true, owner_id: Number(owner), ...usage });
      }
      if (url.pathname === '/usage/by-owner') return send(200, { ok: true, month: '2027-01', owners: [] });
      if (url.pathname === '/entitlements' && req.method === 'POST') {
        state.entitlements.set(Number(parsed.owner_id), parsed);
        return send(200, { ok: true, entitlement: parsed });
      }
      if (url.pathname === '/agents' && req.method === 'POST') {
        state.agentCalls.push(parsed);
        const id = 'h' + state.nextId++;
        const publicAgent = {
          id,
          owner_id: parsed.owner_id,
          relay_key_id: parsed.relay_key_id,
          name: parsed.name,
          provider_mode: parsed.provider_mode,
          model: state.provider.model,
          base_url: state.provider.base_url,
          permission: parsed.permission,
          quick_memory: Boolean(parsed.quick_memory),
          token_budget: parsed.token_budget,
          enabled: true,
          status: 'connected',
          last_error: '',
          has_provider_key: true,
          has_relay_key: true,
        };
        state.agents.set(id, { public: publicAgent, relayKey: parsed.relay_key });
        return send(200, { ok: true, agent: publicAgent, tested: true });
      }
      if (url.pathname === '/agents' && req.method === 'GET') {
        const owner = Number(url.searchParams.get('owner_id'));
        return send(200, { ok: true, agents: [...state.agents.values()].filter((a) => Number(a.public.owner_id) === owner).map((a) => a.public) });
      }
      const agentMatch = /^\/agents\/([^/]+)(?:\/(memory|test))?$/.exec(url.pathname);
      if (agentMatch) {
        const agent = state.agents.get(agentMatch[1]);
        if (!agent) return send(404, { ok: false, error: 'agent_not_found' });
        if (agentMatch[2] === 'memory' && req.method === 'GET') return send(200, { ok: true, files: {}, entries: [] });
        if (agentMatch[2] === 'test') return send(200, { ok: true, tested: true, reply: 'OK', agent: agent.public });
        if (req.method === 'GET' && !agentMatch[2]) return send(200, { ok: true, agent: agent.public, usage: { total: 0, prompt: 0, completion: 0 }, usage_days: [], tasks: [], audit: [] });
      }
      send(200, { ok: true });
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  t.after(() => {
    try {
      server.close();
    } catch {
      /* closed */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { socketPath, token, state };
}

async function setupAdmin(base) {
  const browser = client(base);
  const setup = await browser.request('/setup');
  assert.equal(setup.status, 200);
  const created = await browser.request('/setup', {
    method: 'POST',
    form: { username: 'admin', display_name: 'Admin', password: 'correct-horse-battery', password_confirm: 'correct-horse-battery' },
  });
  assert.equal(created.status, 200);
  const start = await browser.request('/start');
  return { browser, csrf: csrfOf(start.text) };
}

async function register(base, username, next = '') {
  const browser = client(base);
  const created = await browser.request('/register', {
    method: 'POST',
    form: { username, password: 'Correct-Horse-9', password_confirm: 'Correct-Horse-9', ...(next ? { next } : {}) },
  });
  assert.equal(created.status, 200);
  const recovery = /class="created-value recovery-code">([^<]+)</.exec(created.text);
  assert.ok(recovery, 'signup shows a recovery code');
  const location = next || '/start';
  assert.ok(created.text.includes(`<a class="pill pill-primary auth-submit" href="${location}">I have saved it</a>`), 'recovery page continues to the safe next route');
  return { browser, location, recoveryCode: recovery[1].trim() };
}

test('8.2.0 plan model: trial, Pro, Max, expiry, overrides, allowances and monthly reset', () => {
  const now = new Date('2027-01-25T12:00:00.000Z');
  const provider = { configured: true, has_key: true, enabled: true, base_url: 'https://provider.invalid/v1', model: 'm', max_monthly_tokens: 0 };
  const trialStart = '2027-01-01T00:00:00.000Z';
  const trialEnd = '2027-01-31T00:00:00.000Z';
  const active = planRules.computeEntitlement(
    { plan: 'free', trial_started_at: trialStart, trial_ends_at: trialEnd },
    { now, provider },
  );
  assert.equal(active.harnessAllowed, true);
  assert.equal(active.defaultModelAllowed, true);
  assert.equal(active.allowance.kind, 'trial');
  assert.equal(active.allowance.limit, 2000000);
  assert.equal(active.allowance.startedAt, trialStart);
  assert.equal(active.allowance.resetsAt, trialEnd);
  assert.equal(active.banner.state, 'trial_ending');
  assert.equal(active.ownModelAllowed, false);

  const expired = planRules.computeEntitlement(
    { plan: 'free', trial_started_at: trialStart, trial_ends_at: '2027-01-10T00:00:00.000Z' },
    { now, provider },
  );
  assert.equal(expired.harnessAllowed, false);
  assert.equal(expired.defaultModelAllowed, false);
  assert.equal(expired.banner.state, 'trial_ended');
  assert.equal(expired.allowance.kind, 'none');

  const pro = planRules.computeEntitlement({ plan: 'pro', plan_started_at: '2027-01-10T00:00:00.000Z' }, { now, provider });
  assert.equal(pro.harnessAllowed, true);
  assert.equal(pro.defaultModelAllowed, true);
  assert.equal(pro.ownModelAllowed, false);
  assert.equal(pro.allowance.limit, 5000000);
  assert.equal(pro.allowance.startedAt, '2027-01-10T00:00:00.000Z');
  assert.equal(pro.allowance.resetsAt, '2027-02-01T00:00:00.000Z');
  assert.equal(pro.banner, null);

  const grandfatheredPro = planRules.computeEntitlement({ plan: 'pro', own_model_grandfathered: 1 }, { now, provider });
  assert.equal(grandfatheredPro.ownModelAllowed, true);

  const max = planRules.computeEntitlement({ plan: 'max', plan_started_at: '2026-12-20T00:00:00.000Z' }, { now, provider });
  assert.equal(max.ownModelAllowed, true);
  assert.equal(max.defaultModelAllowed, true);
  assert.equal(max.allowance.limit, 20000000);
  assert.equal(max.allowance.startedAt, '2027-01-01T00:00:00.000Z');
  assert.equal(max.allowance.resetsAt, '2027-02-01T00:00:00.000Z');

  const capped = planRules.computeEntitlement({ plan: 'max' }, { now, provider: { ...provider, max_monthly_tokens: 1234 } });
  assert.equal(capped.allowance.limit, 1234, 'admin emergency ceiling can cap a plan allowance');

  const noProvider = planRules.computeEntitlement({ plan: 'pro' }, { now, provider: { ...provider, enabled: false } });
  assert.equal(noProvider.harnessAllowed, true);
  assert.equal(noProvider.defaultModelPolicy, true);
  assert.equal(noProvider.defaultModelAllowed, false);
  assert.equal(noProvider.allowance.kind, 'none');

  const blocked = planRules.computeEntitlement({ plan: 'max', harness_access_override: 'block' }, { now, provider });
  assert.equal(blocked.harnessAllowed, false);
  assert.equal(blocked.defaultModelAllowed, false);
  assert.equal(blocked.ownModelAllowed, false);

  const overrideFree = planRules.computeEntitlement({ plan: 'free', managed_access_override: 'allow' }, { now, provider });
  assert.equal(overrideFree.harnessAllowed, true);
  assert.equal(overrideFree.defaultModelAllowed, true);
  assert.equal(overrideFree.allowance.limit, 2000000);
  assert.equal(overrideFree.allowance.kind, 'override_monthly');
  assert.equal(overrideFree.allowance.resetsAt, '2027-02-01T00:00:00.000Z');
});

test('8.2.0 launch migration gives existing Free a fresh 30-day trial once and preserves paid plans and overrides', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plan-migration-'));
  const file = path.join(dir, 'relay.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = new Database(file);
  raw.exec(`
    CREATE TABLE owner (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      plan TEXT NOT NULL DEFAULT 'free',
      storage_limit_bytes INTEGER,
      harness_access_override TEXT,
      managed_access_override TEXT,
      created_at TEXT NOT NULL
    );
  `);
  const insert = raw.prepare(
    'INSERT INTO owner (username, display_name, password_hash, is_admin, plan, storage_limit_bytes, harness_access_override, managed_access_override, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
  );
  insert.run('freeplain', 'Free Plain', 'x', 0, 'free', null, null, null, '2026-01-01T00:00:00.000Z');
  insert.run('freeblocked', 'Free Blocked', 'x', 0, 'free', null, 'block', null, '2026-01-01T00:00:00.000Z');
  insert.run('freeallow', 'Free Allow', 'x', 0, 'free', null, null, 'allow', '2026-01-01T00:00:00.000Z');
  insert.run('prouser', 'Pro User', 'x', 0, 'pro', 512 * 1024 * 1024, null, null, '2026-01-01T00:00:00.000Z');
  insert.run('maxuser', 'Max User', 'x', 0, 'max', null, null, null, '2026-01-01T00:00:00.000Z');
  insert.run('root', 'Root', 'x', 1, 'free', null, null, null, '2026-01-01T00:00:00.000Z');
  raw.close();

  let db = openDatabase(file);
  const owners = Object.fromEntries(db.prepare('SELECT * FROM owner').all().map((row) => [row.username, row]));
  assert.ok(owners.freeplain.trial_started_at && owners.freeplain.trial_ends_at, 'plain Free gets a launch trial');
  const trialMs = Date.parse(owners.freeplain.trial_ends_at) - Date.parse(owners.freeplain.trial_started_at);
  assert.equal(trialMs, 30 * 86400000);
  assert.equal(owners.freeplain.trial_source, 'launch');
  assert.equal(owners.freeblocked.trial_started_at, null, 'admin block is not overridden by a trial');
  assert.equal(owners.freeblocked.harness_access_override, 'block');
  assert.equal(owners.freeallow.trial_started_at, null, 'existing admin grant is preserved without adding a trial');
  assert.equal(owners.freeallow.managed_access_override, 'allow');
  assert.equal(owners.freeallow.own_model_grandfathered, 1);
  assert.equal(owners.prouser.plan, 'pro');
  assert.equal(owners.prouser.storage_limit_bytes, 512 * 1024 * 1024);
  assert.equal(owners.prouser.own_model_grandfathered, 1, 'existing Pro keeps own-model ability');
  assert.ok(owners.prouser.plan_started_at);
  assert.equal(owners.maxuser.plan, 'max');
  assert.equal(owners.maxuser.storage_limit_bytes, null);
  assert.equal(db.prepare("SELECT value FROM app_meta WHERE key='new_trials_enabled'").get().value, '1');
  const firstTrialEnd = owners.freeplain.trial_ends_at;
  db.close();

  db = openDatabase(file);
  assert.equal(db.prepare("SELECT trial_ends_at FROM owner WHERE username='freeplain'").get().trial_ends_at, firstTrialEnd);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM owner WHERE username='freeplain'").get().n, 1);
  db.close();
});

test('8.2.0 new signup gets trial, Default agent and Quick Chat with no provider details; banner dismisses per state', async (t) => {
  const fake = await startFakeHarness(t);
  const { base, db, store } = await startApp(t, { harness: { socketPath: fake.socketPath, token: fake.token } });
  const admin = await setupAdmin(base);
  const user = await register(base, 'newbie', '/quick/new');
  assert.equal(user.location, '/quick/new');
  const ownerRow = db.prepare("SELECT * FROM owner WHERE username='newbie'").get();
  assert.ok(ownerRow.trial_started_at && ownerRow.trial_ends_at);
  assert.equal(Date.parse(ownerRow.trial_ends_at) - Date.parse(ownerRow.trial_started_at), 30 * 86400000);
  const defaultBinding = store.getDefaultHarnessBinding(ownerRow.id);
  assert.ok(defaultBinding && defaultBinding.is_default === 1, 'signup provisions the Default agent binding');
  const created = fake.state.agentCalls.find((call) => Number(call.owner_id) === ownerRow.id);
  assert.equal(created.name, 'Default agent');
  assert.equal(created.provider_mode, 'managed');
  const entPush = fake.state.entitlements.get(ownerRow.id);
  assert.equal(entPush.harness_allowed, true);
  assert.equal(entPush.managed_allowed, true);
  assert.equal(entPush.allowance_kind, 'trial');
  assert.equal(entPush.allowance_limit, 2000000);
  assert.equal(entPush.own_model_allowed, false);

  const quick = await user.browser.request('/quick/new');
  assert.equal(quick.status, 200);
  assert.match(quick.text, /placeholder="Ask Default agent"/);
  assert.doesNotMatch(quick.text, /Pick an agent in/);
  assert.match(quick.text, /data-account-banner="trial_active"/);
  assert.match(quick.text, /data-account-banner-text>Free trial: Agent Harness, Default agent and Default model\./);
  assert.match(quick.text, /<time datetime="[^"]+" data-local-time="moment">/);
  for (const page of [quick.text, (await user.browser.request('/start')).text, (await user.browser.request('/settings')).text, (await user.browser.request('/harness')).text]) {
    assert.doesNotMatch(page, /secret-provider-model-xyz|provider\.invalid/i);
    const visible = page.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ');
    assert.doesNotMatch(visible, /deepseek|\bBYOK\b|included model|managed model/i);
  }
  const settings = await user.browser.request('/settings');
  assert.match(settings.text, /Free trial/);
  assert.match(settings.text, /Trial ends <time datetime=/);
  assert.match(settings.text, /0 of 2,000,000 tokens used \(input \+ output\) for this trial\./);
  const plans = await client(base).request('/plans');
  assert.match(plans.text, /5 million Default model tokens a month under fair use/);
  assert.match(plans.text, /20 million Default model tokens a month under fair use/);
  assert.doesNotMatch(plans.text, /DeepSeek|BYOK|included model/i);
  const faq = await client(base).request('/how-to-use');
  assert.doesNotMatch(faq.text, /DeepSeek|BYOK|included model/i);

  // Quick Chat can be sent immediately with Default agent and no setup.
  const csrf = csrfOf(quick.text);
  const sent = await user.browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Hello Default agent' } });
  assert.equal(sent.status, 302);
  assert.match(sent.location, /^\/quick\//);
  assert.equal(ownerRow.quick_agent_key_id, null, 'default selection does not overwrite an explicit user choice');

  // Exhausting the shared account allowance pauses Default model with a plain reset message.
  fake.state.usage[String(ownerRow.id)] = { prompt_tokens: 1500000, completion_tokens: 500000, total_tokens: 2000000 };
  const limitedQuick = await user.browser.request('/quick/new');
  assert.match(limitedQuick.text, /Default model limit reached\. Resets <time datetime=/);
  assert.doesNotMatch(limitedQuick.text, /placeholder="Ask Default agent"/);
  const limitedSubmit = await user.browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Too much' } });
  assert.equal(limitedSubmit.status, 302);
  assert.equal(limitedSubmit.location, '/quick/new?error=default_model_allowance');
  const limitedSettings = await user.browser.request('/settings');
  assert.match(limitedSettings.text, /2,000,000 of 2,000,000 tokens used \(input \+ output\) for this trial\./);
  assert.match(limitedSettings.text, /Limit reached\./);
  fake.state.usage[String(ownerRow.id)] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  // Dismissing the active-trial banner is account-wide and permanent for that state.
  const dismiss = await user.browser.request('/account/banner/dismiss', { method: 'POST', form: { csrf, state: 'trial_active', return_to: '/start' } });
  assert.equal(dismiss.status, 302);
  const startAfter = await user.browser.request('/start');
  assert.doesNotMatch(startAfter.text, /data-account-banner="trial_active"/);
  assert.equal(store.listBannerDismissals(ownerRow.id).some((row) => row.state === 'trial_active'), true);

  // The seven-day state is separate and can appear after the first was dismissed.
  const nearEnd = new Date(Date.now() + 3 * 86400000).toISOString();
  db.prepare('UPDATE owner SET trial_started_at = ?, trial_ends_at = ? WHERE id = ?').run(
    new Date(Date.now() - 27 * 86400000).toISOString(),
    nearEnd,
    ownerRow.id,
  );
  const ending = await user.browser.request('/start');
  assert.match(ending.text, /data-account-banner="trial_ending"/);
  assert.match(ending.text, /Trial ends soon\. Default agent pauses unless you upgrade or bring your own agent\./);
  assert.match(ending.text, new RegExp(nearEnd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await user.browser.request('/account/banner/dismiss', { method: 'POST', form: { csrf, state: 'trial_ending', return_to: '/start' } });
  assert.doesNotMatch((await user.browser.request('/start')).text, /data-account-banner="trial_ending"/);

  // Expiry hides all banners after dismissal, pauses access, keeps chats, and shows the status in Settings.
  db.prepare('UPDATE owner SET trial_started_at = ?, trial_ends_at = ? WHERE id = ?').run(
    new Date(Date.now() - 31 * 86400000).toISOString(),
    new Date(Date.now() - 86400000).toISOString(),
    ownerRow.id,
  );
  const ended = await user.browser.request('/start');
  assert.match(ended.text, /data-account-banner="trial_ended"/);
  assert.match(ended.text, /Trial ended\. Agent Harness and Default agent are unavailable on Free\. Bring your own agent or upgrade\./);
  await user.browser.request('/account/banner/dismiss', { method: 'POST', form: { csrf, state: 'trial_ended', return_to: '/start' } });
  const endedDismissed = await user.browser.request('/start');
  assert.doesNotMatch(endedDismissed.text, /data-account-banner=/);
  const endedSettings = await user.browser.request('/settings');
  assert.match(endedSettings.text, /Trial ended <time datetime=/);
  assert.match(endedSettings.text, /Agent Harness and Default agent are paused\./);
  assert.equal(fake.state.entitlements.get(ownerRow.id).harness_allowed, false);
  assert.ok(store.getDefaultHarnessBinding(ownerRow.id), 'expiry keeps the Default agent binding and its history');

  const expiredQuick = await user.browser.request('/quick/new');
  assert.match(expiredQuick.text, /Trial ended\. Default agent needs Relay Pro or Relay Max\./);
  assert.doesNotMatch(expiredQuick.text, /placeholder="Ask Default agent"/);
  const blockedQuick = await user.browser.request('/quick/new', { method: 'POST', form: { csrf, body: 'Should not start' } });
  assert.equal(blockedQuick.status, 302);
  assert.equal(blockedQuick.location, '/quick/new?error=trial_ended');

  // External Relay-key agents keep working after expiry.
  const keyPage = await user.browser.request('/keys', { method: 'POST', form: { csrf, name: 'External' } });
  const key = /relay_sk_[A-Za-z0-9_-]+/.exec(keyPage.text)[0];
  const me = await fetch(`${base}/api/me`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(me.status, 200);

  // Upgrade to Pro restores the same Default agent and gives the 5M monthly allowance.
  const target = store.listAdminUsers().find((u) => u.username === 'newbie');
  const upgrade = await admin.browser.request(`/admin/users/${target.id}/plan`, { method: 'POST', form: { csrf: admin.csrf, plan: 'pro', storage_mb: '' } });
  assert.equal(upgrade.status, 302);
  const restored = await user.browser.request('/quick/new');
  assert.match(restored.text, /placeholder="Ask Default agent"/);
  assert.equal(store.getDefaultHarnessBinding(ownerRow.id).harness_agent_id, defaultBinding.harness_agent_id);
  assert.equal(fake.state.entitlements.get(ownerRow.id).allowance_limit, 5000000);
  assert.equal(fake.state.entitlements.get(ownerRow.id).allowance_kind, 'monthly');
  assert.equal(fake.state.agentCalls.filter((call) => Number(call.owner_id) === ownerRow.id && call.name === 'Default agent').length, 1, 'upgrade does not create a duplicate Default agent');
  assert.equal(fake.state.agents.size, 1, 'admin does not get a Default agent');

  // Max unlocks the own-model option while Default model stays available.
  await admin.browser.request(`/admin/users/${target.id}/plan`, { method: 'POST', form: { csrf: admin.csrf, plan: 'max', storage_mb: '' } });
  const maxSettings = await user.browser.request('/harness');
  assert.match(maxSettings.text, /<strong>My own model key<\/strong>/);
  assert.match(maxSettings.text, /name="provider_mode" value="byok"/);
  assert.match(maxSettings.text, /Default agent keeps Default model\. Extra agents use your own model key with tool-call support\./);
  assert.equal(fake.state.entitlements.get(ownerRow.id).allowance_limit, 20000000);
  assert.equal(fake.state.entitlements.get(ownerRow.id).own_model_allowed, true);
  assert.equal(fake.state.entitlements.get(ownerRow.id).managed_allowed, true);
});

test('8.2.0 saved chat with Default agent shows plain expiry notice while other agents and admin overrides work', async (t) => {
  const fake = await startFakeHarness(t);
  const { base, db, store } = await startApp(t, { harness: { socketPath: fake.socketPath, token: fake.token } });
  const admin = await setupAdmin(base);
  const user = await register(base, 'saveduser');
  const owner = db.prepare("SELECT * FROM owner WHERE username='saveduser'").get();
  const binding = store.getDefaultHarnessBinding(owner.id);
  const defaultKeyId = binding.relay_key_id;
  const start = await user.browser.request('/start');
  const csrf = csrfOf(start.text);
  const saved = await user.browser.request('/chats', {
    method: 'POST',
    form: { csrf, topic: 'Chat with Default agent', mode: 'free', participants_submitted: '1', participants: [String(defaultKeyId)] },
  });
  assert.equal(saved.status, 302);
  const chatId = Number(saved.location.split('/').pop());
  await user.browser.request(`/chats/${chatId}/messages`, { method: 'POST', form: { csrf, body: 'Keep this message' } });
  const countBefore = db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n;
  fake.state.usage[String(owner.id)] = { prompt_tokens: 1800000, completion_tokens: 200000, total_tokens: 2000000 };
  const limitedThread = await user.browser.request(`/chats/${chatId}`);
  assert.match(limitedThread.text, /Default model limit reached\. Resets on \d{4}-\d{2}-\d{2}\./);
  fake.state.usage[String(owner.id)] = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  db.prepare('UPDATE owner SET trial_started_at = ?, trial_ends_at = ? WHERE id = ?').run(
    new Date(Date.now() - 31 * 86400000).toISOString(),
    new Date(Date.now() - 86400000).toISOString(),
    owner.id,
  );
  const thread = await user.browser.request(`/chats/${chatId}`);
  assert.equal(thread.status, 200);
  assert.match(thread.text, /Trial ended\. Default agent needs Relay Pro or Relay Max\./);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, countBefore, 'expiry does not delete messages');
  assert.equal(fake.state.entitlements.get(owner.id).harness_allowed, false);

  // Admin support override restores access without granting a second trial.
  const expiredTrialEnd = db.prepare('SELECT trial_ends_at FROM owner WHERE id = ?').get(owner.id).trial_ends_at;
  const target = store.listAdminUsers().find((u) => u.username === 'saveduser');
  await admin.browser.request(`/admin/users/${target.id}/plan`, { method: 'POST', form: { csrf: admin.csrf, plan: 'free', storage_mb: '', harness_access: '', managed_access: 'allow' } });
  const afterOverride = db.prepare('SELECT * FROM owner WHERE id = ?').get(owner.id);
  assert.equal(afterOverride.managed_access_override, 'allow');
  const restored = await user.browser.request('/quick/new');
  assert.match(restored.text, /placeholder="Ask Default agent"/);
  assert.equal(fake.state.entitlements.get(owner.id).harness_allowed, true);
  assert.equal(fake.state.entitlements.get(owner.id).managed_allowed, true);
  assert.equal(fake.state.entitlements.get(owner.id).allowance_limit, 2000000);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?').get(chatId).n, countBefore, 'restore keeps messages');
  assert.equal(afterOverride.trial_ends_at, expiredTrialEnd, 'override does not create a second trial');
});

test('8.2.0 admin new-trial kill switch stops new signup trials without affecting existing users or paid plans', async (t) => {
  const fake = await startFakeHarness(t);
  const { base, store } = await startApp(t, { harness: { socketPath: fake.socketPath, token: fake.token } });
  const admin = await setupAdmin(base);
  const existing = await register(base, 'existingtrial');
  const before = store.getOwner(store.listAdminUsers().find((u) => u.username === 'existingtrial').id);
  assert.ok(before.trial_ends_at);
  const stop = await admin.browser.request('/admin/trials', { method: 'POST', form: { csrf: admin.csrf, new_trials_enabled: '0' } });
  assert.equal(stop.status, 302);
  assert.equal(store.getMeta('new_trials_enabled'), '0');
  const fresh = await register(base, 'notrial');
  const freshOwner = store.getOwner(store.listAdminUsers().find((u) => u.username === 'notrial').id);
  assert.equal(freshOwner.trial_started_at, null);
  assert.equal(store.getDefaultHarnessBinding(freshOwner.id), null);
  const freshSettings = await fresh.browser.request('/settings');
  assert.match(freshSettings.text, /Relay Pro — \$5\/month/);
  const existingOwner = store.getOwner(before.id);
  assert.equal(existingOwner.trial_ends_at, before.trial_ends_at, 'existing trial is unchanged by the kill switch');
  assert.ok(store.getDefaultHarnessBinding(existingOwner.id));
  // Re-enabling affects future signups only, not accounts that already missed the trial.
  await admin.browser.request('/admin/trials', { method: 'POST', form: { csrf: admin.csrf, new_trials_enabled: '1' } });
  const afterEnable = await register(base, 'trialagain');
  const againOwner = store.getOwner(store.listAdminUsers().find((u) => u.username === 'trialagain').id);
  assert.ok(againOwner.trial_started_at);
  assert.equal(store.getOwner(freshOwner.id).trial_started_at, null);
});


test('8.2.0 without a configured Default model signup does not promise or provision a trial', async (t) => {
  const fake = await startFakeHarness(t, { provider: { configured: false, enabled: false, has_key: false, model: '', base_url: '' } });
  const { base, store } = await startApp(t, { harness: { socketPath: fake.socketPath, token: fake.token } });
  await setupAdmin(base);
  const user = await register(base, 'selfhosted');
  const owner = store.getOwner(store.listAdminUsers().find((u) => u.username === 'selfhosted').id);
  assert.equal(owner.trial_started_at, null);
  assert.equal(store.getDefaultHarnessBinding(owner.id), null);
  assert.equal(fake.state.agentCalls.length, 0);
  const settings = await user.browser.request('/settings');
  assert.doesNotMatch(settings.text, /Free trial|Trial ends/);
  assert.match(settings.text, /Bring your own external agents with Relay keys\./);
  const quick = await user.browser.request('/quick/new');
  assert.doesNotMatch(quick.text, /Default agent/);
  assert.match(quick.text, /Pick an agent in/);
  const plans = await client(base).request('/plans');
  assert.match(plans.text, /30-day Default agent trial/);
  assert.doesNotMatch(plans.text, /when available/i);
});

test('8.3.0 Default model is limited to Default agent; Max extra agents use your own model key', async (t) => {
  const fake = await startFakeHarness(t);
  const { base, db, store } = await startApp(t, { harness: { socketPath: fake.socketPath, token: fake.token } });
  const admin = await setupAdmin(base);
  const user = await register(base, 'agentlimit');
  const owner = db.prepare("SELECT * FROM owner WHERE username='agentlimit'").get();
  const defaultBinding = store.getDefaultHarnessBinding(owner.id);
  assert.ok(defaultBinding);
  const start = await user.browser.request('/start');
  const csrf = csrfOf(start.text);

  // Trial account: Default agent only, no create form and server-side rejection.
  const trialHarness = await user.browser.request('/harness');
  assert.match(trialHarness.text, /Default model is limited to Default agent\. Extra agents need your own model key on Relay Max\./);
  assert.doesNotMatch(trialHarness.text, /action="\/harness\/create"/);
  assert.equal(fake.state.agentCalls.filter((call) => Number(call.owner_id) === owner.id).length, 1);
  let res = await user.browser.request('/harness/create', { method: 'POST', form: { csrf, name: 'Second Default', provider_mode: 'managed' } });
  assert.equal(res.status, 403);
  assert.match(res.text, /Default model is limited to Default agent\. Extra agents use your own model key on Relay Max\./);
  res = await user.browser.request('/harness/create', {
    method: 'POST',
    form: { csrf, name: 'Own Too Soon', provider_mode: 'byok', base_url: 'https://own.example/v1', model: 'own-model', provider_key: 'own-secret' },
  });
  assert.equal(res.status, 403);
  assert.match(res.text, /Your own model key needs Relay Max\./);
  assert.equal(fake.state.agentCalls.filter((call) => Number(call.owner_id) === owner.id).length, 1, 'no additional Default model agent was created');

  // Max: the create form is fixed to the My own model key label and succeeds.
  const target = store.listAdminUsers().find((u) => u.username === 'agentlimit');
  res = await admin.browser.request(`/admin/users/${target.id}/plan`, { method: 'POST', form: { csrf: admin.csrf, plan: 'max', storage_mb: '' } });
  assert.equal(res.status, 302);
  const maxHarness = await user.browser.request('/harness');
  assert.match(maxHarness.text, /Default agent keeps Default model\. Extra agents use your own model key with tool-call support\./);
  assert.match(maxHarness.text, /name="provider_mode" value="byok"/);
  assert.match(maxHarness.text, /<strong>My own model key<\/strong>/);
  assert.doesNotMatch(maxHarness.text, /<select name="provider_mode"/);
  res = await user.browser.request('/harness/create', {
    method: 'POST',
    form: { csrf, name: 'Extra Own Agent', provider_mode: 'byok', base_url: 'https://own.example/v1', model: 'own-model', provider_key: 'own-secret' },
  });
  assert.equal(res.status, 302);
  assert.match(res.location, /notice=harness_created/);
  const calls = fake.state.agentCalls.filter((call) => Number(call.owner_id) === owner.id);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].provider_mode, 'byok');
  assert.equal(calls[1].name, 'Extra Own Agent');
  res = await user.browser.request('/harness/create', { method: 'POST', form: { csrf, name: 'Second Default', provider_mode: 'managed' } });
  assert.equal(res.status, 403);
  assert.match(res.text, /Default model is limited to Default agent\./);
  assert.equal(fake.state.agentCalls.filter((call) => Number(call.owner_id) === owner.id).length, 2);

  // Default agent cannot be switched to the own-model option or deleted.
  const defaultId = defaultBinding.harness_agent_id;
  const defaultPage = await user.browser.request(`/harness?agent=${encodeURIComponent(defaultId)}`);
  assert.equal(defaultPage.status, 200);
  assert.match(defaultPage.text, /<strong>Default model<\/strong>/);
  assert.doesNotMatch(defaultPage.text, /Delete agent/, 'Default agent has no delete control');
  res = await user.browser.request(`/harness/agents/${encodeURIComponent(defaultId)}/update`, {
    method: 'POST',
    form: { csrf, provider_mode: 'byok', base_url: 'https://own.example/v1', model: 'own-model', provider_key: 'own-secret' },
  });
  assert.equal(res.status, 302);
  assert.match(res.location, /error=harness_default_agent_fixed/);
  res = await user.browser.request(`/harness/agents/${encodeURIComponent(defaultId)}/delete`, { method: 'POST', form: { csrf } });
  assert.equal(res.status, 302);
  assert.match(res.location, /error=harness_default_agent_fixed/);
  assert.ok(fake.state.agents.has(defaultId), 'Default agent remains');
  assert.ok(store.getDefaultHarnessBinding(owner.id), 'Default binding remains');
});
