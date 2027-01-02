// CI scanner template and SARIF-to-controls mapper (ADR-027). Synthetic SARIF only: no scanner, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import YAML from 'yaml';
import { ROOT, FIX, tmpProject, cli, write, readFix } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import * as sarif from '../lib/core/compliance/sarif-map.mjs';
import * as compliance from '../lib/core/compliance/compliance.mjs';
import * as claude from '../lib/hosts/claude-code/adapter.mjs';
import * as neutral from '../lib/hosts/neutral/adapter.mjs';

const SARIF = path.join(FIX, 'sarif');
const TEMPLATE = path.join(ROOT, 'templates', 'ci', 'security-scan.yml');
const readLogs = (...dirs) => {
  const inputs = sarif.scanInputs(dirs.map((d) => path.join(SARIF, d)));
  return { inputs, logs: inputs.sarif.map((file) => ({ file, doc: JSON.parse(fs.readFileSync(file, 'utf8')) })), rules: sarif.ruleMetadataFrom(inputs.rules) };
};
const byRule = (findings, ruleId) => findings.find((f) => f.ruleId === ruleId);
const finding = (over = {}) => ({ tool: 'semgrep', ruleId: 'r1', cwe: [], metadata: {}, ...over });

// ---- the workflow template

test('template: exactly the Gitleaks, Trivy and Semgrep jobs, all enabled, contents: read, stable job names', () => {
  const wf = YAML.parse(fs.readFileSync(TEMPLATE, 'utf8'));
  assert.deepEqual(Object.keys(wf.jobs).sort(), ['b2a-scan-gitleaks', 'b2a-scan-semgrep', 'b2a-scan-trivy']);
  for (const [id, job] of Object.entries(wf.jobs)) {
    assert.equal(job.name, id, 'the check name is the job id, so the PR watcher sees b2a-scan-<tool>');
    assert.equal(job.if, undefined, `${id} is always enabled`);
    assert.equal(job['continue-on-error'], undefined);
    const upload = job.steps.find((s) => String(s.uses ?? '').startsWith('actions/upload-artifact@'));
    assert.equal(upload.with.name, `b2a-sarif-${id.replace('b2a-scan-', '')}`);
    assert.ok(job.steps.some((s) => /python3 -c "\$B2A_SARIF_GATE"/.test(s.run ?? '')), `${id} has the summary and failOn gate`);
    for (const s of job.steps) assert.equal(s['continue-on-error'], undefined);
  }
  assert.deepEqual(wf.permissions, { contents: 'read' });
  assert.deepEqual(Object.keys(wf.on).sort(), ['pull_request', 'push']);
  assert.equal(wf.env.B2A_FAIL_ON, 'error');
});

test('template: every uses: pinned to a full sha, binaries verified by sha256, the image by digest; nothing forbidden', () => {
  const text = fs.readFileSync(TEMPLATE, 'utf8');
  const wf = YAML.parse(text);
  const uses = Object.values(wf.jobs).flatMap((j) => j.steps.map((s) => s.uses).filter(Boolean));
  assert.ok(uses.length >= 7);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${u} is pinned to a 40-character sha`);
  assert.match(wf.jobs['b2a-scan-semgrep'].container.image, /^semgrep\/semgrep:[\d.]+@sha256:[0-9a-f]{64}$/);
  for (const [job, key] of [['b2a-scan-gitleaks', 'GITLEAKS_SHA256'], ['b2a-scan-trivy', 'TRIVY_SHA256']]) {
    assert.match(wf.jobs[job].env[key], /^[0-9a-f]{64}$/);
    assert.match(wf.jobs[job].steps.map((s) => s.run ?? '').join('\n'), new RegExp(`\\$\\{${key}\\}  .*\\| sha256sum -c -`));
  }
  // No upload to GitHub code scanning, no registry rules, no Semgrep login or platform, no replaced or paid tool, no retries.
  const lower = text.toLowerCase();
  for (const bad of ['upload-sarif', 'codeql', 'gitleaks-action', 'gitleaks/gitleaks-action', 'semgrep login', 'semgrep ci', 'semgrep_app_token', '--config auto', '--config=auto', '--config p/', '--config r/', 'semgrep.dev', 'osv-scanner', 'opengrep', 'bearer', 'trufflehog', 'snyk', 'retry', 'sonarcloud.io']) {
    assert.ok(!lower.includes(bad), `template must not mention ${bad}`);
  }
  assert.match(text, /semgrep scan --config "\$rules" --metrics=off/);
  assert.match(text, /trivy" fs --scanners vuln/);
  assert.match(text, /trivy" config /);
  assert.match(text, /gitleaks" git --no-banner --redact/);
});

test('template: the inline gate prints capped annotations, a summary and fails only for failOn levels', (t) => {
  const python = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (python.status !== 0) { t.skip('python3 not installed'); return; }
  const wf = YAML.parse(fs.readFileSync(TEMPLATE, 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const summary = path.join(dir, 'summary.md');
  const run = (failOn, ...files) => spawnSync('python3', ['-I', '-c', wf.env.B2A_SARIF_GATE, ...files], { encoding: 'utf8', env: { PATH: process.env.PATH, B2A_FAIL_ON: failOn, B2A_TOOL: 'semgrep', GITHUB_STEP_SUMMARY: summary } });
  const semgrepFile = path.join(SARIF, 'ci', 'b2a-sarif-semgrep', 'semgrep.sarif');
  const r = run('error', semgrepFile, path.join(dir, 'missing.sarif'));
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^::error file=src\/users\/service.ts,line=14,title=semgrep pii-to-logger::/m);
  assert.match(r.stdout, /^::notice file=src\/util\/todo.ts,line=3,/m);
  assert.match(fs.readFileSync(summary, 'utf8'), /### semgrep: 4 finding\(s\), 2 at a failing level \(error\)/);
  assert.equal(run('note', path.join(SARIF, 'ci', 'b2a-sarif-gitleaks', 'gitleaks.sarif')).status, 0, 'gitleaks results are warnings by default');
  // Many results: at most 10 annotations per level.
  const many = { version: '2.1.0', runs: [{ tool: { driver: { name: 'x' } }, results: Array.from({ length: 25 }, (_, i) => ({ ruleId: `r${i}`, level: 'warning', message: { text: 'a\nb%c' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a,b:c.js' }, region: { startLine: i + 1 } } }] })) }] };
  const file = write(path.join(dir, 'many.sarif'), JSON.stringify(many));
  const m = run('error', file);
  assert.equal(m.status, 0);
  assert.equal(m.stdout.trim().split('\n').length, 10);
  assert.match(m.stdout, /file=a%2Cb%3Ac.js,line=1,.*::a%0Ab%25c/);
});

// ---- parsing

test('parseSarif: tools from driver names, multiple runs, ruleIndex, relative and absolute URIs, suppressions, missing region and CWE', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(SARIF, 'edge', 'multi-run.sarif'), 'utf8'));
  const { runs } = sarif.parseSarif(doc);
  assert.deepEqual(runs.map((r) => [r.tool, r.version, r.results.length]), [['semgrep', '1.190.0', 2], ['gitleaks', '8.30.1', 2]]);
  const [xss, noCwe] = runs[0].results;
  assert.deepEqual([xss.ruleId, xss.file, xss.startLine, xss.endLine, xss.cwe, xss.level], ['rules.org.xss-inner-html', 'web/src/view.js', 9, 9, ['CWE-79'], 'warning']);
  assert.deepEqual([noCwe.file, noCwe.startLine, noCwe.cwe], ['web/src/other.js', 1, []]);
  assert.deepEqual(runs[1].results.map((r) => r.file), ['web/src/aws keys.js', 'web/src/aws keys.js']);
  assert.throws(() => sarif.parseSarif({ version: '2.1.0' }), /no runs array/);
  assert.throws(() => sarif.parseSarif({ version: '1.0.0', runs: [] }), /unsupported SARIF version 1.0.0/);
});

test('normUri, toolId, cwesOf and metadataOf', () => {
  assert.equal(sarif.normUri('src/a.js'), 'src/a.js');
  assert.equal(sarif.normUri('./src/a.js'), 'src/a.js');
  assert.equal(sarif.normUri('file:///work/app/src/a%20b.js', { base: 'file:///work/app/' }), 'src/a b.js');
  assert.equal(sarif.normUri('/repo/x/src/a.js', { repoRoot: '/repo/x' }), 'src/a.js');
  assert.equal(sarif.normUri('/github/workspace/src/a.js'), 'src/a.js');
  assert.equal(sarif.normUri('/__w/app/app/src/a.js'), 'src/a.js');
  assert.equal(sarif.normUri('C:\\w\\a.js'), 'C:/w/a.js');
  assert.equal(sarif.normUri('%E0%A4%A'), '%E0%A4%A', 'a bad escape is kept');
  assert.deepEqual(['gitleaks', 'Trivy', 'Semgrep OSS', 'Opengrep', 'Claude Security', 'claude-security', 'My Tool!', ''].map(sarif.toolId), ['gitleaks', 'trivy', 'semgrep', 'semgrep', 'claude-security', 'claude-security', 'my-tool', 'unknown']);
  assert.deepEqual(sarif.cwesOf(['CWE-532: Insertion', 'external/cwe/cwe-079'], 'CWE-89, cwe-20', undefined), ['CWE-20', 'CWE-79', 'CWE-89', 'CWE-532']);
  const meta = sarif.metadataOf({ properties: { tags: ['security', 'b2a-domain:privacy', 'CWE-1: x', 'owner=team'], precision: 'high' } }, { properties: { custom: ['a', 'a'] } }, { category: 'personal-data', nested: { x: 1 } });
  assert.deepEqual(meta, { tags: ['security', 'b2a-domain:privacy', 'CWE-1: x', 'owner=team'], 'b2a-domain': ['privacy'], owner: ['team'], precision: ['high'], custom: ['a'], category: ['personal-data'] });
});

// ---- mapping

test('the plugin rule map is valid: every control exists, every domain is known', () => {
  assert.deepEqual(sarif.ruleMapErrors(YAML.parse(fs.readFileSync(sarif.RULE_MAP_FILE, 'utf8'))), []);
  const lib = compliance.library();
  for (const r of sarif.defaultRuleMap().rules) for (const c of r.controls) assert.ok(lib.controls.has(c), c);
  assert.deepEqual(sarif.ruleMapErrors(null), ['rule map: not a mapping']);
  const bad = { version: 2, domainControls: { nope: ['X-01'], privacy: 'PRIV-PURPOSE-01' }, rules: [{ ruleId: 'a', cwe: 'CWE-1', controls: ['NOPE-01'], domain: 'x', severity: 'fatal' }, { metadata: {}, controls: 'a' }, { cwe: '89', controls: [], domain: 'appsec' }, 'x'] };
  const errors = sarif.ruleMapErrors(bad, { label: 'org' });
  for (const e of ['org: version must be 1', 'org domainControls.nope: unknown domain nope', 'org domainControls.nope: unknown control X-01', 'org domainControls.privacy: a list of control ids',
    'org rules[0]: needs exactly one of ruleId, metadata or cwe', 'org rules[0]: unknown control NOPE-01', 'org rules[0]: unknown domain x', 'org rules[0]: severity must be one of',
    'org rules[1]: metadata is a mapping', 'org rules[1]: controls must be a list', 'org rules[1]: domain required', 'org rules[2]: cwe must look like CWE-89', 'org rules[3]: not a mapping']) {
    assert.ok(errors.some((x) => x.startsWith(e)), `${e} in ${errors.join(' | ')}`);
  }
  assert.ok(sarif.ruleMapErrors({ rules: 'x' }).includes('rule map: rules must be a list'));
  assert.throws(() => sarif.parseRuleMap('rules: [{ cwe: CWE-1 }]', 'org.yaml'), /org.yaml rules\[0\]: controls must be a list/);
  assert.deepEqual(sarif.parseRuleMap('', 'empty.yaml'), { version: 1, domainControls: {}, rules: [] });
});

test('mapping precedence: org rule map, then ruleId (exact before wildcard), then metadata (b2a-domain first), then CWE; unmapped is null', () => {
  const base = sarif.parseRuleMap(`
domainControls: { logging: [LOG-EVENTS-01] }
rules:
  - { tool: semgrep, ruleId: "r*", controls: [APPSEC-CODE-01], domain: appsec }
  - { tool: semgrep, ruleId: r1, controls: [APPSEC-WEB-01], domain: appsec, severity: error }
  - { metadata: { category: personal-data }, controls: [PRIV-PURPOSE-01], domain: privacy }
  - { cwe: CWE-532, controls: [LOG-EVENTS-01], domain: logging }
`, 'base');
  const org = sarif.parseRuleMap(`
domainControls: { privacy: [PRIV-RETENTION-01] }
rules:
  - { tool: semgrep, ruleId: r1, controls: [DATA-MASK-01], domain: data }
`, 'org');
  assert.deepEqual(sarif.mapFinding(finding(), { org, base }), { controls: ['DATA-MASK-01'], domain: 'data', via: 'org rule map' });
  assert.deepEqual(sarif.mapFinding(finding(), { base }), { controls: ['APPSEC-WEB-01'], domain: 'appsec', severity: 'error', via: 'ruleId r1' });
  assert.equal(sarif.mapFinding(finding({ ruleId: 'r2' }), { base }).via, 'ruleId r*');
  assert.equal(sarif.mapFinding(finding({ tool: 'trivy' }), { base }), null, 'tool-scoped entries do not match another tool');
  const pd = finding({ ruleId: 'x', cwe: ['CWE-532'], metadata: { category: ['personal-data'] } });
  assert.deepEqual(sarif.mapFinding(pd, { base }), { controls: ['PRIV-PURPOSE-01'], domain: 'privacy', via: 'metadata category: personal-data' }, 'metadata wins over CWE');
  assert.deepEqual(sarif.mapFinding({ ...pd, metadata: { ...pd.metadata, 'b2a-domain': ['logging'] } }, { base }), { controls: ['LOG-EVENTS-01'], domain: 'logging', via: 'metadata b2a-domain' }, 'b2a-domain wins over metadata entries');
  assert.deepEqual(sarif.mapFinding(finding({ ruleId: 'x', metadata: { 'b2a-domain': ['privacy'] } }), { org, base }).controls, ['PRIV-RETENTION-01'], "the org's domainControls win");
  assert.deepEqual(sarif.mapFinding(finding({ ruleId: 'x', metadata: { 'b2a-domain': ['privacy'], 'b2a-controls': ['PRIV-DISCLOSURE-01'] } }), { base }).controls, ['PRIV-DISCLOSURE-01']);
  assert.deepEqual(sarif.mapFinding(finding({ ruleId: 'x', metadata: { 'b2a-domain': ['thirdparty'] } }), { base }).controls, [], 'a domain without defaults gets no controls');
  assert.equal(sarif.mapFinding(finding({ ruleId: 'x', metadata: { 'b2a-domain': ['made-up'] } }), { base }), null, 'an unknown b2a-domain is ignored');
  assert.deepEqual(sarif.mapFinding(finding({ ruleId: 'x', cwe: ['CWE-532'] }), { base }), { controls: ['LOG-EVENTS-01'], domain: 'logging', via: 'cwe CWE-532' });
  assert.equal(sarif.mapFinding(finding({ ruleId: 'x', cwe: ['CWE-1'] }), { base }), null);
});

test('the three CI tools: secrets, dependency vulnerability (appsec), IaC (ops), personal-data rule (privacy); schema-valid findings', (t) => {
  const { logs, rules } = readLogs('ci');
  assert.deepEqual(rules.errors, []);
  const body = sarif.mapSarif(logs, { ruleMetadata: rules.metadata, scfOf: (c) => (c === 'DATA-SECRETS-01' ? ['IAC-10', 'CRY-09'] : []) });
  assert.deepEqual(body.tools, [{ tool: 'gitleaks', version: 'v8.30.1', ran: true }, { tool: 'semgrep', version: '1.190.0', ran: true }, { tool: 'trivy', version: '0.77.0', ran: true }]);
  const f = body.findings;
  assert.deepEqual(pick(byRule(f, 'github-pat')), { tool: 'gitleaks', domain: 'data', controls: ['DATA-SECRETS-01'], scf: ['CRY-09', 'IAC-10'], severity: 'error', file: 'src/config.js', startLine: 2 });
  assert.deepEqual(pick(byRule(f, 'CVE-2099-0001')), { tool: 'trivy', domain: 'appsec', controls: ['APPSEC-VULN-01', 'APPSEC-DEPS-01'], scf: [], severity: 'error', file: 'package-lock.json', startLine: 1 });
  assert.deepEqual(pick(byRule(f, 'DS-0002')), { tool: 'trivy', domain: 'ops', controls: ['OPS-CONFIG-01'], scf: [], severity: 'error', file: 'Dockerfile', startLine: 1 });
  assert.deepEqual([byRule(f, 'pii-to-logger').domain, byRule(f, 'pii-to-logger').mappedBy, byRule(f, 'pii-to-logger').cwe], ['privacy', 'metadata category: personal-data', ['CWE-532']]);
  assert.deepEqual([byRule(f, 'pii-to-http').domain, byRule(f, 'pii-to-http').controls], ['privacy', ['PRIV-PURPOSE-01', 'PRIV-DISCLOSURE-01']]);
  assert.deepEqual([byRule(f, 'sql-concat').domain, byRule(f, 'sql-concat').controls], ['appsec', ['APPSEC-CODE-01']]);
  assert.deepEqual(pick(byRule(f, 'todo-left-in-code')), { tool: 'semgrep', domain: 'appsec', controls: [], scf: [], severity: 'note', file: 'src/util/todo.ts', startLine: 3 });
  assert.deepEqual(body.unmapped, [{ tool: 'semgrep', ruleId: 'todo-left-in-code', count: 1 }]);
  assert.deepEqual(body.domains, { privacy: 2, appsec: 3, data: 1, ops: 1 });
  assert.equal(body.failing, 5);
  const report = { version: 1, task: 'T1', phase: 'P1', head: null, ...body, failOn: ['error'], hunks: '/x/scanner-hunks-T1.diff' };
  delete report.errors;
  assert.deepEqual(validate('scanner-findings.schema.json', report).errors, []);
  // Without the rule files the personal-data rule falls back to its CWE (logging); with no enabled tool it still runs.
  const bare = sarif.mapSarif(logs, { enabled: [] });
  assert.equal(byRule(bare.findings, 'pii-to-logger').domain, 'logging');
  assert.equal(byRule(bare.findings, 'pii-to-http').domain, 'appsec');
  t.diagnostic(`unmapped on the CI fixtures: ${body.unmapped.map((u) => u.ruleId).join(', ')}`);
});
const pick = (x) => ({ tool: x.tool, domain: x.domain, controls: x.controls, scf: x.scf, severity: x.severity, file: x.file, startLine: x.startLine });

test('claude-security SARIF goes through the same mapper; enabled tools without SARIF are ran: false; bad files are errors', () => {
  const { logs } = readLogs('claude-security');
  const body = sarif.mapSarif([...logs, { file: 'broken.sarif', doc: { version: '2.1.0' } }]);
  assert.deepEqual(body.tools, [{ tool: 'claude-security', version: '0.13.1', ran: true }, { tool: 'gitleaks', version: null, ran: false }, { tool: 'semgrep', version: null, ran: false }, { tool: 'trivy', version: null, ran: false }]);
  assert.deepEqual(pick(body.findings[0]), { tool: 'claude-security', domain: 'identity', controls: ['IAM-AUTHZ-01'], scf: [], severity: 'error', file: 'src/orders/handler.ts', startLine: 22 });
  assert.deepEqual(body.errors, ['broken.sarif: not a SARIF log: no runs array']);
  const edge = sarif.mapSarif(readLogs('edge').logs);
  assert.deepEqual(edge.findings.map((f) => [f.tool, f.ruleId, f.file]), [['gitleaks', 'aws-access-token', 'web/src/aws keys.js'], ['semgrep', 'rules.org.no-cwe', 'web/src/other.js'], ['semgrep', 'rules.org.xss-inner-html', 'web/src/view.js']], 'duplicates and suppressed results dropped');
  assert.deepEqual(edge.unmapped, [{ tool: 'semgrep', ruleId: 'rules.org.no-cwe', count: 1 }]);
});

test('org Semgrep rule ids prefixed with their folder path still find the rule file metadata', () => {
  const metadata = new Map([['pii-to-logger', { category: 'personal-data' }]]);
  const doc = { version: '2.1.0', runs: [{ tool: { driver: { name: 'Semgrep' } }, results: [{ ruleId: 'b2a-org-rules.pii-to-logger', locations: [] }, { ruleId: 'other', baselineState: 'absent' }] }] };
  const body = sarif.mapSarif([{ file: 'x', doc }], { ruleMetadata: metadata });
  assert.deepEqual(body.findings.map((f) => [f.ruleId, f.domain, f.file, f.startLine]), [['b2a-org-rules.pii-to-logger', 'privacy', '', 1]]);
  const empty = sarif.ruleMetadataFrom([write(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-rules-')), 'bad.yaml'), 'rules: [ {')]);
  assert.equal(empty.metadata.size, 0);
  assert.match(empty.errors[0], /^rule file YAML error/);
});

// ---- hunks

/** A git repo in a temp dir, built by the test itself: base on main, the change on branch `pr`. */
function fixtureRepo(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-hunks-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`);
  write(path.join(root, 'src/users/service.ts'), `${lines.join('\n')}\n`);
  write(path.join(root, 'src/other.ts'), 'a\nb\n');
  write(path.join(root, 'old.txt'), 'gone\n');
  git('add', '.'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  lines[4] = 'changed 5'; lines[39] = 'logger.info(user.email)';
  write(path.join(root, 'src/users/service.ts'), `${lines.join('\n')}\n`);
  write(path.join(root, 'src/other.ts'), 'a\nb\nc\n');
  git('rm', '-q', 'old.txt');
  git('add', '.'); git('commit', '-qm', 'change');
  return { root, diff: git('diff', '--no-renames', 'main...pr') };
}

test('cutHunks keeps only hunks that hold finding lines, with file headers; empty with no findings; parseDiff edge cases', (t) => {
  const { diff } = fixtureRepo(t);
  const files = sarif.parseDiff(diff);
  assert.deepEqual(files.map((f) => [f.file, f.hunks.length]), [['src/other.ts', 1], ['src/users/service.ts', 2]], 'a deleted file has no +++ b/ path');
  const findings = [{ file: 'src/users/service.ts', startLine: 40, endLine: 40 }, { file: 'src/users/service.ts', startLine: 20, endLine: 20 }, { file: 'package-lock.json', startLine: 1, endLine: 1 }];
  const hunks = sarif.cutHunks(diff, findings);
  assert.match(hunks, /^diff --git a\/src\/users\/service.ts b\/src\/users\/service.ts\n/);
  assert.match(hunks, /\+logger\.info\(user\.email\)/);
  assert.doesNotMatch(hunks, /changed 5|src\/other\.ts/, 'the hunk without a finding and the file without one are left out');
  assert.equal(hunks.match(/^@@/gm).length, 1);
  assert.deepEqual(findings.map((f) => f.inDiff), [true, false, false]);
  assert.equal(sarif.cutHunks(diff, []), '');
  assert.equal(sarif.cutHunks('', findings), '');
  const tiny = sarif.parseDiff('junk before\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n\n@@ -5,0 +6,0 @@\n');
  assert.deepEqual(tiny[0].hunks.map((h) => [h.start, h.end, h.lines.length]), [[1, 1, 3], [6, 5, 1]]);
  assert.equal(sarif.cutHunks('diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -5,0 +6,0 @@\n', [{ file: 'x', startLine: 6, endLine: 6 }]), '', 'an empty new-side range holds no line');
});

// ---- runtime adapter and config

test('claudeSecurity: a capability of the Claude adapter only when the plugin is installed; off or another runtime skips it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-cc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { CLAUDE_CONFIG_DIR: dir };
  assert.equal(claude.claudeSecurityInstalled(env), false);
  write(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'brief2app@brief2app': [] } }));
  assert.equal(claude.create(env).capabilities.has('claudeSecurity'), false);
  write(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'claude-security@claude-plugins-official': [] } }));
  const rt = claude.create(env);
  assert.ok(rt.capabilities.has('claudeSecurity'));
  assert.deepEqual(sarif.claudeSecurityStatus({}, rt).use, true);
  assert.match(sarif.claudeSecurityStatus({ security: { claudeSecurity: 'off' } }, rt).reason, /off/);
  const plain = sarif.claudeSecurityStatus({}, neutral.create({}));
  assert.deepEqual([plain.use, /neutral runtime has no claudeSecurity capability/.test(plain.reason)], [false, true]);
  assert.equal(sarif.claudeSecurityStatus(undefined, undefined).use, false);
  write(path.join(dir, 'plugins', 'installed_plugins.json'), '{ not json');
  assert.equal(claude.claudeSecurityInstalled(env), false);
});

test('scannerConfig defaults and scfFromScope', () => {
  assert.deepEqual(sarif.scannerConfig(), { enabled: ['gitleaks', 'trivy', 'semgrep'], rulesRef: null, failOn: ['error'], workflow: 'security-scan.yml' });
  assert.deepEqual(sarif.scannerConfig({ security: { scanners: { enabled: ['gitleaks'], failOn: ['error', 'warning'], rulesRef: '.rules', workflow: 'scan.yml' } } }), { enabled: ['gitleaks'], rulesRef: '.rules', failOn: ['error', 'warning'], workflow: 'scan.yml' });
  const scfOf = sarif.scfFromScope({ controls: [{ id: 'A-B-01', applicable: true, scf: ['IAC-01'] }, { id: 'A-C-01', applicable: false, scf: ['X'] }, { id: 'A-D-01', applicable: true }] });
  assert.deepEqual([scfOf('A-B-01'), scfOf('A-C-01'), scfOf('A-D-01'), scfOf('Z')], [['IAC-01'], [], [], []]);
  assert.deepEqual(sarif.scfFromScope(null)('A'), []);
});

// ---- fetch (gh injected: never the real gh)

test('fetchSarif: REST GET for the head, gh run list for the scan run, gh run download for the b2a-sarif-* artifacts', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-fetch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const head = 'a'.repeat(40);
  const calls = [];
  const gh = (runs) => (args) => {
    calls.push(args);
    if (args[0] === 'api') return `${head}\n`;
    if (args[0] === 'run' && args[1] === 'list') return JSON.stringify(runs);
    if (args[0] === 'run' && args[1] === 'download') {
      const out = args[args.indexOf('--dir') + 1];
      write(path.join(out, 'b2a-sarif-gitleaks', 'gitleaks.sarif'), '{}');
      write(path.join(out, 'other', 'x'), '');
      return '';
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const target = path.join(dir, 'sarif');
  const pending = sarif.fetchSarif({ pr: 'o/r#5', dir: target, gh: gh([{ databaseId: 1, status: 'in_progress', createdAt: '2026-12-28T00:00:00Z' }]) });
  assert.deepEqual([pending.pending, pending.head, /has not completed/.test(pending.reason)], [true, head, true]);
  assert.match(sarif.fetchSarif({ pr: 'o/r#5', dir: target, gh: gh([]) }).reason, /no security-scan.yml run/);
  calls.length = 0;
  const r = sarif.fetchSarif({ pr: 'o/r#5', dir: target, workflow: 'scan.yml', now: () => new Date('2026-12-28T01:00:00Z'), gh: gh([
    { databaseId: 7, status: 'completed', conclusion: 'failure', createdAt: '2026-12-28T00:00:00Z' },
    { databaseId: 9, status: 'completed', conclusion: 'success', createdAt: '2026-12-28T00:30:00Z' },
  ]) });
  assert.deepEqual(calls, [
    ['api', 'repos/o/r/pulls/5', '--jq', '.head.sha'],
    ['run', 'list', '--repo', 'o/r', '--commit', head, '--workflow', 'scan.yml', '--json', 'databaseId,status,conclusion,createdAt', '--limit', '20'],
    ['run', 'download', '9', '--repo', 'o/r', '--pattern', 'b2a-sarif-*', '--dir', target],
  ]);
  assert.deepEqual([r.runId, r.head, r.artifacts, r.conclusion, r.dir], [9, head, ['b2a-sarif-gitleaks'], 'success', target]);
  const meta = JSON.parse(fs.readFileSync(path.join(target, sarif.FETCH_FILE), 'utf8'));
  assert.deepEqual([meta.pr, meta.fetchedAt], ['o/r#5', '2026-12-28T01:00:00.000Z']);
  assert.equal(sarif.scanInputs([target]).fetch.head, head);
  assert.throws(() => sarif.fetchSarif({ pr: 'o/r', dir: target, gh: gh([]) }), /--pr must look like owner\/repo#123/);
  assert.throws(() => sarif.fetchSarif({ pr: 'o/r#5', dir: target, gh: () => 'nope' }), /cannot read the head/);
  assert.throws(() => sarif.scanInputs([path.join(dir, 'missing')]), /does not exist/);
});

// ---- CLI and the reviewer contract

function start(t, org = 'schemaVersion: 1\n') {
  const root = tmpProject(t);
  write(path.join(root, '.brief2app', 'org-config.yaml'), org);
  const r = cli(root, ['init-run', '--brief', path.join(FIX, 'brief.md')]);
  assert.equal(r.code, 0, r.stderr);
  return { root, runId: r.json.runId, R: path.join(root, '.brief2app', 'runs', r.json.runId), b2a: (...a) => cli(root, a, { B2A_RUNTIME: 'neutral' }) };
}

test('CLI sarif map: findings file and hunks file per task, phase from plan.json, SCF ids from the scope, org rule map snapshot', (t) => {
  const orgMap = 'rules:\n  - { tool: semgrep, ruleId: todo-left-in-code, controls: [APPSEC-REVIEW-01], domain: appsec }\n';
  const { root, runId, R, b2a } = start(t, 'schemaVersion: 1\ncompliance: { ruleMap: rule-map.yaml }\nsecurity: { scanners: { failOn: [error, warning] } }\n');
  write(path.join(root, 'rule-map.yaml'), orgMap);
  write(path.join(R, 'artifacts', 'plan.json'), JSON.stringify({ phases: [{ id: 'P2', tasks: [{ id: 'T7' }] }] }));
  write(path.join(R, 'artifacts', 'compliance-scope.json'), JSON.stringify({ controls: [{ id: 'DATA-SECRETS-01', applicable: true, scf: ['IAC-10'] }] }));
  const git = (...a) => { const r = spawnSync('git', ['-C', root, ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 't@example.com'); git('config', 'user.name', 't');
  write(path.join(root, 'README.md'), 'x\n'); git('add', 'README.md'); git('commit', '-qm', 'base');
  git('checkout', '-qb', 'pr');
  write(path.join(root, 'src/config.js'), 'const a = 1;\nconst token = process.env.TOKEN;\n'); git('add', 'src'); git('commit', '-qm', 'pr');
  const r = b2a('sarif', 'map', runId, '--task', 'T7', '--sarif', path.join(SARIF, 'ci'), '--base', 'main', '--head', 'pr', '--repo', root);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual([r.json.findings, r.json.failing, r.json.scf, r.json.claudeSecurity.use, r.json.head], [7, 6, 'compliance-scope.json', false, git('rev-parse', 'pr').trim()]);
  const report = JSON.parse(fs.readFileSync(path.join(R, 'artifacts', 'phase-P2', 'scanner-findings-T7.json'), 'utf8'));
  assert.deepEqual(validate('scanner-findings.schema.json', report).errors, []);
  assert.deepEqual([report.phase, report.base, report.failOn, report.unmapped], ['P2', 'main', ['error', 'warning'], []]);
  assert.deepEqual(byRule(report.findings, 'github-pat').scf, ['IAC-10']);
  assert.deepEqual([byRule(report.findings, 'todo-left-in-code').controls, byRule(report.findings, 'todo-left-in-code').mappedBy], [['APPSEC-REVIEW-01'], 'org rule map']);
  assert.deepEqual([byRule(report.findings, 'github-pat').inDiff, byRule(report.findings, 'CVE-2099-0001').inDiff], [true, false]);
  const hunks = fs.readFileSync(report.hunks, 'utf8');
  assert.match(hunks, /^diff --git a\/src\/config.js b\/src\/config.js/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(R, 'artifacts', 'scanner-rule-map.json'), 'utf8')).map.rules.length, 1, 'the org rule map is snapshotted into the run');
  // The snapshot is reused; without --base the hunks file is empty; a broken SARIF file is listed under errors.
  write(path.join(root, 'rule-map.yaml'), 'rules: [ {');
  const extra = path.join(root, 'more');
  write(path.join(extra, 'bad.sarif'), '{ not json');
  const again = b2a('sarif', 'map', runId, '--task', 'T7', '--phase', 'P3', '--sarif', path.join(SARIF, 'claude-security'), '--sarif', extra);
  assert.equal(again.code, 0, again.stderr);
  const second = JSON.parse(fs.readFileSync(path.join(R, 'artifacts', 'phase-P3', 'scanner-findings-T7.json'), 'utf8'));
  assert.deepEqual([second.head, second.base, fs.readFileSync(second.hunks, 'utf8'), second.errors.length, second.tools.find((x) => x.tool === 'gitleaks').ran], [null, undefined, '', 1, false]);
});

test('CLI sarif: usage errors, unknown task phase, a bad org rule map, fetch argument checks', (t) => {
  const { root, runId, b2a } = start(t, 'schemaVersion: 1\ncompliance: { ruleMap: bad.yaml }\n');
  const dir = path.join(SARIF, 'ci');
  assert.equal(b2a('sarif', 'nope', runId).code, 64);
  assert.equal(b2a('sarif', 'map', runId, '--sarif', dir).code, 64, '--task required');
  assert.equal(b2a('sarif', 'map', runId, '--task', '../x', '--sarif', dir).code, 64);
  assert.equal(b2a('sarif', 'map', runId, '--task', 'T1', '--sarif', dir, '--base', 'main').code, 64, '--base needs --head');
  const noPhase = b2a('sarif', 'map', runId, '--task', 'T1', '--sarif', dir);
  assert.equal(noPhase.code, 64);
  assert.match(noPhase.stderr, /task T1 is not in plan.json: pass --phase/);
  write(path.join(root, 'bad.yaml'), 'rules: [{ cwe: CWE-1, controls: [NOPE-01], domain: appsec }]\n');
  const bad = b2a('sarif', 'map', runId, '--task', 'T1', '--phase', 'P1', '--sarif', dir);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /compliance.ruleMap bad.yaml rules\[0\]: unknown control NOPE-01/);
  assert.equal(b2a('sarif', 'fetch', runId, '--pr', 'nope').code, 64);
  assert.equal(b2a('sarif', 'fetch', runId, '--pr', 'o/r#1', '--workflow', '../x').code, 64);
});

test('a lockfile-only PR with a Trivy dependency finding: a findings file and no LLM domain reviewer (scannerOnly)', () => {
  const scope = compliance.computeScope({ plan: readFix('compliance-plan.json'), profile: readFix('compliance-profile.json') });
  const route = compliance.route(scope, readFix('compliance-plan.json'), ['package-lock.json'], {});
  assert.deepEqual([route.agents, route.scanner], [[], ['trivy']]);
  const body = sarif.mapSarif(readLogs('ci').logs.filter((l) => l.file.endsWith('trivy-fs.sarif')));
  assert.deepEqual(body.findings.map((f) => [f.tool, f.file, f.domain, f.controls]), [['trivy', 'package-lock.json', 'appsec', ['APPSEC-VULN-01', 'APPSEC-DEPS-01']]]);
  assert.deepEqual(validate('scanner-findings.schema.json', { version: 1, task: 'T1', phase: 'P1', head: null, tools: body.tools, findings: body.findings, unmapped: [], domains: body.domains, failOn: ['error'], failing: body.failing, hunks: 'h.diff' }).errors, []);
});

test('reviewer prompts: the security reviewer keeps its threat-model and judgement text; both start from the scanner findings', () => {
  const sec = fs.readFileSync(path.join(ROOT, 'agents', 'review', 'security-reviewer.md'), 'utf8');
  assert.match(sec, /- \*\*Architecture mode:\*\* write `artifacts\/threat-model\.md` using `security\.threatModel` \(default STRIDE\): assets, trust boundaries, threats per component, mitigations mapped to requirements, and residual risks\./);
  assert.match(sec, /Review authn\/authz \(including the first-admin bootstrap: it is a single atomic, one-time claim per environment that two concurrent first sign-ins cannot both win, it is audit-logged, and the last admin cannot be removed\), input validation, injection, secrets handling, logging of sensitive data, dependency licences\./);
  assert.match(sec, /Exploitable issues and policy violations are `blocking`\./);
  assert.match(sec, /Every finding is exploitable or a concrete policy violation/);
  assert.match(sec, /scanner-findings-<task>\.json/);
  assert.match(sec, /Triage false positives/);
  const comp = fs.readFileSync(path.join(ROOT, 'agents', 'review', 'compliance-reviewer.md'), 'utf8');
  assert.match(comp, /scanner-findings-<task-id>\.json/);
  assert.match(comp, /scanner-hunks-<task-id>\.diff/);
});
