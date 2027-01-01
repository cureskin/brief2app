import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ARTIFACT_NAME, PROOF_DEFAULTS, proofConfig, classifyGhError, remoteStatus, commentMarker, hasCommentProof, proofDecision, enableProof,
} from '../lib/proof.mjs';

const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const cfg = proofConfig({});
const err = (stderr) => Object.assign(new Error('gh failed'), { stderr });
const listing = (rows) => async (args) => {
  assert.deepEqual(args.slice(0, 2), ['pr-artifact', 'list']);
  assert.deepEqual(args.slice(2), ['7', '--repo', 'o/api', '--commit', 'all', '--json', 'number,name,commitOid,updatedAt']);
  return JSON.stringify(rows);
};
const remote = (gh) => remoteStatus({ gh, repo: 'o/api', number: 7, head: HEAD });

test('proofConfig: defaults, a partial org config, and a run without proof is not required', () => {
  const d = proofConfig({});
  assert.deepEqual([d.required, d.artifactName, d.whenUnavailable, d.legacy], [true, ARTIFACT_NAME, 'comment', false]);
  assert.deepEqual(d.types.ui, { minAttachments: 1, extraSections: [] });
  assert.equal(d.types.api.minRequests, 1);
  const c = proofConfig({ required: false, whenUnavailable: 'block', types: { ui: { minAttachments: 3 } } });
  assert.deepEqual([c.required, c.whenUnavailable, c.types.ui.minAttachments, c.types.api.minRequests], [false, 'block', 3, 1]);
  for (const none of [undefined, null, 'x']) {
    const legacy = proofConfig(none);
    assert.deepEqual([legacy.required, legacy.legacy], [false, true]);
  }
  assert.ok(Object.isFrozen(PROOF_DEFAULTS));
});

test('classifyGhError tells a missing extension, a disabled preview and any other failure apart', () => {
  assert.equal(classifyGhError(err('unknown command "pr-artifact" for "gh"')).kind, 'extension-missing');
  assert.equal(classifyGhError(err('gh: HTTP 404: Not Found')).kind, 'preview-off');
  assert.equal(classifyGhError(err('HTTP 403: Resource not accessible by integration')).kind, 'preview-off');
  assert.equal(classifyGhError(err('Pull request artifacts feature preview is not enabled')).kind, 'preview-off');
  const other = classifyGhError(err('dial tcp: i/o timeout\nmore'));
  assert.deepEqual([other.kind, other.reason], ['error', 'dial tcp: i/o timeout']);
  assert.equal(classifyGhError(new Error('boom')).reason, 'boom');
});

test('remoteStatus: present, stale, missing and the newest version of the name', async () => {
  assert.deepEqual(await remote(listing([{ number: 4, name: ARTIFACT_NAME, commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }])), { status: 'present', number: 4, publishedAt: '2026-12-31T10:00:00Z' });
  const stale = await remote(listing([{ number: 4, name: ARTIFACT_NAME, commitOid: OLD, updatedAt: '2026-12-30T10:00:00Z' }, { number: 5, name: ARTIFACT_NAME, commitOid: 'c'.repeat(40), updatedAt: '2026-12-30T11:00:00Z' }]));
  assert.deepEqual([stale.status, stale.publishedFor, stale.number], ['stale', 'c'.repeat(40), 5]);
  assert.equal((await remote(listing([{ number: 1, name: 'coverage', commitOid: HEAD }]))).status, 'missing');
  assert.equal((await remote(listing([]))).status, 'missing');
  assert.equal((await remote(async () => '')).status, 'missing');
  assert.equal((await remote(listing([{ number: 4, name: ARTIFACT_NAME, commitOid: HEAD.toUpperCase() }]))).status, 'present');
  assert.equal((await remote(listing([{ number: 4, name: ARTIFACT_NAME, commitOid: null }]))).status, 'stale');
});

test('remoteStatus: gh failures become unavailable (with the kind) or unknown', async () => {
  const fail = (stderr) => async () => { throw err(stderr); };
  assert.deepEqual(await remote(fail('unknown command "pr-artifact" for "gh"')), { status: 'unavailable', kind: 'extension-missing', reason: 'unknown command "pr-artifact" for "gh"' });
  assert.equal((await remote(fail('HTTP 404: Not Found'))).kind, 'preview-off');
  assert.deepEqual(await remote(fail('i/o timeout')), { status: 'unknown', reason: 'i/o timeout' });
  assert.equal((await remote(async () => 'not json')).status, 'unknown');
  assert.equal((await remote(async () => '{}')).status, 'unknown');
  assert.equal((await remote(async () => { throw new Error('boom'); })).status, 'unknown');
});

test('the comment marker is the first line of the fallback comment and is read from the PR comments', () => {
  assert.equal(commentMarker(HEAD), `<!-- brief2app-proof head=${HEAD} name=verification-report -->`);
  assert.ok(hasCommentProof([{ body: `\n${commentMarker(HEAD)}\nreport` }], HEAD));
  assert.ok(!hasCommentProof([{ body: `${commentMarker(OLD)}\nreport` }], HEAD));
  assert.ok(!hasCommentProof([{ body: `see ${commentMarker(HEAD)}` }], HEAD), 'only as the first line');
  assert.ok(!hasCommentProof(undefined, HEAD));
});

test('proofDecision: present is ok, missing and stale route to the developer', () => {
  const d = (remote, o = {}) => proofDecision({ cfg, remote, head: HEAD, comments: [], ...o });
  assert.deepEqual(d({ status: 'present' }), { state: 'ok', reason: 'proof: verification-report for aaaaaaa' });
  assert.deepEqual([d({ status: 'missing' }).state, d({ status: 'missing' }).rule], ['route', 'proof-missing']);
  const stale = d({ status: 'stale', publishedFor: OLD });
  assert.deepEqual([stale.state, stale.rule], ['route', 'proof-stale']);
  assert.match(stale.reason, /is for bbbbbbb, the head is aaaaaaa/);
  assert.match(d({ status: 'stale', publishedFor: null }).reason, /another commit/);
  assert.equal(proofDecision({ cfg: proofConfig({ required: false }), remote: { status: 'missing' }, head: HEAD }).state, 'off');
  assert.equal(proofDecision({ cfg: proofConfig(undefined), head: HEAD }).state, 'off');
});

test('proofDecision: an unread list waits, never routes', () => {
  assert.match(proofDecision({ cfg, head: HEAD }).reason, /not checked yet/);
  const u = proofDecision({ cfg, remote: { status: 'unknown', reason: 'i/o timeout' }, head: HEAD });
  assert.deepEqual([u.state, u.rule], ['wait', undefined]);
  assert.match(u.reason, /could not be read \(i\/o timeout\)/);
});

test('proofDecision: unavailable artifacts follow whenUnavailable', () => {
  const off = { status: 'unavailable', kind: 'preview-off', reason: 'HTTP 404' };
  const none = (c) => proofDecision({ cfg: proofConfig({ whenUnavailable: c }), remote: off, head: HEAD, comments: [] });
  const route = none('comment');
  assert.deepEqual([route.state, route.rule], ['route', 'proof-comment']);
  assert.match(route.reason, /feature preview is not enabled/);
  const block = none('block');
  assert.deepEqual([block.state, block.rule], ['wait', undefined]);
  assert.match(block.reason, /for the human/);
  assert.match(none('skip').reason, /skipped, artifacts unavailable/);
  assert.equal(none('skip').state, 'ok');
  const commented = proofDecision({ cfg, remote: { status: 'unavailable', kind: 'extension-missing', reason: 'x' }, head: HEAD, comments: [{ body: commentMarker(HEAD) }] });
  assert.equal(commented.state, 'ok');
  assert.match(commented.reason, /posted as a PR comment for aaaaaaa/);
  assert.equal(proofDecision({ cfg: proofConfig({ whenUnavailable: 'block' }), remote: off, head: HEAD, comments: [{ body: commentMarker(HEAD) }] }).state, 'ok');
  assert.equal(proofDecision({ cfg, remote: { status: 'missing' }, head: HEAD, comments: [{ body: commentMarker(HEAD) }] }).state, 'route', 'a comment never replaces an artifact that can be published');
});

test('enableProof: adds proof to a legacy run, keeps an existing proof block, never turns anything off', () => {
  const legacy = { config: { merge: {} }, provenance: { merge: 'org' } };
  const on = enableProof(legacy, { at: '2027-01-01T00:00:00Z' });
  assert.deepEqual([on.changed, on.effective.config.proof, on.effective.provenance.proof], [true, { required: true }, 'proof enable 2027-01-01T00:00:00Z (the run began before proof existed)']);
  assert.equal(legacy.config.proof, undefined, 'the input is not changed');
  assert.equal(proofConfig(on.effective.config.proof).required, true);
  const off = { config: { proof: { required: false } }, provenance: {} };
  assert.deepEqual(enableProof(off), { effective: off, changed: false }, 'an org that turned proof off stays off');
  const signOff = enableProof(off, { humanApproval: true, at: 'T' });
  assert.deepEqual(signOff.effective.config.proof, { required: false, humanApproval: { required: true } });
  assert.match(signOff.effective.provenance.proof, /humanApproval.required turned on/);
});

test('proofConfig: humanApproval is off by default with the proof-approved label and the comment on', () => {
  assert.deepEqual(proofConfig({}).humanApproval, { required: false, label: 'proof-approved', comment: true });
  assert.deepEqual(proofConfig(undefined).humanApproval.required, false);
  assert.deepEqual(proofConfig({ humanApproval: { required: true, label: 'qa-ok' } }).humanApproval, { required: true, label: 'qa-ok', comment: true });
});
