import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, write, fakeFetch } from './helpers.mjs';
import {
  resolveConfig, parseRef, findOrgSource, mergeLayers, migrate, ConfigError, loadRefText, MAX_BYTES, managedDir, relativeToRemote,
} from '../lib/resolve-config.mjs';
import { sha256, atomicWrite, appendJsonl, isInside } from '../lib/fsutil.mjs';
import { validate } from '../lib/validate.mjs';

const ORG = 'schemaVersion: 1\norg: acme\nlocked: [auth.provider]\nauth: { provider: auth0 }\nbudgets: { perRunUsdMax: 99 }\n';
const noCreds = () => ({ source: 'none', canCreatePr: false });

test('no config anywhere: defaults with provenance', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.equal(eff.sources.length, 1);
  assert.equal(eff.sources[0].layer, 'defaults');
  assert.equal(eff.config.budgets.perRunUsdMax, undefined);
  assert.equal(eff.config.budgets.perPhaseUsdMax, undefined);
  assert.equal(eff.provenance['budgets.maxParallelDevelopers'], 'defaults');
  assert.deepEqual(eff.conflicts, []);
});

test('source resolution order: flag > env > userConfig > project file > managed > defaults', async (t) => {
  const dir = tmpProject(t);
  const mk = (name) => write(path.join(dir, `${name}.yaml`), `schemaVersion: 1\norg: ${name}\n`);
  write(path.join(dir, '.brief2app', 'org-config.yaml'), 'schemaVersion: 1\norg: projectfile\n');
  write(path.join(managedDir(), 'brief2app', 'org-config.yaml'), 'schemaVersion: 1\norg: managed\n');
  const env = { BRIEF2APP_ORG_CONFIG: mk('env') };
  assert.equal(findOrgSource({ flag: mk('flag'), env, userConfigPath: mk('uc'), projectRoot: dir }).layer, 'flag');
  assert.equal(findOrgSource({ env, userConfigPath: mk('uc'), projectRoot: dir }).layer, 'env');
  assert.equal(findOrgSource({ env: {}, userConfigPath: mk('uc'), projectRoot: dir }).layer, 'userConfig');
  assert.equal(findOrgSource({ env: {}, userConfigPath: '', projectRoot: dir }).layer, 'project-file');
  fs.rmSync(path.join(dir, '.brief2app', 'org-config.yaml'));
  assert.equal(findOrgSource({ env: {}, projectRoot: dir }).layer, 'managed');
  fs.rmSync(path.join(managedDir(), 'brief2app', 'org-config.yaml'));
  assert.equal(findOrgSource({ env: {}, projectRoot: dir }), null);
  const eff = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'flag.yaml') });
  assert.equal(eff.config.org, 'flag');
  assert.equal(eff.provenance.org, 'org:flag');
});

test('blank or unsubstituted userConfig orgConfigPath falls back without error', async (t) => {
  const dir = tmpProject(t);
  for (const v of ['', '   ', '${user_config.orgConfigPath}']) {
    assert.equal(findOrgSource({ env: {}, userConfigPath: v, projectRoot: dir }), null);
    const eff = await resolveConfig({ projectRoot: dir, userConfigPath: v });
    assert.equal(eff.sources.length, 1);
  }
});

test('parseRef: local, ~, https, github, pin, rejects http and bad pins', (t) => {
  const dir = tmpProject(t);
  assert.equal(parseRef('./a.yaml', dir).path, path.join(dir, 'a.yaml'));
  assert.equal(parseRef('~/x.yaml', dir).kind, 'local');
  assert.deepEqual(
    (({ kind, owner, repo, path: p, ref }) => ({ kind, owner, repo, p, ref }))(parseRef('github:acme/eng/brief2app/org.yaml@v3', dir)),
    { kind: 'github', owner: 'acme', repo: 'eng', p: 'brief2app/org.yaml', ref: 'v3' },
  );
  const pinned = parseRef(`https://c.example.com/o.yaml#sha256=${'a'.repeat(64)}`, dir);
  assert.equal(pinned.pin, 'a'.repeat(64));
  assert.equal(pinned.url, 'https://c.example.com/o.yaml');
  assert.throws(() => parseRef('http://x.example.com/o.yaml', dir), /Only https/);
  assert.throws(() => parseRef('x.yaml#sha256=abc', dir), /Invalid sha256 pin/);
  assert.throws(() => parseRef('github:acme/eng/../../etc@v1', dir), /Invalid github ref/);
  assert.throws(() => parseRef('', dir), /Empty/);
});

test('https ref: fetched, cached, served from cache within TTL', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const f = fakeFetch({ [url]: { body: ORG, headers: { etag: '"v1"' } } });
  const a = await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, creds: noCreds });
  assert.equal(a.config.org, 'acme');
  assert.equal(a.sources[1].fromCache, false);
  const b = await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, creds: noCreds });
  assert.equal(b.sources[1].fromCache, true);
  assert.equal(f.calls.length, 1);
});

test('https ref: sends auth header from env; revalidates with ETag after TTL (304)', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const f = fakeFetch((u, init, n) => (n === 1 ? { body: ORG, headers: { etag: '"v1"' } } : { status: 304 }));
  const env = { ...process.env, BRIEF2APP_ORG_CONFIG_AUTH: 'Bearer abc' };
  await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, env, creds: noCreds });
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer abc');
  const later = Date.now() + 2 * 60 * 60 * 1000;
  const eff = await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, env, now: later, creds: noCreds });
  assert.equal(f.calls[1].init.headers['If-None-Match'], '"v1"');
  assert.equal(eff.config.org, 'acme');
});

test('R18 cache is partitioned by auth identity (https header and github token)', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const f = fakeFetch(() => ({ body: ORG }));
  for (const auth of ['Bearer a', 'Bearer b', undefined, 'Bearer a']) {
    await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, env: { ...process.env, BRIEF2APP_ORG_CONFIG_AUTH: auth }, creds: noCreds });
  }
  assert.equal(f.calls.length, 3, 'a, b and anonymous each fetch once; a again is a cache hit');
  const g = fakeFetch(() => ({ body: ORG }));
  for (const token of ['t1', 't2', 't1']) await resolveConfig({ projectRoot: dir, flag: 'github:acme/cfg/org.yaml@v1', fetchImpl: g, creds: () => ({ token }) });
  assert.equal(g.calls.length, 2);
});

test('fetch failure uses last good cached copy with a warning', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({ [url]: { body: ORG } }), creds: noCreds });
  const eff = await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({}), now: Date.now() + 1e9, creds: noCreds });
  assert.equal(eff.config.org, 'acme');
  assert.match(eff.warnings[0], /Using cached copy/);
});

test('fetch failure without cache: defaults + warning, or fail closed when required', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const eff = await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({}), creds: noCreds });
  assert.match(eff.warnings[0], /unavailable/);
  await assert.rejects(
    resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({}), env: { BRIEF2APP_REQUIRE_ORG_CONFIG: '1' }, creds: noCreds }),
    /requireOrgConfig/,
  );
});

test('requireOrgConfig from a previously cached config fails closed later', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({ [url]: { body: `${ORG}requireOrgConfig: true\n` } }), creds: noCreds });
  const base = path.join(process.env.B2A_CACHE_DIR, sha256(url));
  assert.ok(fs.existsSync(`${base}.require`), 'resolver writes the marker');
  fs.rmSync(`${base}.body`);
  fs.rmSync(`${base}.json`);
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({}), creds: noCreds }), /requireOrgConfig/);
  assert.ok(fs.existsSync(`${base}.require`));
});

test('requireOrgConfig in managed config with no source fails closed', async (t) => {
  const dir = tmpProject(t);
  write(path.join(managedDir(), 'brief2app', 'org-config.yaml'), 'schemaVersion: 1\nrequireOrgConfig: true\n');
  const eff = await resolveConfig({ projectRoot: dir }); // managed config itself is the source
  assert.equal(eff.config.requireOrgConfig, true);
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: 'https://cfg.example.com/x.yaml', fetchImpl: fakeFetch({}), creds: noCreds }), /requireOrgConfig/);
});

test('github ref: contents API with raw accept, ref and token', async (t) => {
  const dir = tmpProject(t);
  const api = 'https://api.github.com/repos/acme/eng/contents/brief2app/org.yaml?ref=v3';
  const f = fakeFetch({ [api]: { body: ORG } });
  const eff = await resolveConfig({ projectRoot: dir, flag: 'github:acme/eng/brief2app/org.yaml@v3', fetchImpl: f, creds: () => ({ token: 'tkn' }) });
  assert.equal(eff.config.org, 'acme');
  assert.equal(f.calls[0].init.headers.Accept, 'application/vnd.github.raw');
  assert.equal(f.calls[0].init.headers.Authorization, 'Bearer tkn');
});

test('hash pin mismatch is an error; match passes', async (t) => {
  const dir = tmpProject(t);
  const file = write(path.join(dir, 'org.yaml'), ORG);
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: `${file}#sha256=${'0'.repeat(64)}` }), /pin mismatch/);
  const eff = await resolveConfig({ projectRoot: dir, flag: `${file}#sha256=${sha256(ORG)}` });
  assert.equal(eff.config.org, 'acme');
});

test('redirect to another host is rejected; same-host redirect followed', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const evil = fakeFetch({ [url]: { status: 302, headers: { location: 'https://evil.example.net/x' } } });
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: url, fetchImpl: evil, creds: noCreds }), /Refusing redirect/);
  const ok = fakeFetch({ [url]: { status: 301, headers: { location: '/v2/org.yaml' } }, 'https://cfg.example.com/v2/org.yaml': { body: ORG } });
  assert.equal((await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: ok, creds: noCreds })).config.org, 'acme');
});

test('retries 5xx then succeeds', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const f = fakeFetch((u, i, n) => (n < 3 ? { status: 503 } : { body: ORG }));
  assert.equal((await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: f, creds: noCreds })).config.org, 'acme');
  assert.equal(f.calls.length, 3);
});

test('size limit enforced', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/big.yaml';
  const f = fakeFetch({ [url]: { body: `schemaVersion: 1\nguidelines: "${'x'.repeat(MAX_BYTES)}"\n` } });
  await assert.rejects(loadRefText(parseRef(url, dir), { fetchImpl: f }), /exceeds/);
});

test('extends chain merges base first; cycle and depth errors', async (t) => {
  const dir = tmpProject(t);
  write(path.join(dir, 'base.yaml'), 'schemaVersion: 1\norg: base\nlocked: [cloud.target]\ncloud: { target: gcp }\nquality: { coverageMin: 70 }\n');
  write(path.join(dir, 'team.yaml'), 'schemaVersion: 1\nextends: ./base.yaml\norg: team\ncloud: { target: aws }\nquality: { coverageMin: 90 }\n');
  const eff = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'team.yaml') });
  assert.equal(eff.config.org, 'team');
  assert.equal(eff.config.cloud.target, 'gcp');
  assert.equal(eff.config.quality.coverageMin, 90);
  assert.deepEqual(eff.conflicts.map((c) => c.key), ['cloud.target']);
  assert.match(eff.provenance['cloud.target'], /^extends:/);

  write(path.join(dir, 'a.yaml'), 'schemaVersion: 1\nextends: ./b.yaml\n');
  write(path.join(dir, 'b.yaml'), 'schemaVersion: 1\nextends: ./a.yaml\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'a.yaml') }), /cycle/);

  for (const [n, next] of [['l0', 'l1'], ['l1', 'l2'], ['l2', 'l3'], ['l3', 'l4']]) write(path.join(dir, `${n}.yaml`), `schemaVersion: 1\nextends: ./${next}.yaml\n`);
  write(path.join(dir, 'l4.yaml'), 'schemaVersion: 1\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'l0.yaml') }), /deeper than 3/);
});

test('extends list merges each base in order; relative refs resolve against a remote parent', async (t) => {
  const dir = tmpProject(t);
  write(path.join(dir, 'stacks', 'node.yaml'), 'schemaVersion: 1\nx-stacks: { node: { runtime: node@26 } }\nquality: { coverageMin: 80 }\n');
  write(path.join(dir, 'stacks', 'react.yaml'), 'schemaVersion: 1\nx-stacks: { react: { build: vite } }\nquality: { coverageMin: 85 }\n');
  write(path.join(dir, 'org.yaml'), 'schemaVersion: 1\nextends: [./stacks/node.yaml, ./stacks/react.yaml]\norg: acme\n');
  const eff = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'org.yaml') });
  assert.deepEqual(eff.config['x-stacks'], { node: { runtime: 'node@26' }, react: { build: 'vite' } });
  assert.equal(eff.config.quality.coverageMin, 85);
  assert.equal(eff.sources.filter((s) => s.layer.startsWith('extends')).length, 2);

  const gh = parseRef('github:acme/std/brief2app/org.yaml@v2', dir);
  assert.equal(relativeToRemote(gh, 'stacks/node.yaml'), 'github:acme/std/brief2app/stacks/node.yaml@v2');
  assert.equal(relativeToRemote(gh, './stacks/node.yaml#sha256=' + 'a'.repeat(64)), `github:acme/std/brief2app/stacks/node.yaml@v2#sha256=${'a'.repeat(64)}`);
  assert.equal(relativeToRemote(gh, 'github:other/x/y.yaml'), 'github:other/x/y.yaml');
  assert.equal(relativeToRemote(gh, 'C:/policies/base.yaml'), 'C:/policies/base.yaml');
  assert.throws(() => relativeToRemote(gh, '../../../etc.yaml'), /escapes/);
  const url = parseRef('https://cfg.example.com/a/org.yaml', dir);
  assert.equal(relativeToRemote(url, 'stacks/node.yaml'), 'https://cfg.example.com/a/stacks/node.yaml');
  assert.equal(relativeToRemote(parseRef(path.join(dir, 'org.yaml'), dir), './x.yaml'), './x.yaml');

  const top = 'https://cfg.example.com/a/org.yaml';
  const f = fakeFetch({ [top]: { body: 'schemaVersion: 1\nextends: [stacks/node.yaml]\n' }, 'https://cfg.example.com/a/stacks/node.yaml': { body: 'schemaVersion: 1\nx-stacks: { node: { runtime: node@26 } }\n' } });
  const remote = await resolveConfig({ projectRoot: dir, flag: top, fetchImpl: f, env: {}, creds: noCreds });
  assert.equal(remote.config['x-stacks'].node.runtime, 'node@26');
});

test('a chain that fails part way is not applied at all: sources hold only the layers in effect, and the failure is a warning', async (t) => {
  const dir = tmpProject(t);
  const top = 'https://cfg.example.com/a/org.yaml';
  const f = fakeFetch({ [top]: { body: 'schemaVersion: 1\nextends: [stacks/node.yaml]\norg: acme\n' } });
  const eff = await resolveConfig({ projectRoot: dir, flag: top, fetchImpl: f, env: {}, creds: noCreds });
  assert.deepEqual(eff.sources.map((s) => s.layer), ['defaults']);
  assert.notEqual(eff.config.org, 'acme');
  assert.ok(eff.warnings.some((w) => w.includes('continuing with built-in defaults')));
  const cached = await resolveConfig({ projectRoot: dir, flag: top, fetchImpl: f, env: {}, creds: noCreds });
  assert.deepEqual(cached.sources.map((s) => s.layer), ['defaults'], 'the top level is cached now, its base still is not');
});

test('locked keys: project config and brief cannot override; conflicts listed; deep-merge objects, arrays replace', async (t) => {
  const dir = tmpProject(t);
  write(path.join(dir, 'org.yaml'), 'schemaVersion: 1\nlocked: [auth.provider, security]\nauth: { provider: auth0, mfa: optional }\nsecurity: { sast: [semgrep] }\nlicensing: { denylist: [AGPL-3.0, SSPL-1.0] }\n');
  write(path.join(dir, '.brief2app', 'project-config.yaml'), 'auth: { mfa: required }\nlicensing: { denylist: [GPL-3.0] }\nsecurity: { sast: [codeql] }\n');
  const eff = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'org.yaml'), briefPreferences: { auth: { provider: 'cognito' } } });
  assert.equal(eff.config.auth.provider, 'auth0');
  assert.equal(eff.config.auth.mfa, 'required');
  assert.deepEqual(eff.config.licensing.denylist, ['GPL-3.0']);
  assert.deepEqual(eff.config.security.sast, ['semgrep']);
  assert.deepEqual(eff.conflicts.map((c) => `${c.key}<-${c.attemptedBy}`).sort(), ['auth.provider<-brief', 'security.sast<-project']);
  assert.equal(eff.provenance['auth.mfa'], 'project');
  assert.equal(eff.provenance['auth.provider'], 'org:flag');
});


test('validation: unknown top-level key errors, x- keys allowed, secrets rejected, schemaVersion checked', async (t) => {
  const dir = tmpProject(t);
  write(path.join(dir, 'bad.yaml'), 'schemaVersion: 1\nfoo: 1\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'bad.yaml') }), /must NOT have additional properties "foo"/);
  write(path.join(dir, 'x.yaml'), 'schemaVersion: 1\nx-team: { slack: "#eng" }\n');
  assert.ok(await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'x.yaml') }));
  write(path.join(dir, 's.yaml'), `schemaVersion: 1\nguidelines: "token ${'ghp'}_abcdefghijklmnopqrstuvwxyz0123456789AB"\n`);
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 's.yaml') }), /look like secrets at: guidelines/);
  write(path.join(dir, 'v.yaml'), 'schemaVersion: 2\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'v.yaml') }), /not supported/);
  write(path.join(dir, 'y.yaml'), 'schemaVersion: 1\nauth: !!js/function "x"\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'y.yaml') }), ConfigError);
  write(path.join(dir, 'g.yaml'), `schemaVersion: 1\nguidelines: "${'a'.repeat(4001)}"\n`);
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'g.yaml') }), /guidelines/);
});

test('selfImprove plugin option applies only when no config layer set it', async (t) => {
  const dir = tmpProject(t);
  const a = await resolveConfig({ projectRoot: dir, userSelfImprove: 'local' });
  assert.equal(a.config.selfImprove.mode, 'local');
  assert.equal(a.provenance['selfImprove.mode'], 'userConfig');
  write(path.join(dir, 'o.yaml'), 'schemaVersion: 1\nselfImprove: { mode: off }\n');
  const b = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'o.yaml'), userSelfImprove: 'on' });
  assert.equal(b.config.selfImprove.mode, 'off');
  await assert.rejects(resolveConfig({ projectRoot: dir, userSelfImprove: 'yes' }), /off\|local\|on/);
  assert.equal((await resolveConfig({ projectRoot: dir, userSelfImprove: '${user_config.selfImprove}' })).config.selfImprove.mode, 'on');
});

test('mergeLayers: later layer replaces subtree provenance', () => {
  const r = mergeLayers([{ name: 'a', data: { x: { y: 1, z: 2 } } }, { name: 'b', data: { x: { y: 3 } } }]);
  assert.deepEqual(r.config.x, { y: 3, z: 2 });
  assert.equal(r.provenance['x.y'], 'b');
  assert.equal(r.provenance['x.z'], 'a');
});

test('migrate', () => {
  assert.equal(migrate({ schemaVersion: 1 }).changed, false);
  assert.equal(migrate({ org: 'x' }).config.schemaVersion, 1);
  assert.throws(() => migrate({ schemaVersion: 9 }), /newer/);
});

test('atomicWrite/appendJsonl write the full payload despite short writes', (t) => {
  const dir = tmpProject(t);
  const orig = fs.writeSync;
  fs.writeSync = (fd, buf, off = 0, len = buf.length - off, ...rest) => orig(fd, buf, off, Math.min(len, 3), ...rest);
  t.after(() => { fs.writeSync = orig; });
  const big = 'x'.repeat(100);
  atomicWrite(path.join(dir, 'a.txt'), big);
  appendJsonl(path.join(dir, 'b.jsonl'), { big });
  fs.writeSync = orig;
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), big);
  assert.equal(fs.readFileSync(path.join(dir, 'b.jsonl'), 'utf8'), `${JSON.stringify({ big })}\n`);
});

test('isInside: lexical and symlink escapes rejected, normal and missing paths allowed', (t) => {
  const dir = tmpProject(t);
  const inner = path.join(dir, '.brief2app');
  const outside = path.join(dir, 'outside');
  fs.mkdirSync(inner);
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(inner, 'link'));
  fs.symlinkSync(path.join(outside, 'gone'), path.join(inner, 'dangling'));
  assert.ok(isInside(inner, path.join(inner, 'runs', 'new', 'x.json')));
  assert.ok(isInside(inner, inner));
  assert.equal(isInside(inner, path.join(inner, '..', 'x')), false);
  assert.equal(isInside(inner, path.join(inner, 'link', 'x.json')), false);
  assert.equal(isInside(inner, path.join(inner, 'dangling')), false);
});

test('BRIEF2APP_ORG_CONFIG_AUTH is sent only to the top-level org-config host', async (t) => {
  const dir = tmpProject(t);
  const top = 'https://cfg.example.com/org.yaml';
  const same = 'https://cfg.example.com/base.yaml';
  const other = 'https://other.example.net/base.yaml';
  const env = { BRIEF2APP_ORG_CONFIG_AUTH: 'Bearer abc' };
  const f = fakeFetch({ [top]: { body: `schemaVersion: 1\nextends: ${same}\n` }, [same]: { body: `schemaVersion: 1\nextends: ${other}\n` }, [other]: { body: 'schemaVersion: 1\n' } });
  await resolveConfig({ projectRoot: dir, flag: top, fetchImpl: f, env, creds: noCreds });
  assert.deepEqual(f.calls.map((c) => [c.url, c.init.headers.Authorization]), [[top, 'Bearer abc'], [same, 'Bearer abc'], [other, undefined]]);
  const top2 = 'https://cfg.example.com/fresh.yaml'; // not cached yet
  write(path.join(dir, 'local.yaml'), `schemaVersion: 1\nextends: ${top2}\n`);
  const g = fakeFetch({ [top2]: { body: 'schemaVersion: 1\n' } });
  await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'local.yaml'), fetchImpl: g, env, creds: noCreds });
  assert.equal(g.calls[0].init.headers.Authorization, undefined);
});

test('__proto__/constructor/prototype keys rejected anywhere in a layer', async (t) => {
  const dir = tmpProject(t);
  for (const [n, y] of [['p', 'x-team: { __proto__: { polluted: true } }'], ['c', 'x-team: { a: { constructor: 1 } }'], ['q', 'x-team: [ { prototype: 1 } ]']]) {
    write(path.join(dir, `${n}.yaml`), `schemaVersion: 1\n${y}\n`);
    await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, `${n}.yaml`) }), /forbidden keys/);
  }
  assert.equal({}.polluted, undefined);
});

test('locked selfImprove.mode (or ancestor) blocks plugin option and records a conflict', async (t) => {
  const dir = tmpProject(t);
  for (const lock of ['selfImprove.mode', 'selfImprove']) {
    write(path.join(dir, 'o.yaml'), `schemaVersion: 1\nlocked: [${lock}]\n`);
    const eff = await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'o.yaml'), userSelfImprove: 'local' });
    assert.equal(eff.config.selfImprove.mode, 'on');
    assert.equal(eff.provenance['selfImprove.mode'], 'defaults');
    assert.deepEqual(eff.conflicts.map((c) => `${c.key}<-${c.attemptedBy}:${c.lockedBy}`), ['selfImprove.mode<-userConfig:org:flag']);
  }
});

test('cached body failing the sha256 pin is a cache miss and is refetched', async (t) => {
  const dir = tmpProject(t);
  const url = 'https://cfg.example.com/org.yaml';
  const v2 = `${ORG}guidelines: v2\n`;
  await resolveConfig({ projectRoot: dir, flag: url, fetchImpl: fakeFetch({ [url]: { body: ORG, headers: { etag: '"v1"' } } }), creds: noCreds });
  const f = fakeFetch((u, init) => (init.headers['If-None-Match'] ? { status: 304 } : { body: v2 }));
  const eff = await resolveConfig({ projectRoot: dir, flag: `${url}#sha256=${sha256(v2)}`, fetchImpl: f, creds: noCreds });
  assert.equal(eff.config.guidelines, 'v2');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].init.headers['If-None-Match'], undefined);
});

test('merge.requireApprovalOnHead defaults to false; an org can require approval of the head commit', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.equal(eff.config.merge.requireApprovalOnHead, false);
  assert.equal(eff.provenance['merge.requireApprovalOnHead'], 'defaults');
  write(path.join(dir, 'on.yaml'), 'schemaVersion: 1\nmerge: { requireApprovalOnHead: true }\n');
  assert.equal((await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'on.yaml') })).config.merge.requireApprovalOnHead, true);
  write(path.join(dir, 'bad.yaml'), 'schemaVersion: 1\nmerge: { requireApprovalOnHead: "yes" }\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'bad.yaml') }), /requireApprovalOnHead/);
  write(path.join(dir, 'extra.yaml'), 'schemaVersion: 1\nmerge: { method: squash }\n');
  await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'extra.yaml') }), /additional properties "method"/);
});

test('proof defaults on with a comment fallback; an org tunes it and a bad value is refused', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.deepEqual([eff.config.proof.required, eff.config.proof.artifactName, eff.config.proof.whenUnavailable], [true, 'verification-report', 'comment']);
  assert.equal(eff.provenance['proof.required'], 'defaults');
  write(path.join(dir, 'on.yaml'), 'schemaVersion: 1\nproof: { required: false, whenUnavailable: block, types: { ui: { minAttachments: 2 }, ci: { extraSections: [Rollback] } } }\n');
  const tuned = (await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'on.yaml') })).config.proof;
  assert.deepEqual([tuned.required, tuned.whenUnavailable, tuned.types.ui.minAttachments, tuned.types.api.minRequests, tuned.types.ci.extraSections], [false, 'block', 2, 1, ['Rollback']]);
  for (const [bad, re] of [
    ['proof: { required: "yes" }', /required/],
    ['proof: { whenUnavailable: ignore }', /allowed: comment, block, skip/],
    ['proof: { artifactName: "123" }', /artifactName/],
    ['proof: { types: { docs: {} } }', /additional properties "docs"/],
    ['proof: { types: { ui: { minAttachments: -1 } } }', /minAttachments/],
    ['proof: { extra: 1 }', /additional properties "extra"/],
  ]) {
    write(path.join(dir, 'bad.yaml'), `schemaVersion: 1\n${bad}\n`);
    await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'bad.yaml') }), re, bad);
  }
});

test('proof.humanApproval: off by default, an org turns it on with its own label, bad values are refused', async (t) => {
  const dir = tmpProject(t);
  const eff = await resolveConfig({ projectRoot: dir });
  assert.deepEqual(eff.config.proof.humanApproval, { required: false, label: 'proof-approved', comment: true });
  write(path.join(dir, 'on.yaml'), 'schemaVersion: 1\nproof: { humanApproval: { required: true, label: qa-ok, comment: false } }\n');
  const on = (await resolveConfig({ projectRoot: dir, flag: path.join(dir, 'on.yaml') })).config.proof.humanApproval;
  assert.deepEqual(on, { required: true, label: 'qa-ok', comment: false });
  for (const [bad, re] of [
    ['proof: { humanApproval: { required: "yes" } }', /required/],
    ['proof: { humanApproval: { label: "" } }', /label/],
    ['proof: { humanApproval: { label: "a,b" } }', /label/],
    ['proof: { humanApproval: { reviewers: [x] } }', /additional properties "reviewers"/],
  ]) {
    write(path.join(dir, 'bad.yaml'), `schemaVersion: 1\n${bad}\n`);
    await assert.rejects(resolveConfig({ projectRoot: dir, flag: path.join(dir, 'bad.yaml') }), re, bad);
  }
});

test('org-config schema: observability.alerting is an optional non-empty string; other observability keys stay open', () => {
  const org = (observability) => ({ schemaVersion: 1, observability });
  assert.equal(validate('org-config.schema.json', org({ tracing: 'opentelemetry' })).valid, true);
  for (const alerting of ['oodle', 'grafana', 'repo']) {
    assert.equal(validate('org-config.schema.json', org({ alerting, metrics: 'opentelemetry' })).valid, true, alerting);
  }
  assert.equal(validate('org-config.schema.json', org({ alerting: '' })).valid, false);
  assert.equal(validate('org-config.schema.json', org({ alerting: 3 })).valid, false);
});
