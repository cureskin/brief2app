// SCF lookups: pins and attribution, the sha256-checked loader and fetch, the catalogue index, the org overlay and the
// SCF ids in the compliance scope. Uses a tiny synthetic catalogue in the shape of SCF's JSON export, never real SCF content.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpProject, cli, FIX, ROOT, write, readFix } from './helpers.mjs';
import { validate } from '../lib/util/validate.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';
import { loadDep } from '../lib/core/setup/deps.mjs';
import * as scf from '../lib/core/compliance/scf.mjs';
import * as compliance from '../lib/core/compliance/compliance.mjs';

const RELEASE = '2099.1';
const FILE = `scf-full-${RELEASE}.json`;
const map = (source, ...ids) => ({ framework: source, focal_document_identifier: source, focal_document_name: source, ids });
/** A synthetic export: made-up titles, no control text beyond a placeholder the loader must not expose. */
const CATALOGUE = {
  metadata: { schema_version: '2.0.0', version: RELEASE },
  domains: [{ identifier: 'MON', name: 'Monitoring (synthetic)' }, { identifier: 'IAC', name: 'Identity (synthetic)' }, { identifier: 'PRI', name: 'Privacy (synthetic)' }],
  controls: [
    { scf_id: 'MON-01', scf_domain_identifier: 'MON', scf_control_name: 'Synthetic logging', description: 'SYNTHETIC TEXT', mappings: [
      map('general-iso-27002-2022', '8.15'), map('general-nist-800-53-r5-2', 'AU-02', 'AU-03(01)'), map('general-aicpa-tsc-2017', 'CC7.2-POF1'),
      map('usa-federal-law-hipaa-security-rule-2013', '§ 164.312(b)'), map('apac-ind-dpdpa-2023', '8(5)'), map('emea-eu-gdpr-2016', 'Article 32.1(b)'), map('other-source', 'X-1')] },
    { scf_id: 'MON-01.1', scf_domain_identifier: 'MON', scf_control_name: 'Synthetic log review', description: 'SYNTHETIC TEXT', mappings: [map('general-aicpa-tsc-2017', 'CC7.20'), map('general-nist-800-53-r5-2', 'AU-12')] },
    { scf_id: 'IAC-06', scf_domain_identifier: 'IAC', scf_control_name: 'Synthetic roles', description: 'SYNTHETIC TEXT', mappings: [map('general-aicpa-tsc-2017', 'CC6.1'), map('emea-eu-gdpr-2016', 'Article 32.1(b)')] },
    { scf_id: 'PRI-01', scf_domain_identifier: 'PRI', scf_control_name: 'Synthetic privacy', description: 'SYNTHETIC TEXT' },
  ],
};
const BODY = Buffer.from(JSON.stringify(CATALOGUE));

/** A test manifest (B2A_SCF_MANIFEST) pinning the synthetic release, and an SCF data dir with or without the file. */
function pinned(t, { download = true, body = BODY } = {}) {
  const dir = tmpProject(t);
  const pins = path.join(dir, 'pins');
  const real = JSON.parse(fs.readFileSync(scf.MANIFEST, 'utf8'));
  write(path.join(pins, 'scf.json'), JSON.stringify({ default: RELEASE, releases: { [RELEASE]: { file: FILE, bytes: BODY.length, url: 'https://example.invalid/scf.json', sources: real.releases['2026.4'].sources } } }));
  write(path.join(pins, 'vendor', RELEASE, 'SHA256SUMS'), `${sha256(BODY)}  ${FILE}\n`);
  process.env.B2A_SCF_MANIFEST = path.join(pins, 'scf.json');
  if (download) write(path.join(process.env.B2A_SCF_DIR, RELEASE, FILE), body);
  return { dir, pins };
}

// ---------------------------------------------------------------- pins and attribution

test('pins: the spike release with its sha256, attribution file and framework sources; nothing vendored but the notices', () => {
  assert.equal(scf.defaultRelease({}), '2026.4');
  const info = scf.releaseInfo('2026.4', {});
  assert.deepEqual([info.sha256, info.bytes, info.file], ['72a3395a85ed6cada9a979a89cee82b769219f7b6e3b64ea9174865653ec2b11', 38620613, 'scf-full-2026.4.json']);
  assert.match(info.url, /^https:\/\/raw\.githubusercontent\.com\/securecontrolsframework\/securecontrolsframework\/4c95e68fd87579e7a1b39bc9498c6da7bc7dfcda\//);
  const ids = compliance.frameworkIds();
  assert.deepEqual(Object.keys(info.sources).filter((k) => !ids.includes(k)), []);
  assert.deepEqual(ids.filter((id) => !info.sources[id]).sort(), ['HITRUST', 'OWASP-ASVS', 'UK-GDPR']);
  const attribution = fs.readFileSync(info.attributionFile, 'utf8');
  for (const s of ['Creative Commons Attribution-NoDerivatives 4.0 International', scf.LICENCE_URL, 'https://securecontrolsframework.com', 'Release:** 2026.4', 'Secure Controls Framework Council, LLC']) assert.ok(attribution.includes(s), s);
  assert.deepEqual(fs.readdirSync(path.join(scf.VENDOR_DIR, '2026.4')).sort(), ['ATTRIBUTION.md', 'SHA256SUMS']);
  // The org config default is the pinned release.
  const dflt = loadDep('yaml').parse(fs.readFileSync(path.join(ROOT, 'defaults', 'org-config.default.yaml'), 'utf8'));
  assert.equal(dflt.compliance.scf.release, scf.defaultRelease({}));
  assert.throws(() => scf.releaseInfo('1999.1', {}), /SCF release 1999.1 is not pinned \(pinned: 2026.4; use one of them or off\)/);
});

test('pins: a release without its checksum line is refused; the data dir follows B2A_SCF_DIR, then the runtime data dir', (t) => {
  const { pins } = pinned(t, { download: false });
  fs.writeFileSync(path.join(pins, 'vendor', RELEASE, 'SHA256SUMS'), 'abc  other.json\n');
  assert.throws(() => scf.releaseInfo(RELEASE), /no sha256 for scf-full-2099.1.json/);
  assert.equal(scf.dataDir({ B2A_SCF_DIR: '/x', CLAUDE_PLUGIN_DATA: '/p' }), '/x');
  assert.equal(scf.dataDir({ CLAUDECODE: '1', CLAUDE_PLUGIN_DATA: '/p' }), path.join('/p', 'scf'));
  assert.equal(scf.dataDir({ B2A_RUNTIME: 'neutral', B2A_DATA_DIR: '/d' }), path.join('/d', 'scf'));
  assert.match(scf.dataDir({}), /\.brief2app[/\\]scf$/);
});

// ---------------------------------------------------------------- loading and fetching

test('load: off is inert; missing says fetch; a sha256 mismatch refuses to load; a match loads ids, titles and references only', (t) => {
  pinned(t, { download: false });
  assert.equal(scf.load({ release: 'off' }), null);
  assert.throws(() => scf.load(), (err) => err.code === 'SCF_MISSING' && /not downloaded: run "brief2app compliance scf fetch"/.test(err.message));
  assert.deepEqual(scf.loadIfPresent(), { scf: null, missing: true });
  const file = path.join(process.env.B2A_SCF_DIR, RELEASE, FILE);
  write(file, BODY.toString().replace('Synthetic roles', 'Edited roles'));
  assert.throws(() => scf.load(), /does not match the pinned sha256 .*refusing to load it/);
  assert.match(scf.loadIfPresent().error, /does not match the pinned sha256/);
  write(file, BODY);
  const cat = scf.load();
  assert.equal(scf.load(), cat, 'cached while the file is unchanged');
  assert.deepEqual([cat.release, cat.version, cat.size, cat.attribution], [RELEASE, RELEASE, 4, scf.ATTRIBUTION]);
  assert.deepEqual(cat.control('IAC-06'), { id: 'IAC-06', title: 'Synthetic roles', domain: 'IAC', mappings: [
    { source: 'general-aicpa-tsc-2017', framework: 'general-aicpa-tsc-2017', ids: ['CC6.1'] }, { source: 'emea-eu-gdpr-2016', framework: 'emea-eu-gdpr-2016', ids: ['Article 32.1(b)'] }] });
  assert.doesNotMatch(JSON.stringify([...['MON-01', 'MON-01.1', 'IAC-06', 'PRI-01'].map((id) => cat.control(id))]), /SYNTHETIC TEXT/, 'control text is never exposed');
  assert.deepEqual(cat.domainOf('MON-01.1'), { id: 'MON', name: 'Monitoring (synthetic)' });
  assert.deepEqual(cat.domainOf('PRI-99'), { id: 'PRI', name: 'Privacy (synthetic)' });
  assert.equal(cat.domainOf('ZZZ-01'), undefined);
});

test('fetchRelease: saves only a download whose sha256 matches; skips a verified file; never writes into the plugin', async (t) => {
  pinned(t, { download: false });
  const calls = [];
  const ok = async (url) => { calls.push(url); return new Response(BODY); };
  const r = await scf.fetchRelease({ fetchImpl: ok });
  assert.deepEqual([r.release, r.fetched, r.bytes, r.sha256], [RELEASE, true, BODY.length, sha256(BODY)]);
  assert.deepEqual(calls, ['https://example.invalid/scf.json']);
  assert.equal((await scf.fetchRelease({ fetchImpl: ok })).fetched, false);
  assert.equal(calls.length, 1, 'a verified file is not downloaded again');
  const dir = path.join(process.env.B2A_SCF_DIR, 'other');
  await assert.rejects(scf.fetchRelease({ dir, fetchImpl: async () => new Response('tampered') }), /downloaded file has sha256 [a-f0-9]{64}, expected .*; not saved/);
  assert.equal(fs.existsSync(path.join(dir, RELEASE, FILE)), false);
  await assert.rejects(scf.fetchRelease({ dir, fetchImpl: async () => new Response('', { status: 503 }) }), /Cannot fetch SCF 2099.1 from https:\/\/example.invalid\/scf.json: HTTP 503/);
  await assert.rejects(scf.fetchRelease({ release: 'off' }), /SCF disabled/);
  await assert.rejects(scf.fetchRelease({ dir: scf.VENDOR_DIR, fetchImpl: ok }), /refusing to write SCF data inside the plugin/);
  assert.equal(fs.existsSync(path.join(scf.VENDOR_DIR, RELEASE)), false);
});

// ---------------------------------------------------------------- catalogue lookups

test('catalogue: controls per framework from SCF mappings; clause lookups across id styles; unmapped frameworks', () => {
  const cat = scf.catalogue(CATALOGUE, { release: RELEASE, sources: JSON.parse(fs.readFileSync(scf.MANIFEST, 'utf8')).releases['2026.4'].sources });
  assert.deepEqual(cat.controlsFor('SOC2').map((c) => [c.id, c.refs]), [
    ['MON-01', [{ source: 'general-aicpa-tsc-2017', ids: ['CC7.2-POF1'] }]], ['MON-01.1', [{ source: 'general-aicpa-tsc-2017', ids: ['CC7.20'] }]], ['IAC-06', [{ source: 'general-aicpa-tsc-2017', ids: ['CC6.1'] }]]]);
  assert.equal(cat.controlsFor('HITRUST'), null);
  assert.deepEqual(cat.controlsFor('PCI-DSS'), []);
  assert.deepEqual(cat.forClause('ISO27001', 'A.8.15'), ['MON-01']);
  assert.deepEqual(cat.forClause('NIST-800-53', 'AU-2, AU-3, AU-12'), ['MON-01', 'MON-01.1']);
  assert.deepEqual(cat.forClause('SOC2', 'CC7.2'), ['MON-01'], 'CC7.2 covers CC7.2-POF1, not CC7.20');
  assert.deepEqual(cat.forClause('HIPAA', '164.312(b)'), ['MON-01']);
  assert.deepEqual(cat.forClause('DPDP', 's8(5)'), ['MON-01']);
  assert.deepEqual(cat.forClause('GDPR', 'Art.32'), ['IAC-06', 'MON-01']);
  assert.deepEqual([cat.forClause('UK-GDPR', 'Art.32'), cat.forClause('GDPR', '')], [[], []]);
  assert.deepEqual(['§ 164.312(b)', 'Article 32.1(b)', 'A.8.15', 'AU-2', '16 CFR 314.4(c)(8)', 's9(1)'].map(scf.normClause), ['164.312(b)', '32.1(b)', '8.15', 'au-02', '314.4(c)(8)', '9(1)']);
});

test('overlay: select keeps only its ids, exclude removes with the reason; the schema refuses catalogue text', () => {
  const overlay = readFix('compliance-overlay.json');
  assert.ok(validate('compliance-overlay.schema.json', overlay).valid);
  assert.deepEqual(scf.applyOverlay(['CRY-05', 'IAC-06', 'MON-03', 'NET-01'], overlay), {
    kept: ['CRY-05', 'IAC-06'],
    excluded: [{ id: 'MON-03', reason: 'org overlay: Central SIEM monitoring is run by the group security team, not per app.' }, { id: 'NET-01', reason: 'not selected by the org overlay' }],
  });
  assert.deepEqual(scf.applyOverlay(['A', 'B'], null), { kept: ['A', 'B'], excluded: [] });
  for (const bad of [
    { ...overlay, controls: { 'IAC-06': { title: 'Our roles' } } },
    { ...overlay, title: 'Edited SCF' },
    { exclude: [{ id: 'IAC-06' }] },
    { exclude: [{ id: 'IAC-06', reason: 'not needed here', description: 'rewritten control text' }] },
    { select: ['iac-6'] },
    { notes: { 'IAC-06': '' } },
  ]) assert.equal(validate('compliance-overlay.schema.json', bad).valid, false, JSON.stringify(bad));
});

// ---------------------------------------------------------------- scope, agents and lookups

const config = { compliance: { frameworks: ['ISO27001', 'DPDP'], blockOn: ['blocking'] } };

test('scope: applicable controls list the SCF ids SCF maps to their clauses, filtered by the overlay; agents cite them', () => {
  const cat = scf.catalogue(CATALOGUE, { release: RELEASE, sources: JSON.parse(fs.readFileSync(scf.MANIFEST, 'utf8')).releases['2026.4'].sources });
  const plan = readFix('compliance-plan.json');
  const profile = readFix('compliance-profile.json');
  const plain = compliance.computeScope({ plan, profile });
  assert.equal(plain.scf, undefined);
  assert.ok(plain.controls.every((c) => c.scf === undefined), 'no SCF ids without the catalogue');
  const scope = compliance.computeScope({ plan, profile, scf: cat });
  const log = scope.controls.find((c) => c.id === 'LOG-EVENTS-01');
  assert.deepEqual(log.scf, ['MON-01'], 'ISO27001 A.8.15 and DPDP s8(5) both map to MON-01');
  assert.ok(scope.controls.filter((c) => !c.applicable).every((c) => c.scf === undefined));
  assert.deepEqual(scope.scf, { release: RELEASE, attribution: scf.ATTRIBUTION, notes: {} });
  const overlay = { exclude: [{ id: 'MON-01', reason: 'monitoring is a group-level control here' }], notes: { 'MON-01': 'group SIEM', 'IAC-06': 'not in scope' } };
  const tailored = compliance.computeScope({ plan, profile, scf: cat, overlay });
  const t = tailored.controls.find((c) => c.id === 'LOG-EVENTS-01');
  assert.deepEqual([t.scf, t.scfExcluded], [[], [{ id: 'MON-01', reason: 'org overlay: monitoring is a group-level control here' }]]);
  assert.deepEqual(tailored.scf.notes, {}, 'notes only for ids still in scope');
  const noted = compliance.computeScope({ plan, profile, scf: cat, overlay: { notes: { 'MON-01': 'group SIEM' } } });
  const text = compliance.renderAgent({ domain: 'logging', scope: noted, plan, profile, config, runDir: '/r' });
  assert.match(text, /- \*\*LOG-EVENTS-01\*\* Security event logging .*\n {2}- Clauses: .*\n {2}- SCF: MON-01 \(org note: group SIEM\)\n {2}- Check:/);
  assert.match(text, /cite its id and every clause listed with it, and its SCF ids when listed\.\n\nSCF ids are references only \(SCF 2099\.1\): brief2app includes the Secure Controls Framework/);
  // A control's own SCF field adds its ids (when the catalogue has them).
  const lib = compliance.library();
  const controls = new Map(lib.controls);
  controls.set('LOG-EVENTS-01', { ...controls.get('LOG-EVENTS-01'), scf: ['IAC-06', 'ZZZ-99'] });
  const withField = compliance.computeScope({ plan, profile, scf: cat, lib: { ...lib, controls } });
  assert.deepEqual(withField.controls.find((c) => c.id === 'LOG-EVENTS-01').scf, ['IAC-06', 'MON-01']);
  assert.match(compliance.libraryErrors({ ...lib, controls: new Map([...controls].map(([k, v]) => [k, k === 'LOG-EVENTS-01' ? { ...v, scf: ['iac-6'] } : v])) }).join(), /SCF id "iac-6" must look like IAC-06/);
});

test('scfLookup: frameworks, brief2app controls and SCF ids, with the overlay; unknown ids are errors', () => {
  const cat = scf.catalogue(CATALOGUE, { release: RELEASE, sources: JSON.parse(fs.readFileSync(scf.MANIFEST, 'utf8')).releases['2026.4'].sources });
  const fw = compliance.scfLookup(cat, 'GDPR', { overlay: { exclude: [{ id: 'IAC-06', reason: 'roles are reviewed elsewhere' }] } });
  assert.deepEqual([fw.framework, fw.sources, fw.controls.map((c) => c.id), fw.excluded.map((e) => e.id)], ['GDPR', ['emea-eu-gdpr-2016'], ['MON-01'], ['IAC-06']]);
  assert.match(compliance.scfLookup(cat, 'UK-GDPR').note, /has no focal document for UK-GDPR/);
  const control = compliance.scfLookup(cat, 'LOG-EVENTS-01');
  assert.deepEqual(control.scf.map((s) => s.id), ['IAC-06', 'MON-01', 'MON-01.1']);
  assert.ok(control.scf.find((s) => s.id === 'MON-01').via.includes('ISO27001 A.8.15'));
  const id = compliance.scfLookup(cat, 'MON-01', { overlay: { select: ['IAC-06'], notes: { 'MON-01': 'n' } } });
  assert.deepEqual([id.title, id.domain.id, id.mappings.map((m) => m.framework), id.excluded[0].reason, id.note],
    ['Synthetic logging', 'MON', ['ISO27001', 'NIST-800-53', 'SOC2', 'HIPAA', 'DPDP', 'GDPR'], 'not selected by the org overlay', 'n']);
  assert.equal(compliance.scfLookup(cat, 'MON-01', { all: true }).mappings.at(-1).source, 'other-source');
  assert.match(compliance.scfLookup(cat, 'NET-99').errors[0], /NET-99 is not a control of SCF 2099.1/);
  assert.match(compliance.scfLookup(cat, 'whatever').errors[0], /neither a framework id, a brief2app control id nor an SCF id/);
});

// ---------------------------------------------------------------- runs: overlay snapshot, loadRun, CLI

test('refreshOverlay and loadRun: the overlay snapshot follows compliance.overlay; the scope gets SCF ids when downloaded', async (t) => {
  const { dir } = pinned(t);
  for (const n of ['compliance-profile.json', 'compliance-plan.json']) write(path.join(dir, 'artifacts', n), JSON.stringify(readFix(n)));
  write(path.join(dir, 'org', 'overlay.yaml'), 'version: 1\nexclude:\n  - { id: MON-01, reason: "group-level monitoring control" }\n');
  const withOverlay = { compliance: { ...config.compliance, overlay: 'org/overlay.yaml' } };
  // Configured but not read yet: gates refuse until the CLI writes the snapshot.
  assert.match(compliance.loadRun(dir, { config: withOverlay }).errors.join(), /compliance-overlay.json missing for compliance.overlay org\/overlay.yaml: run "compliance agents <run>"/);
  const r = await compliance.refreshOverlay(dir, withOverlay, { projectRoot: dir });
  assert.deepEqual(r.overlay, { version: 1, exclude: [{ id: 'MON-01', reason: 'group-level monitoring control' }] });
  const run = compliance.loadRun(dir, { config: withOverlay });
  assert.deepEqual([run.errors, run.scf], [[], { release: RELEASE, loaded: true }]);
  const log = run.scope.controls.find((c) => c.id === 'LOG-EVENTS-01');
  assert.deepEqual([log.scf, log.scfExcluded[0].id], [[], 'MON-01']);
  assert.match(compliance.loadRun(dir, { config: { compliance: { ...withOverlay.compliance, overlay: 'org/other.yaml' } } }).errors.join(), /is for org\/overlay.yaml, not compliance.overlay org\/other.yaml/);
  assert.match(compliance.loadRun(dir, { config }).errors.join(), /left from an overlay the config no longer sets/);
  // Invalid or unreadable overlays are errors; no overlay removes the snapshot.
  write(path.join(dir, 'org', 'bad.yaml'), 'select: [nope]\n');
  assert.match((await compliance.refreshOverlay(dir, { compliance: { overlay: 'org/bad.yaml' } }, { projectRoot: dir })).error, /compliance.overlay org\/bad.yaml: .*select/);
  assert.match((await compliance.refreshOverlay(dir, { compliance: { overlay: 'org/none.yaml' } }, { projectRoot: dir })).error, /Config file not found/);
  assert.deepEqual(await compliance.refreshOverlay(dir, config, { projectRoot: dir }), { overlay: null });
  assert.equal(fs.existsSync(path.join(dir, 'artifacts', 'compliance-overlay.json')), false);
  write(path.join(dir, 'artifacts', 'compliance-overlay.json'), '{');
  assert.match(compliance.loadRun(dir, { config }).errors.join(), /compliance-overlay.json: not valid JSON/);
  write(path.join(dir, 'artifacts', 'compliance-overlay.json'), JSON.stringify({ ref: 'x', overlay: { title: 'edited' } }));
  assert.match(compliance.loadRun(dir, { config }).errors.join(), /compliance-overlay.json: .*must NOT have additional properties/);
  fs.rmSync(path.join(dir, 'artifacts', 'compliance-overlay.json'));
  // off: no SCF ids, everything else works; a tampered download is a gate error.
  const off = compliance.loadRun(dir, { config: { compliance: { ...config.compliance, scf: { release: 'off' } } } });
  assert.deepEqual([off.errors, off.scf.loaded, off.scope.scf], [[], false, undefined]);
  write(path.join(process.env.B2A_SCF_DIR, RELEASE, FILE), '{}');
  assert.match(compliance.loadRun(dir, { config }).errors.join(), /^SCF: SCF 2099.1: .* does not match the pinned sha256/);
  fs.rmSync(path.join(process.env.B2A_SCF_DIR, RELEASE, FILE));
  assert.deepEqual(compliance.loadRun(dir, { config }).scf, { release: RELEASE, loaded: false, missing: 'not downloaded: run "compliance scf fetch"' });
});

test('CLI: compliance scf lookup and fetch; off says SCF disabled; check reads the overlay into the run', (t) => {
  const { dir } = pinned(t);
  const b2a = (...a) => cli(dir, a);
  const off = b2a('compliance', 'scf', 'lookup', 'GDPR', '--release', 'off');
  assert.deepEqual([off.code, off.json.note], [0, 'SCF disabled (compliance.scf.release: off)']);
  assert.equal(b2a('compliance', 'scf', 'fetch', '--release', 'off').json.disabled, true);
  const look = b2a('compliance', 'scf', 'lookup', 'MON-01');
  assert.equal(look.code, 0, look.stderr);
  assert.deepEqual([look.json.release, look.json.title, look.json.attribution], [RELEASE, 'Synthetic logging', scf.ATTRIBUTION]);
  assert.equal(b2a('compliance', 'scf', 'fetch').json.fetched, false, 'already downloaded and verified');
  assert.equal(b2a('compliance', 'scf', 'lookup', 'NET-99').code, 1);
  assert.equal(b2a('compliance', 'scf', 'lookup').code, 64);
  assert.equal(b2a('compliance', 'scf', 'bogus').code, 64);
  fs.rmSync(path.join(process.env.B2A_SCF_DIR, RELEASE, FILE));
  const missing = b2a('compliance', 'scf', 'lookup', 'GDPR');
  assert.deepEqual([missing.code, missing.json.errors], [1, ['SCF 2099.1 is not downloaded: run "brief2app compliance scf fetch"']]);

  // A run whose org config sets an overlay: compliance check writes the snapshot; lookups with --run apply it.
  write(path.join(dir, 'BODY'), BODY);
  fs.copyFileSync(path.join(dir, 'BODY'), path.join(process.env.B2A_SCF_DIR, RELEASE, FILE));
  write(path.join(dir, 'org', 'overlay.yaml'), 'version: 1\nselect: [IAC-06]\n');
  write(path.join(dir, '.brief2app', 'org-config.yaml'), `schemaVersion: 1\ncompliance: { frameworks: [ISO27001, DPDP], overlay: org/overlay.yaml, scf: { release: "${RELEASE}" } }\n`);
  const init = b2a('init-run', '--brief', path.join(FIX, 'brief.md'));
  assert.equal(init.code, 0, init.stderr);
  const R = path.join(dir, '.brief2app', 'runs', init.json.runId);
  for (const n of ['compliance-profile.json', 'compliance-plan.json']) write(path.join(R, 'artifacts', n), JSON.stringify(readFix(n)));
  const check = b2a('compliance', 'check', init.json.runId);
  assert.equal(check.code, 0, check.stdout);
  assert.deepEqual(check.json.scf, { release: RELEASE, loaded: true });
  assert.equal(JSON.parse(fs.readFileSync(path.join(R, 'artifacts', 'compliance-overlay.json'), 'utf8')).ref, 'org/overlay.yaml');
  const tailored = b2a('compliance', 'scf', 'lookup', 'SOC2', '--run', init.json.runId);
  assert.deepEqual([tailored.json.controls.map((c) => c.id), tailored.json.excluded.map((e) => e.id)], [['IAC-06'], ['MON-01', 'MON-01.1']]);
  write(path.join(dir, 'org', 'overlay.yaml'), 'select: [bad]\n');
  const bad = b2a('compliance', 'agents', init.json.runId);
  assert.deepEqual([bad.code, bad.json.valid], [1, false]);
  assert.match(bad.json.errors[0], /compliance.overlay org\/overlay.yaml: /);
});
