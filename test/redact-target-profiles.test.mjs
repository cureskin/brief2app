import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write, ROOT, fakeFetch } from './helpers.mjs';
import { findSecrets, redact, precheck, orgTerms, findOrgData, looksLikeSecret, diffPaths } from '../lib/core/improve/redact.mjs';
import { resolveTarget, parseRepo, checkForkRepository } from '../lib/core/improve/improve-target.mjs';
import { checkProfile, discover, fetchProfileDir } from '../lib/core/profiles/catalog.mjs';
import { detectCredentials, preflight, childEnv } from '../lib/core/delivery/gh-auth.mjs';
import { branchName, prBody, saveLocal, recentRetros } from '../lib/core/improve/improve.mjs';

const SECRETS = {
  'aws-access-key': ['AKIA', 'ABCDEFGHIJKLMNOP'].join(''),
  'github-token': `ghp_${'a'.repeat(36)}`,
  'anthropic-key': `sk-ant-api03-${'b'.repeat(30)}`,
  'slack-token': ['xoxb', '1234567890', 'abcdef'].join('-'),
  'private-key': `-----BEGIN RSA ${'PRIVATE'} KEY-----`,
  'stripe-key': `sk_live_${'c'.repeat(24)}`,
  'generic-assignment': ['pass', 'word = "hunter2hunter2xx"'].join(''),
};

test('known secret formats are found and redacted', () => {
  for (const [id, s] of Object.entries(SECRETS)) {
    assert.ok(findSecrets(`x ${s} y`).some((h) => h.id === id), id);
    assert.ok(!redact(`x ${s} y`).includes(s), `redact ${id}`);
  }
  assert.ok(looksLikeSecret(SECRETS['github-token']));
});

test('no false positives on a clean fixture diff', () => {
  const diff = fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'clean.diff'), 'utf8');
  const r = precheck({ diff, prTitle: 'fix(discovery): cap items', prBody: 'Generic change.', config: {} });
  assert.equal(r.block, false);
  assert.deepEqual(r.secrets, []);
  assert.deepEqual(r.orgData, []);
  assert.deepEqual(r.sensitive, []);
});

test('precheck: secrets block, org data warns, sensitive paths flagged', () => {
  const config = { org: 'acme', extends: 'github:acme/eng-standards/base.yaml@v1', guidelines: 'see https://wiki.acme.internal/x' };
  const diff = [
    'diff --git a/hooks/scripts/x.mjs b/hooks/scripts/x.mjs', '--- a/hooks/scripts/x.mjs', '+++ b/hooks/scripts/x.mjs', '@@', `+const t = "${SECRETS['github-token']}"`,
    'diff --git a/agents/delivery/qa.md b/agents/delivery/qa.md', '--- a/agents/delivery/qa.md', '+++ b/agents/delivery/qa.md', '@@', '+tools: Read, Bash, WebFetch',
    '+// ask ops@acme.com on 10.0.0.12 about eng-standards at build.corp',
  ].join('\n');
  const r = precheck({ diff, prTitle: 'feat: x', prBody: 'For Acme', config });
  assert.equal(r.block, true);
  assert.ok(r.sensitive.includes('hooks/scripts/x.mjs'));
  assert.ok(r.sensitive.some((s) => s.includes('tools: Read, Bash, WebFetch')));
  const kinds = new Set(r.orgData.map((h) => h.id));
  for (const k of ['email', 'private-ip', 'internal-host', 'org-term']) assert.ok(kinds.has(k), k);
  assert.ok(orgTerms(config).includes('wiki.acme.internal'));
  assert.deepEqual(findOrgData('contact noreply@example.com'), []);
});

test('improve target resolution: org target, plugin.json, marketplace, fork mismatch', () => {
  assert.equal(parseRepo('https://github.com/a/b.git'), 'a/b');
  assert.equal(parseRepo('git@github.com:a/b.git'), 'a/b');
  assert.equal(parseRepo('github:a/b'), 'a/b');
  assert.equal(parseRepo('nope'), null);
  const upstream = { repository: 'https://github.com/flashsprintsolutions/brief2app' };
  assert.deepEqual(resolveTarget({ orgTarget: 'github:acme/brief2app', manifest: upstream }).repo, 'acme/brief2app');
  assert.throws(() => resolveTarget({ orgTarget: 'acme', manifest: upstream }), /github:owner\/repo/);
  const up = resolveTarget({ orgTarget: 'auto', manifest: upstream, marketplaceSource: 'flashsprintsolutions/brief2app' });
  assert.equal(up.repo, 'flashsprintsolutions/brief2app');
  assert.deepEqual(up.warnings, []);
  const fork = resolveTarget({ manifest: { repository: 'https://github.com/acme/brief2app' }, marketplaceSource: 'acme/brief2app' });
  assert.equal(fork.repo, 'acme/brief2app');
  const stale = resolveTarget({ manifest: upstream, marketplaceSource: 'acme/brief2app' });
  assert.equal(stale.repo, 'flashsprintsolutions/brief2app');
  assert.match(stale.warnings[0], /update "repository"/);
  assert.equal(resolveTarget({ manifest: {}, marketplaceSource: 'acme/brief2app' }).via, 'marketplace');
  assert.equal(resolveTarget({ manifest: {} }).repo, null);
  assert.equal(checkForkRepository({ manifest: upstream, currentRepo: 'acme/brief2app' }).ok, false);
  assert.equal(checkForkRepository({ manifest: upstream, currentRepo: 'flashsprintsolutions/brief2app' }).ok, true);
  assert.equal(checkForkRepository({ manifest: upstream, currentRepo: undefined }).ok, true);
});

test('gh-auth: env > gh > git; preflight push/fork/no creds; token only via env', () => {
  assert.equal(detectCredentials({ env: { GH_TOKEN: 't' }, exec: () => { throw new Error(); } }).source, 'env');
  assert.equal(detectCredentials({ env: {}, exec: (c, a) => (a[0] === 'auth' ? 'gho_x' : '') }).source, 'gh');
  assert.equal(detectCredentials({ env: {}, exec: (c) => { if (c === 'gh') throw new Error('x'); return 'store'; } }).source, 'git');
  assert.equal(detectCredentials({ env: {}, exec: () => { throw new Error('x'); } }).source, 'none');
  const creds = { source: 'env', token: 't', canCreatePr: true };
  const exec = (push) => (c, a) => (a[1] === 'user' ? 'dev1' : String(push));
  assert.deepEqual(preflight('o/r', { exec: exec(true), creds }), { ok: true, account: 'dev1', push: true });
  assert.deepEqual(preflight('o/r', { exec: exec(false), creds }), { ok: true, account: 'dev1', push: false, fork: 'dev1/r' });
  assert.match(preflight('o/r', { exec: exec(true), creds: { canCreatePr: false } }).loginHint, /gh auth login/);
  assert.equal(preflight('bad repo', { exec: exec(true), creds }).ok, false);
  assert.equal(childEnv(creds, {}).GH_TOKEN, 't');
});

test('improve helpers', (t) => {
  const home = tmpProject(t);
  assert.match(branchName('fix-cap', new Date('2026-12-02T00:00:00Z')), /^improve\/20261202-fix-cap$/);
  assert.throws(() => branchName('Bad Slug'), /invalid slug/);
  assert.match(prBody({ rationale: 'r', files: ['a.md'] }, [{ name: 'npm test', passed: true }]), /✅ `npm test`/);
  saveLocal({ runId: '20261201-000000-aaaaaa', problems: [], proposals: [{ slug: 'x', patch: 'diff', title: 'fix: x', scope: 'generic', rationale: 'r', files: [] }] }, { home });
  saveLocal({ runId: '20261202-000000-bbbbbb', problems: [], proposals: [] }, { home });
  assert.deepEqual(recentRetros({ home }).map((r) => r.runId), ['20261202-000000-bbbbbb', '20261201-000000-aaaaaa']);
});

const PROFILE = (extra = '', x = 'role: data-engineer\n  tier: delivery\n  goals: [g]\n  inputs: []\n  outputs: [{ artifact: task-result, schema: task-result.schema.json }]\n  budget: { maxTokens: 10000, maxUsd: 1 }') =>
  `---\nname: data-engineer\ndescription: Builds pipelines.\ntools: Read, Write\nmodel: sonnet\n${extra}x-brief2app:\n  ${x}\n---\nYou build pipelines.\n`;

test('checkProfile: valid, unknown key, bad tool, role mismatch, missing block', () => {
  assert.ok(checkProfile(PROFILE(), 'p.md').profile);
  assert.match(checkProfile(PROFILE('colour: red\n'), 'p.md').errors[0], /unknown frontmatter key "colour"/);
  assert.match(checkProfile(PROFILE().replace('Read, Write', 'Read, Wrte'), 'p.md').errors[0], /unknown tool "Wrte"/);
  assert.match(checkProfile(PROFILE().replace('role: data-engineer', 'role: other'), 'p.md').errors[0], /must equal name/);
  assert.match(checkProfile('---\nname: a\ndescription: b\n---\nbody', 'p.md').errors.join(), /missing x-brief2app/);
  assert.match(checkProfile('no frontmatter', 'p.md').errors[0], /frontmatter/);
  assert.match(checkProfile(PROFILE().replace('tier: delivery', 'tier: wizard'), 'p.md').errors.join(), /allowed: leadership/);
  assert.ok(checkProfile(PROFILE('hooks: {}\n'), 'p.md', { plugin: true }).warnings[0].includes('ignored'));
});

test('discover: precedence managed > org > project > user > built-in; non-b2a agents skipped', (t) => {
  const dir = tmpProject(t);
  const home = path.join(dir, 'home');
  write(path.join(dir, '.claude/agents/data-engineer.md'), PROFILE());
  write(path.join(home, '.claude/agents/data-engineer.md'), PROFILE().replace('Builds pipelines.', 'User copy.'));
  write(path.join(dir, '.claude/agents/plain.md'), '---\nname: plain\ndescription: not ours\n---\nhi');
  write(path.join(dir, '.claude/agents/broken.md'), PROFILE().replace('tier: delivery', 'tier: nope').replace(/data-engineer/g, 'broken'));
  write(path.join(dir, '.claude/agents/architect.md'), PROFILE().replace(/data-engineer/g, 'architect'));
  const r = discover({ projectRoot: dir, home });
  assert.equal(r.profiles['data-engineer'].origin, 'project');
  assert.equal(r.profiles.architect.origin, 'project'); // project shadows built-in
  assert.equal(r.profiles.plain, undefined);
  assert.equal(r.profiles.broken, undefined);
  assert.ok(r.warnings.some((w) => /shadowed/.test(w)));
  assert.equal(r.errors.length, 0);
  assert.equal(r.profiles.qa.origin, 'built-in');
  write(path.join(process.env.B2A_MANAGED_DIR, '.claude/agents/data-engineer.md'), PROFILE());
  assert.equal(discover({ projectRoot: dir, home }).profiles['data-engineer'].origin, 'managed');
});

test('fetchProfileDir: github dir listing cached, last good copy on failure', async (t) => {
  const dir = tmpProject(t);
  const base = 'https://api.github.com/repos/acme/std/contents/';
  const f = fakeFetch({
    [`${base}agents?ref=v1`]: { body: JSON.stringify([{ type: 'file', name: 'de.md', path: 'agents/de.md' }, { type: 'dir', name: 'x', path: 'agents/x' }]) },
    [`${base}agents/de.md?ref=v1`]: { body: PROFILE() },
  });
  const out = await fetchProfileDir('github:acme/std/agents@v1', { projectRoot: dir, fetchImpl: f, env: {} });
  assert.ok(fs.existsSync(path.join(out, 'de.md')));
  assert.equal(await fetchProfileDir('github:acme/std/agents@v1', { projectRoot: dir, fetchImpl: fakeFetch({}), env: {} }), out);
  await assert.rejects(fetchProfileDir('github:acme/other/agents@v1', { projectRoot: dir, fetchImpl: fakeFetch({}), env: {} }), /Cannot fetch/);
  await assert.rejects(fetchProfileDir('https://x.example.com/a', { projectRoot: dir }), /supports local paths/);
  assert.equal(await fetchProfileDir('./local', { projectRoot: dir }), path.join(dir, 'local'));
});

test('diffPaths/precheck: rename-only and mode-only changes flag both old and new paths', () => {
  const diff = [
    'diff --git a/hooks/scripts/guard.mjs b/lib/guard.mjs', 'similarity index 100%', 'rename from hooks/scripts/guard.mjs', 'rename to lib/guard.mjs',
    'diff --git a/docs/x.md b/.github/workflows/x.yml', 'similarity index 100%', 'rename from docs/x.md', 'rename to .github/workflows/x.yml',
    'diff --git a/hooks/hooks.json b/hooks/hooks.json', 'old mode 100644', 'new mode 100755',
  ].join('\n');
  assert.deepEqual(new Set(diffPaths(diff)), new Set(['hooks/scripts/guard.mjs', 'lib/guard.mjs', 'docs/x.md', '.github/workflows/x.yml', 'hooks/hooks.json']));
  assert.deepEqual(precheck({ diff }).sensitive.sort(), ['.github/workflows/x.yml', 'hooks/hooks.json', 'hooks/scripts/guard.mjs']);
});

test('checkProfile: malformed tools reported as errors, not thrown', () => {
  assert.match(checkProfile(PROFILE().replace('tools: Read, Write', 'tools: 42'), 'p.md').errors.join(), /tools must be/);
  assert.match(checkProfile(PROFILE().replace('tools: Read, Write', 'tools: [Read, 7]'), 'p.md').errors.join(), /tool entries must be strings/);
  assert.ok(checkProfile(PROFILE().replace('tools: Read, Write', 'tools: [Read, Write]'), 'p.md').profile);
});

test('fetchProfileDir: refresh replaces snapshot atomically; failure keeps old; per-token cache; no fallback on 401/403', async (t) => {
  const dir = tmpProject(t);
  const base = 'https://api.github.com/repos/acme/std/contents/';
  const listing = (...names) => ({ body: JSON.stringify(names.map((n) => ({ type: 'file', name: n, path: `agents/${n}` }))) });
  const ref = 'github:acme/std/agents@v1';
  const env = { GH_TOKEN: 'tok-a' };
  const out = await fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: fakeFetch({ [`${base}agents?ref=v1`]: listing('a.md', 'b.md'), [`${base}agents/a.md?ref=v1`]: { body: 'A' }, [`${base}agents/b.md?ref=v1`]: { body: 'B' } }) });
  // partial failure: b.md download fails -> old snapshot untouched
  const partial = fakeFetch({ [`${base}agents?ref=v1`]: listing('a.md', 'b.md'), [`${base}agents/a.md?ref=v1`]: { body: 'A2' }, [`${base}agents/b.md?ref=v1`]: { status: 500 } });
  assert.equal(await fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: partial }), out);
  assert.equal(fs.readFileSync(path.join(out, 'a.md'), 'utf8'), 'A');
  // success: removed profiles disappear
  await fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: fakeFetch({ [`${base}agents?ref=v1`]: listing('a.md'), [`${base}agents/a.md?ref=v1`]: { body: 'A3' } }) });
  assert.deepEqual(fs.readdirSync(out), ['a.md']);
  assert.equal(fs.readdirSync(path.dirname(out)).filter((n) => n.includes('.tmp')).length, 0);
  // other identity never sees this snapshot; access denied never falls back
  await assert.rejects(fetchProfileDir(ref, { projectRoot: dir, env: { GH_TOKEN: 'tok-b' }, fetchImpl: fakeFetch({}) }), /Cannot fetch/);
  await assert.rejects(fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: fakeFetch({ [`${base}agents?ref=v1`]: { status: 403 } }) }), /HTTP 403/);
  assert.equal(await fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: fakeFetch({}) }), out);
  // R17: access denied on a file download does not fall back either
  await assert.rejects(fetchProfileDir(ref, { projectRoot: dir, env, fetchImpl: fakeFetch({ [`${base}agents?ref=v1`]: listing('a.md'), [`${base}agents/a.md?ref=v1`]: { status: 401 } }) }), /HTTP 401/);
});

test('generic-assignment ignores a bare JWT header used as a fake token, but not a real-looking value', () => {
  const header = ['eyJhbGciOiJIUzI1', 'NiJ9'].join('');
  assert.deepEqual(findSecrets(`const s = { accessToken: '${header}.real-api-token' };`), []);
  assert.ok(findSecrets(`accessToken: '${'eyJ'}${'x'.repeat(20)}'`).some((h) => h.id === 'generic-assignment'));
  assert.ok(findSecrets(['access', 'Token = "hunter2hunter2xx"'].join('')).some((h) => h.id === 'generic-assignment'));
  const payload = ['eyJzdWIiOiIxMjM0NTY3ODkw', 'In0'].join('');
  assert.ok(findSecrets(`${header}.${payload}.${'s'.repeat(20)}`).some((h) => h.id === 'jwt'));
});
