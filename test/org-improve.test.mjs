// scope:org retro proposals: update a local org config in place, or PR a github: org config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, FIX } from './helpers.mjs';
import { orgTarget, applyOrgPatch, prepareOrgPr } from '../lib/core/improve/improve.mjs';

const ORG = 'schemaVersion: 1\nlocked: []\nquality: { coverageMin: 80 }\n';
const PATCH = [
  '--- a/org-config.yaml', '+++ b/org-config.yaml', '@@ -1,3 +1,3 @@',
  ' schemaVersion: 1', ' locked: []', '-quality: { coverageMin: 80 }', '+quality: { coverageMin: 90 }', '',
].join('\n');

test('orgTarget: local file or github ref; managed, URL and pinned refs cannot be updated', () => {
  assert.deepEqual(orgTarget([{ layer: 'defaults', ref: 'x' }]).kind, 'none');
  assert.equal(orgTarget([{ layer: 'userConfig', ref: 'selfImprove' }]).kind, 'none', 'the selfImprove option is not a config file');
  assert.equal(orgTarget([{ layer: 'managed', ref: '/etc/x.yaml', sha256: 'a' }]).kind, 'none');
  assert.equal(orgTarget([{ layer: 'project-file', ref: '/p/.brief2app/org-config.yaml', sha256: 'a' }]).path, '/p/.brief2app/org-config.yaml');
  const gh = orgTarget([{ layer: 'flag', ref: 'github:acme/policies/brief2app/org.yaml@main', sha256: 'a' }]);
  assert.deepEqual([gh.kind, gh.owner, gh.repo, gh.path, gh.ref], ['github', 'acme', 'policies', 'brief2app/org.yaml', 'main']);
  assert.match(orgTarget([{ layer: 'env', ref: 'https://x.example/org.yaml', sha256: 'a' }]).reason, /https URL/);
  assert.match(orgTarget([{ layer: 'flag', ref: `/p/o.yaml#sha256=${'a'.repeat(64)}`, sha256: 'a' }]).reason, /pinned/);
});

test('applyOrgPatch: applies to org-config.yaml, result must be a valid org config', (t) => {
  const tmpRoot = tmpProject(t);
  const { next, diff } = applyOrgPatch(ORG, PATCH, { tmpRoot });
  assert.match(next, /coverageMin: 90/);
  assert.match(diff, /\+quality: \{ coverageMin: 90 \}/);
  assert.throws(() => applyOrgPatch(ORG, PATCH.replace('coverageMin: 90', 'nope: [unclosed'), { tmpRoot }), /YAML|yaml|unknown|invalid|Unexpected|flow/i);
  assert.throws(() => applyOrgPatch(ORG, '', { tmpRoot }), /no patch/);
});

test('prepareOrgPr: clones the org repo at its ref, writes the patched file on an improve branch', (t) => {
  const tmpRoot = tmpProject(t);
  const calls = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push([cmd, ...args]);
    if (cmd === 'gh' && args[1] === 'clone') {
      fs.mkdirSync(path.join(args[3], 'brief2app'), { recursive: true });
      fs.writeFileSync(path.join(args[3], 'brief2app', 'org.yaml'), ORG);
      return '';
    }
    if (cmd === 'git' && args[0] === 'apply') return applyReal(opts.cwd);
    if (args.includes('rev-parse')) return 'base1\n';
    if (args.includes('diff')) return 'diff --git a/brief2app/org.yaml b/brief2app/org.yaml\n+quality: { coverageMin: 90 }\n';
    return '';
  };
  const applyReal = (cwd) => fs.writeFileSync(path.join(cwd, 'org-config.yaml'), ORG.replace('80', '90'));
  const target = { kind: 'github', owner: 'acme', repo: 'policies', path: 'brief2app/org.yaml', ref: 'main' };
  const r = prepareOrgPr({ target, proposal: { slug: 'raise-coverage', patch: PATCH }, creds: { token: 't' }, exec, tmpRoot });
  assert.deepEqual(calls[0].slice(0, 4), ['gh', 'repo', 'clone', 'acme/policies']);
  assert.ok(calls[0].includes('--branch') && calls[0].includes('main'));
  assert.match(r.branch, /^improve\/\d{8}-raise-coverage$/);
  assert.match(fs.readFileSync(path.join(r.dir, 'brief2app', 'org.yaml'), 'utf8'), /coverageMin: 90/);
  assert.equal(r.base, 'base1');
});

test('CLI: scope:org proposal updates the local org config only after G5 approves its diff', (t) => {
  const root = tmpProject(t);
  const orgFile = path.join(root, '.brief2app', 'org-config.yaml');
  fs.mkdirSync(path.dirname(orgFile), { recursive: true });
  fs.writeFileSync(orgFile, ORG);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  const { runId } = r.json;
  const R = path.join(root, '.brief2app', 'runs', runId);
  const b2a = (...a) => cli(root, a);

  const src = b2a('improve', 'org-source', runId);
  assert.equal(src.code, 1, 'needs retro.json first');
  fs.writeFileSync(path.join(R, 'artifacts', 'retro.json'), JSON.stringify({ runId, problems: [], proposals: [
    { slug: 'raise-coverage', title: 'chore(org): raise coverage floor', scope: 'org', rationale: 'Two phases shipped under 85%.', files: ['org-config.yaml'], patch: PATCH },
  ] }));
  const s = b2a('improve', 'org-source', runId);
  assert.equal(s.json.kind, 'local');
  assert.equal(fs.readFileSync(s.json.file, 'utf8'), ORG);

  const prep = b2a('improve', 'prepare', runId, '--proposal', 'raise-coverage');
  assert.equal(prep.code, 0, prep.stderr);
  assert.equal(prep.json.kind, 'org-local');
  assert.ok(prep.json.file.endsWith(path.join('.brief2app', 'org-config.yaml')));
  assert.equal(fs.readFileSync(orgFile, 'utf8'), ORG, 'nothing written before G5');

  assert.match(b2a('improve', 'open-pr', runId, '--proposal', 'raise-coverage').stderr, /G5/);
  const g5 = b2a('approve', runId, '--gate', 'G5', '--data', JSON.stringify({ diffs: { 'raise-coverage': prep.json.diffSha256 } }));
  assert.equal(g5.code, 0, g5.stderr);

  fs.appendFileSync(orgFile, '# edited\n');
  assert.match(b2a('improve', 'open-pr', runId, '--proposal', 'raise-coverage').stderr, /changed since improve prepare/);
  fs.writeFileSync(orgFile, ORG);

  const done = b2a('improve', 'open-pr', runId, '--proposal', 'raise-coverage');
  assert.equal(done.code, 0, done.stderr);
  assert.match(fs.readFileSync(orgFile, 'utf8'), /coverageMin: 90/);
});
