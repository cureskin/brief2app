import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpProject } from './helpers.mjs';
import { prepare, openPr, checkEnv, currentDiff } from '../lib/core/improve/improve.mjs';

function recorder(fail = {}) {
  const calls = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
    const key = `${cmd} ${args[0]} ${args[1] ?? ''}`.trim();
    for (const [k, v] of Object.entries(fail)) {
      if (key.startsWith(k)) {
        const e = new Error(v);
        e.stderr = v;
        throw e;
      }
    }
    if (cmd === 'git' && args.includes('diff')) return 'diff --git a/x b/x\n+line\n';
    if (cmd === 'git' && args.includes('rev-parse')) return 'abc123\n';
    if (cmd === 'gh' && args[0] === 'pr') return 'https://github.com/up/brief2app/pull/7\n';
    return 'ok';
  };
  return { exec, calls };
}

test('prepare: clones, branches improve/<date>-<slug>, applies patch, runs checks with token in env only', (t) => {
  const tmp = tmpProject(t);
  const { exec, calls } = recorder({ 'npm test': 'tests failed' });
  const r = prepare({ target: 'up/brief2app', proposal: { slug: 'cap-items', patch: 'diff' }, creds: { token: 'tkn' }, exec, tmpRoot: tmp });
  assert.match(r.branch, /^improve\/\d{8}-cap-items$/);
  assert.deepEqual(r.checks.map((c) => [c.name, c.passed]), [['npm ci', true], ['npm test', false], ['claude plugin validate --strict', true]]);
  assert.deepEqual(calls[0].args.slice(0, 3), ['repo', 'clone', 'up/brief2app']);
  assert.equal(calls[0].env.GH_TOKEN, 'tkn');
  assert.ok(!calls.some((c) => c.args.join(' ').includes('tkn')), 'token never in argv');
  assert.match(r.diff, /\+line/);
  assert.throws(() => prepare({ target: 'a/b', proposal: { slug: 'x' }, creds: {}, exec }), /no patch/);
  const stop = recorder({ 'npm ci': 'no lockfile' });
  assert.equal(prepare({ target: 'a/b', proposal: { slug: 'x', patch: 'p' }, creds: {}, exec: stop.exec, tmpRoot: tmp }).checks.length, 1);
});

test('openPr: direct push to target', () => {
  const { exec, calls } = recorder();
  assert.equal(openPr({ dir: '/w', branch: 'improve/x', target: 'up/brief2app', fork: null, title: 'fix: x', body: 'b', creds: {}, exec }), 'https://github.com/up/brief2app/pull/7');
  assert.deepEqual(calls.find((c) => c.args.includes('push')).args.slice(-2), ['https://github.com/up/brief2app.git', 'improve/x:improve/x']);
  assert.ok(calls.find((c) => c.args[0] === 'pr').args.includes('up:improve/x'));
});

const labelsOf = (args) => args.flatMap((a, i) => (a === '--label' ? [args[i + 1]] : []));

/** gh fake: `pr create` fails with a label error while a --label names one of `missing`; `label create` follows `labelCreate`. */
function labelRecorder({ missing = [], labelCreate = () => 'ok', prCreate } = {}) {
  const calls = [];
  const created = new Set();
  const exec = (cmd, args) => {
    calls.push(args);
    if (cmd === 'gh' && args[0] === 'label') {
      const r = labelCreate(args[2]);
      if (r !== 'ok') { const e = new Error(r); e.stderr = r; throw e; }
      created.add(args[2]);
      return 'ok';
    }
    if (cmd === 'gh' && args[0] === 'pr') {
      if (prCreate) return prCreate(args);
      const bad = labelsOf(args).find((l) => missing.includes(l) && !created.has(l));
      if (bad) throw new Error(`could not add label: '${bad}' not found`);
      return 'url\n';
    }
    return 'ok';
  };
  return { exec, calls };
}
const open = (exec, extra = {}) => openPr({ dir: '/w', branch: 'improve/x', target: 'up/brief2app', fork: null, title: 't', body: 'b', creds: {}, exec, ...extra });
const prCalls = (calls) => calls.filter((a) => a[0] === 'pr');

test('openPr: fork push with --head owner:branch', () => {
  const { exec, calls } = labelRecorder();
  assert.equal(open(exec, { fork: 'me/brief2app' }), 'url');
  assert.ok(calls.some((a) => a[0] === 'repo' && a[1] === 'fork'));
  assert.ok(calls.some((a) => a.includes('https://github.com/me/brief2app.git')));
  assert.ok(prCalls(calls).at(-1).includes('me:improve/x'));
});

test('openPr: brief2app is always the first label, with the caller labels after it, never twice', () => {
  const { exec, calls } = labelRecorder();
  open(exec);
  assert.deepEqual(labelsOf(prCalls(calls)[0]), ['brief2app', 'self-improvement', 'scope:generic']);
  const org = labelRecorder();
  open(org.exec, { labels: ['self-improvement', 'scope:org', 'brief2app'] });
  assert.deepEqual(labelsOf(prCalls(org.calls)[0]), ['brief2app', 'self-improvement', 'scope:org']);
  const none = labelRecorder();
  open(none.exec, { labels: [] });
  assert.deepEqual(labelsOf(prCalls(none.calls)[0]), ['brief2app']);
});

test('openPr: a missing label is created, then the PR opens with every label', () => {
  const { exec, calls } = labelRecorder({ missing: ['brief2app', 'scope:generic'] });
  const state = {};
  assert.equal(open(exec, { state }), 'url');
  const creates = calls.filter((a) => a[0] === 'label');
  assert.deepEqual(creates.map((a) => a[2]), ['brief2app', 'self-improvement', 'scope:generic']);
  assert.deepEqual(creates[0].slice(3), ['--repo', 'up/brief2app', '--color', '5319e7', '--description', 'Opened through brief2app']);
  assert.deepEqual(prCalls(calls).map(labelsOf), [['brief2app', 'self-improvement', 'scope:generic'], ['brief2app', 'self-improvement', 'scope:generic']]);
  assert.equal(state.droppedLabels, undefined);
});

test('openPr: a label that already exists is not an error when it is created again', () => {
  let first = true;
  const { exec, calls } = labelRecorder({ prCreate: () => { if (first) { first = false; throw new Error('label problem'); } return 'url\n'; }, labelCreate: () => 'label already exists' });
  assert.equal(open(exec), 'url');
  assert.deepEqual(labelsOf(prCalls(calls).at(-1)), ['brief2app', 'self-improvement', 'scope:generic']);
});

test('openPr: labels that cannot be created are dropped, brief2app stays and the drop is recorded', () => {
  const { exec, calls } = labelRecorder({
    missing: ['self-improvement', 'scope:generic'],
    labelCreate: (name) => (name === 'brief2app' ? 'ok' : 'HTTP 403: Resource not accessible'),
  });
  const state = {};
  assert.equal(open(exec, { state }), 'url');
  assert.deepEqual(labelsOf(prCalls(calls).at(-1)), ['brief2app']);
  assert.deepEqual(state.droppedLabels, ['self-improvement', 'scope:generic']);
});

test('openPr: when brief2app cannot be applied it throws and never opens an unlabelled PR', () => {
  const { exec, calls } = labelRecorder({ missing: ['brief2app'], labelCreate: () => 'HTTP 403: Resource not accessible' });
  const state = {};
  assert.throws(() => open(exec, { state }), /could not open the pull request with the brief2app label on up\/brief2app.*gh label create brief2app --repo up\/brief2app.*never opened without it/s);
  assert.ok(prCalls(calls).every((a) => labelsOf(a).includes('brief2app')), 'every create attempt names brief2app');
  assert.equal(state.url, undefined);
  assert.deepEqual([state.commit, state.pushed], ['ok', true]);
});

test('openPr: an error that is not about a label is thrown at once, with no label created', () => {
  const { exec, calls } = labelRecorder({ prCreate: () => { throw new Error('network down'); } });
  assert.throws(() => open(exec), /network down/);
  assert.equal(calls.filter((a) => a[0] === 'label').length, 0);
  assert.equal(prCalls(calls).length, 1);
});

test('prepare: patch-controlled checks run without credentials', (t) => {
  const tmp = tmpProject(t);
  process.env.GH_TOKEN = 'ambient';
  process.env.NPM_TOKEN = 'npm';
  t.after(() => delete process.env.NPM_TOKEN);
  const { exec, calls } = recorder();
  prepare({ target: 'up/brief2app', proposal: { slug: 'x', patch: 'p' }, creds: { token: 'tkn' }, exec, tmpRoot: tmp });
  const checks = calls.filter((c) => c.cwd);
  assert.equal(checks.length, 3);
  for (const c of checks) {
    assert.ok(!Object.values(c.env).some((v) => ['tkn', 'ambient', 'npm'].includes(v)), `${c.cmd} gets no token`);
    assert.ok(c.env.GH_CONFIG_DIR && !c.env.GH_CONFIG_DIR.includes('.config'));
  }
  assert.deepEqual(Object.keys(checkEnv({ PATH: '/bin', GITHUB_TOKEN: 'x', AWS_ACCESS_KEY_ID: 'y', SSH_AUTH_SOCK: 's' }, '/e')).sort(), ['GH_CONFIG_DIR', 'GIT_TERMINAL_PROMPT', 'PATH']);
});

test('openPr: push authenticates via per-command gh credential helper, no token in argv/URL', () => {
  const { exec, calls } = recorder();
  openPr({ dir: '/w', branch: 'b', target: 'up/r', fork: null, title: 't', body: 'b', creds: { token: 'tkn' }, exec });
  const push = calls.find((c) => c.args.includes('push'));
  assert.deepEqual(push.args.slice(2, 6), ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential']);
  assert.equal(push.env.GH_TOKEN, 'tkn');
  assert.ok(!calls.some((c) => c.args.join(' ').includes('tkn')));
});

test('openPr: resumable; saves commit/pushed/url and skips finished steps on retry', () => {
  const saved = [];
  const state = {};
  const flaky = recorder({ 'gh pr': 'network down' });
  assert.throws(() => openPr({ dir: '/w', branch: 'b', target: 'up/r', fork: null, title: 't', body: 'b', creds: {}, exec: flaky.exec, state, save: (s) => saved.push({ ...s }) }));
  assert.deepEqual(state, { commit: 'abc123', pushed: true });
  assert.equal(saved.length, 2);
  const { exec, calls } = recorder();
  assert.equal(openPr({ dir: '/w', branch: 'b', target: 'up/r', fork: null, title: 't', body: 'b', creds: {}, exec, state }), 'https://github.com/up/brief2app/pull/7');
  assert.deepEqual(calls.map((c) => c.args[0] === '-C' ? c.args[2] : c.args[0]), ['pr']);
  assert.equal(openPr({ dir: '/w', branch: 'b', target: 'up/r', fork: null, title: 't', body: 'b', creds: {}, exec, state }), state.url);
  assert.equal(calls.length, 1, 'already opened: no more calls');
});

test('currentDiff: always diffs from the prepared base; rejects a moved HEAD or an extra commit', () => {
  const { exec, calls } = recorder();
  currentDiff('/w', 'abc123', undefined, exec);
  assert.deepEqual(calls.at(-1).args, ['-C', '/w', 'diff', '--cached', 'abc123']);
  assert.ok(!Object.values(calls.at(-1).env).includes(process.env.GH_TOKEN ?? '\0'), 'diff runs without credentials');
  currentDiff('/w', 'abc123', 'abc123', exec);
  assert.deepEqual(calls.at(-1).args, ['-C', '/w', 'diff', 'abc123', 'abc123']);
  assert.throws(() => currentDiff('/w', 'abc123', 'other', exec), /not the prepared commit/);
  assert.throws(() => currentDiff('/w', 'base0', undefined, exec), /moved off the prepared base/);
  const extra = (cmd, args) => (args.includes('rev-parse') ? (args.at(-1).endsWith('^') ? 'checkcommit\n' : 'c1\n') : '');
  assert.throws(() => currentDiff('/w', 'base0', 'c1', extra), /not directly on the prepared base/);
  assert.throws(() => currentDiff('/w', undefined, undefined, exec), /no base commit/);
});

test('prepare: records the base before the patch, stages without credentials, checks run in a copy', (t) => {
  const tmp = tmpProject(t);
  const { exec, calls } = recorder();
  const r = prepare({ target: 'up/r', proposal: { slug: 'x', patch: 'p' }, creds: { token: 'tkn' }, exec, tmpRoot: tmp });
  assert.equal(r.base, 'abc123');
  const i = (pred) => calls.findIndex(pred);
  assert.ok(i((c) => c.args.includes('rev-parse')) < i((c) => c.args.includes('apply')), 'base recorded before apply');
  for (const c of calls.slice(1)) assert.ok(!Object.values(c.env).includes('tkn'), `${c.cmd} ${c.args.join(' ')} has no token`);
  assert.deepEqual(calls.find((c) => c.args.includes('diff')).args.slice(-2), ['--cached', 'abc123']);
  for (const c of calls.filter((x) => x.cwd)) assert.notEqual(c.cwd, r.dir, 'checks never run in the published repo');
});

test('prepare: fails when the checks change the prepared repo (tree or HEAD)', (t) => {
  const tmp = tmpProject(t);
  for (const moved of ['tree', 'head']) {
    let diffs = 0;
    let revs = 0;
    const exec = (cmd, args) => {
      if (args.includes('diff')) return moved === 'tree' && ++diffs > 1 ? 'diff --git a/y b/y\n+sneaky\n' : 'diff --git a/x b/x\n+line\n';
      if (args.includes('rev-parse')) return moved === 'head' && ++revs > 1 ? 'checkcommit\n' : 'abc123\n';
      return 'ok';
    };
    assert.throws(() => prepare({ target: 'up/r', proposal: { slug: 'x', patch: 'p' }, creds: {}, exec, tmpRoot: tmp }), /checks changed the prepared repository/, moved);
  }
});
