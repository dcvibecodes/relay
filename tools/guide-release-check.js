'use strict';

const BEHAVIOR_PATHS = [
  'app.js',
  'db.js',
  'store.js',
  'views.js',
  'render.js',
  'push.js',
  'harness.js',
  'attachments.js',
  'turn.js',
  'reactions.js',
  'mentions.js',
  'public/relay.js',
  'public/sw.js',
  'public/theme.js',
  'manifest.js',
  'theme-colors.js',
  'harness/relay_harness.py',
  'harness/templates/AGENTS.md',
];
const GUIDE_PATH = 'relay-guide.json';
const GUIDE_TEST_PATHS = ['guide.test.js', 'harness/test_harness.py', 'app.test.js'];

function evaluateReleaseChanges(files, options = {}) {
  const changed = Array.from(new Set(Array.from(files || []).map((file) => String(file || '').replace(/\\/g, '/').replace(/^\.\//, ''))))
    .filter(Boolean)
    .sort();
  const behaviorChanged = changed.filter((file) => BEHAVIOR_PATHS.includes(file));
  const guideChanged = changed.includes(GUIDE_PATH);
  const guideTestChanged = changed.some((file) => GUIDE_TEST_PATHS.includes(file));
  const marker = Boolean(options.noGuideChange) || changed.includes('docs/no-guide-change.md');
  if (!behaviorChanged.length) {
    if (guideChanged && !guideTestChanged) {
      return {
        ok: false,
        reason: 'relay-guide.json changed without a matching guide test change (guide.test.js, harness/test_harness.py or app.test.js)',
        behaviorChanged,
        guideChanged,
        guideTestChanged,
        marker,
      };
    }
    return { ok: true, reason: guideChanged ? 'guide and guide test changed together' : 'no behavior-sensitive files changed', behaviorChanged, guideChanged, guideTestChanged, marker };
  }
  if (marker) {
    return { ok: true, reason: 'explicit no-guide-change marker present for a behavior-neutral refactor', behaviorChanged, guideChanged, guideTestChanged, marker };
  }
  if (!guideChanged) {
    return {
      ok: false,
      reason: `behavior-sensitive files changed without relay-guide.json: ${behaviorChanged.join(', ')}`,
      behaviorChanged,
      guideChanged,
      guideTestChanged,
      marker,
    };
  }
  if (!guideTestChanged) {
    return {
      ok: false,
      reason: 'relay-guide.json changed without a matching guide test change (guide.test.js, harness/test_harness.py or app.test.js)',
      behaviorChanged,
      guideChanged,
      guideTestChanged,
      marker,
    };
  }
  return { ok: true, reason: 'guide, guide test and behavior change are present together', behaviorChanged, guideChanged, guideTestChanged, marker };
}

module.exports = { BEHAVIOR_PATHS, GUIDE_PATH, GUIDE_TEST_PATHS, evaluateReleaseChanges };

if (require.main === module) {
  const { execFileSync } = require('node:child_process');
  function git(args) {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  let files = [];
  const base = process.env.GUIDE_RELEASE_BASE || '';
  if (base) {
    files = git(['diff', '--name-only', `${base}...HEAD`]).split('\n').filter(Boolean);
  } else {
    const work = git(['status', '--porcelain']).split('\n').filter(Boolean).map((line) => line.slice(3).trim().replace(/^.* -> /, ''));
    if (work.length) files = work;
    else {
      files = git(['show', '--name-only', '--pretty=format:', 'HEAD']).split('\n').filter(Boolean);
    }
  }
  let message = '';
  try {
    message = git(['log', '-1', '--pretty=%B']);
  } catch {
    message = '';
  }
  const result = evaluateReleaseChanges(files, {
    noGuideChange: process.env.RELAY_NO_GUIDE_CHANGE === '1' || /\[no-guide-change(?::[^\]]*)?\]/i.test(message),
  });
  if (!result.ok) {
    console.error(`Relay Guide release check failed: ${result.reason}`);
    console.error('Update relay-guide.json and its tests, or use an explicit [no-guide-change: reason] marker / RELAY_NO_GUIDE_CHANGE=1 for a behavior-neutral refactor.');
    process.exit(1);
  }
  console.log(`Relay Guide release check passed: ${result.reason}`);
}
