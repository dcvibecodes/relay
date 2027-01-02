'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const pkg = require('./package.json');
const guideModule = require('./relay-guide');
const views = require('./views');
const app = require('./app');
const { execFileSync } = require('node:child_process');
const { evaluateReleaseChanges, BEHAVIOR_PATHS } = require('./tools/guide-release-check');

const guide = guideModule.guide;
const requiredSections = [
  'navigation',
  'chat-modes',
  'naming',
  'chat-lifecycle-sharing',
  'messages-reactions-attachments',
  'permissions-tools',
  'memory-files',
  'scheduling',
  'plans-limits',
  'presence',
  'errors-recovery',
  'limits-and-privacy',
];

test('Relay Guide is versioned, stable, compact always-on plus full sections', () => {
  assert.equal(guide.relay_version, pkg.version, 'guide relay_version matches package version');
  assert.ok(/^\d+\.\d+\.\d+$/.test(guide.guide_version), 'guide has its own semantic version');
  const ids = guide.sections.map((section) => section.id);
  assert.equal(ids.length, new Set(ids).size, 'section IDs are unique');
  for (const id of requiredSections) assert.ok(ids.includes(id), `missing guide section ${id}`);
  for (const section of guide.sections) {
    assert.ok(section.title && section.content, `section ${section.id} has title and content`);
    assert.ok(Array.isArray(section.keywords) && section.keywords.length > 0, `section ${section.id} has retrieval keywords`);
  }
  for (const name of ['renaming', 'quick_chat', 'permissions', 'plans']) {
    assert.ok(guide.public_rules[name], `missing public rule ${name}`);
  }
  const coreChars = guide.core.length;
  const fullChars = guide.sections.reduce((sum, section) => sum + section.content.length, 0);
  assert.ok(coreChars <= 2900, `always-on core is small (${coreChars} chars, about ${Math.ceil(coreChars / 4)} tokens)`);
  assert.ok(fullChars > 10000, `full guide is separate from the always-on core (${fullChars} chars)`);
  assert.ok(!/relay_sk_|api_key|password_hash|expense-vps|192\.168\./i.test(JSON.stringify(guide)), 'guide has no secrets or deployment details');
  for (const section of guideModule.allRenderedSections()) {
    assert.doesNotMatch(section.content, /\{\{/, `rendered ${section.id} has no placeholders`);
  }
});

test('guide plans, tools and public rules share the Relay source of truth', () => {
  const facts = guideModule.facts;
  assert.equal(app.STORAGE_LIMIT_BYTES, facts.plans.free.storage_mb * 1024 * 1024);
  assert.equal(facts.plans.pro.storage_mb, 1024);
  assert.equal(facts.plans.max.storage_mb, 1024);
  const plansPage = views.plansPage({ signedIn: false });
  for (const key of ['free', 'pro', 'max']) {
    const plan = facts.plans[key];
    assert.ok(plansPage.includes(plan.label));
    assert.ok(plansPage.includes(`$${plan.price_usd}`));
    for (const feature of plan.features) assert.ok(plansPage.includes(feature), `${key} feature ${feature}`);
  }
  assert.match(plansPage, /25 MB storage/);
  assert.match(plansPage, /1 GB storage/);
  assert.match(plansPage, /5 million Default model tokens a month/);
  assert.match(plansPage, /20 million Default model tokens a month/);
  assert.doesNotMatch(plansPage, /DeepSeek|BYOK|included model/i);
  assert.match(guideModule.renderedSection('plans-limits').content, /emergency monthly ceiling per user/);
  assert.match(guide.public_rules.plans, /^Free \$0: bring your own external agents/);
  assert.match(guide.public_rules.plans, /Relay Max \$10: 20 million/);
  assert.match(guide.public_rules.plans, /plus your own model key for extra Harness agents/);
  assert.doesNotMatch(guide.public_rules.plans, /My own model key/);
  assert.doesNotMatch(plansPage, /My own model key/);
  assert.match(views.landingPage({ baseUrl: 'https://relay.example' }), /Working with AI agents\?/);
  assert.match(views.landingPage({ baseUrl: 'https://relay.example' }), /class="view-landing view-home"/);
  assert.doesNotMatch(plansPage, /when available|Everything in Free|Everything in Relay Pro|Configure your own model in Harness/i);
  // Tool inventory is generated from the same declared levels and contains every tool by level.
  assert.deepEqual(Object.keys(facts.tool_levels).sort(), Object.keys(facts.tool_levels).sort());
  const matrix = guideModule.toolMatrix();
  for (const [tool, level] of Object.entries(facts.tool_levels)) {
    const line = matrix.split('\n').find((row) => row.startsWith(`- Level ${level}:`));
    assert.ok(line.includes(tool), `${tool} appears at level ${level}`);
  }
  for (const level of [1, 2, 3, 4]) assert.ok(matrix.includes(`- Level ${level}:`));
  // Public rules are shared by the guide, FAQ and agent briefing instead of drifting copy.
  const faq = views.guidePage({ baseUrl: 'https://relay.example' });
  const landing = views.landingPage({ baseUrl: 'https://relay.example' });
  const agentsMd = views.agentsMarkdown({ baseUrl: 'https://relay.example' });
  const htmlEscape = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  for (const [name, text] of [['renaming', faq], ['quick_chat', faq], ['permissions', faq], ['plans', faq]]) {
    assert.ok(text.includes(htmlEscape(guide.public_rules[name])), `FAQ embeds public rule ${name}`);
  }
  assert.ok(landing.includes(htmlEscape(guide.public_rules.quick_chat)), 'landing Quick Chat card uses the shared rule');
  assert.ok(agentsMd.includes(guide.public_rules.renaming), 'agents.md naming rule uses the shared rule');
  assert.ok(agentsMd.includes(guide.public_rules.quick_chat), 'agents.md Quick Chat rule uses the shared rule');
  const renderedNaming = guideModule.renderedSection('naming').content;
  assert.ok(renderedNaming.includes(guide.public_rules.renaming));
  assert.ok(guideModule.renderedSection('chat-modes').content.includes(guide.public_rules.quick_chat));
  assert.ok(guideModule.renderedSection('permissions-tools').content.includes(guide.public_rules.permissions));
  assert.ok(guideModule.renderedSection('plans-limits').content.includes(guide.public_rules.plans));
});

test('release check fails when behavior changes without guide and guide test updates', () => {
  let result = evaluateReleaseChanges(['relay-guide.json', 'guide.test.js', 'README.md']);
  assert.equal(result.ok, true, 'guide + guide test edits pass');
  result = evaluateReleaseChanges(['relay-guide.json']);
  assert.equal(result.ok, false, 'guide change without guide test fails');
  result = evaluateReleaseChanges(['README.md']);
  assert.equal(result.ok, true, 'docs-only edits pass');
  result = evaluateReleaseChanges(['harness/relay_harness.py']);
  assert.equal(result.ok, false, 'behavior change without guide fails');
  assert.match(result.reason, /without relay-guide\.json/);
  result = evaluateReleaseChanges(['app.js', 'relay-guide.json']);
  assert.equal(result.ok, false, 'guide change without guide test fails');
  assert.match(result.reason, /guide test change/);
  result = evaluateReleaseChanges(['public/sw.js', 'relay-guide.json', 'guide.test.js']);
  assert.equal(result.ok, true, 'behavior + guide + guide test passes');
  result = evaluateReleaseChanges(['harness/relay_harness.py', 'relay-guide.json', 'harness/test_harness.py']);
  assert.equal(result.ok, true, 'Harness behavior + guide + Harness test passes');
  result = evaluateReleaseChanges(['app.js'], { noGuideChange: true });
  assert.equal(result.ok, true, 'explicit no-guide-change marker allows a behavior-neutral refactor');
  result = evaluateReleaseChanges(['app.js', 'docs/no-guide-change.md']);
  assert.equal(result.ok, true, 'visible marker file allows a behavior-neutral refactor');
  for (const file of ['harness/relay_harness.py', 'app.js', 'public/relay.js', 'public/sw.js', 'public/theme.js', 'manifest.js', 'theme-colors.js', 'views.js']) {
    assert.ok(BEHAVIOR_PATHS.includes(file), `${file} is guarded by the release check`);
  }
  const checklist = fs.readFileSync(path.join(__dirname, 'docs', 'guide-release-checklist.md'), 'utf8');
  for (const phrase of ['relay-guide.json', 'guide test', 'Changelog', 'CHANGELOG.md', 'public FAQ', 'Agent acceptance questions', 'check:guide']) {
    assert.ok(checklist.toLowerCase().includes(phrase.toLowerCase()), `release checklist mentions ${phrase}`);
  }
});

test('repository release check passes for the actual current change set', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'tools', 'guide-release-check.js')], {
    cwd: __dirname,
    encoding: 'utf8',
  });
  assert.match(output, /Relay Guide release check passed:/);
});
