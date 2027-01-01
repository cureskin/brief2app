import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FIX } from './helpers.mjs';
import { normalizeSnapshot } from '../lib/pr-query.mjs';
import { prWatchConfig, digestPr, digestLines } from '../lib/pr-digest.mjs';
import { proofConfig, commentMarker } from '../lib/proof.mjs';
import { pollOnce } from '../lib/pr-watch.mjs';
import { validate } from '../lib/validate.mjs';

const HEAD = '1111111111111111111111111111111111111111';
const KEY = 'example-org/api#7';
const cfg = prWatchConfig({ selfLogin: 'run-agent' });
const gql = (name) => JSON.parse(fs.readFileSync(path.join(FIX, 'graphql', name), 'utf8'));
const snap = (name, mutate) => {
  const node = structuredClone(gql(name).data.repository.pullRequest);
  if (mutate) mutate(node);
  return normalizeSnapshot(node);
};
const digest = (s, proof) => digestPr(KEY, s, cfg, { sonarExpected: true, proof });
const withProof = (remote, o = {}) => ({ cfg: proofConfig(o), remote });

test('with proof for the head the PR still merges and the evidence names the report', () => {
  const e = digest(snap('open-green.json'), withProof({ status: 'present' }));
  assert.equal(e.verdict, 'MERGE');
  assert.equal(e.reasons.at(-1), 'proof: verification-report for 1111111');
});

test('a run without proof config, or proof.required false, is never held back', () => {
  assert.equal(digest(snap('open-green.json')).verdict, 'MERGE');
  assert.equal(digest(snap('open-green.json'), { cfg: proofConfig(undefined), remote: null }).verdict, 'MERGE');
  assert.equal(digest(snap('open-green.json'), withProof({ status: 'missing' }, { required: false })).verdict, 'MERGE');
});

test('missing proof on a finished PR is ROUTE to the developer, never MERGE', () => {
  const e = digest(snap('open-green.json'), withProof({ status: 'missing' }));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['proof: missing for this head']);
  assert.deepEqual(e.items.map((i) => [i.kind, i.rule]), [['proof', 'proof-missing']]);
  assert.match(e.items[0].title, /no verification-report for the head 1111111/);
  assert.ok(digestLines({ prs: [e], nextMerge: [] }).some((l) => /^proof example-org\/api#7 - - "no verification-report/.test(l) && /rule=proof-missing/.test(l)));
});

test('stale proof (published for an older head) is ROUTE with the old and new head', () => {
  const e = digest(snap('open-green.json'), withProof({ status: 'stale', publishedFor: '2222222222222222222222222222222222222222' }));
  assert.equal(e.verdict, 'ROUTE');
  assert.deepEqual(e.reasons, ['proof: stale for this head']);
  assert.match(e.items[0].title, /is for 2222222, the head is 1111111/);
});

test('proof is asked for only once the checks are in: a running check is WAIT, not ROUTE', () => {
  const e = digest(snap('sonar-pending.json'), withProof({ status: 'missing' }));
  assert.equal(e.verdict, 'WAIT');
  assert.match(e.reasons[0], /findings so far: 1/);
});

test('proof that could not be read yet waits; never routes and never merges', () => {
  for (const remote of [null, { status: 'unknown', reason: 'i/o timeout' }]) {
    const e = digest(snap('open-green.json'), withProof(remote));
    assert.equal(e.verdict, 'WAIT');
    assert.match(e.reasons[0], /^proof: (not checked yet|could not be read \(i\/o timeout\))$/);
  }
});

test('artifacts unavailable: comment routes to a PR comment, a marked comment satisfies it, block waits for the human, skip merges', () => {
  const off = { status: 'unavailable', kind: 'preview-off', reason: 'HTTP 404' };
  const comment = digest(snap('open-green.json'), withProof(off));
  assert.deepEqual([comment.verdict, comment.items[0].rule, comment.reasons[0]], ['ROUTE', 'proof-comment', 'proof: artifacts unavailable, comment needed']);
  const marked = snap('open-green.json', (n) => { n.comments.nodes.push({ databaseId: 990, author: { login: 'run-agent' }, body: `${commentMarker(HEAD)}\nreport` }); });
  const ok = digest(marked, withProof(off));
  assert.equal(ok.verdict, 'MERGE');
  assert.match(ok.reasons.at(-1), /posted as a PR comment for 1111111/);
  const block = digest(snap('open-green.json'), withProof(off, { whenUnavailable: 'block' }));
  assert.deepEqual([block.verdict, /for the human/.test(block.reasons[0])], ['WAIT', true]);
  assert.equal(digest(snap('open-green.json'), withProof(off, { whenUnavailable: 'skip' })).verdict, 'MERGE');
});

test('proof is not asked of a merged PR, and the digest still validates against its schema', () => {
  const merged = digest(snap('merged.json'), withProof({ status: 'missing' }));
  assert.equal(merged.verdict, 'MERGED');
  const e = digest(snap('open-green.json'), withProof({ status: 'missing' }));
  const r = validate('pr-digest.schema.json', { generatedAt: '2026-12-31T00:00:00Z', prs: [e], nextMerge: [] });
  assert.deepEqual(r.errors, []);
});

/** Fake gh for pollOnce: the GraphQL response of one PR and a scripted artifact list. */
function fakeGh(world) {
  const calls = [];
  const fn = (args) => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'graphql') return JSON.stringify(gql('open-green.json'));
    if (args[0] === 'pr-artifact' && args[1] === 'list') {
      assert.deepEqual(args.slice(2), ['7', '--repo', 'example-org/api', '--commit', 'all', '--json', 'number,name,commitOid,updatedAt']);
      if (world.fail) throw Object.assign(new Error('x'), { stderr: world.fail });
      return JSON.stringify(world.list);
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  fn.calls = calls;
  return fn;
}
const tmpRun = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-proofwatch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'artifacts'));
  fs.writeFileSync(path.join(dir, 'artifacts', 'pr-tracker.json'), JSON.stringify({ prs: { [KEY]: { state: 'open' } } }));
  return dir;
};
const verdict = (poll) => poll.digest.prs[0].verdict;
const artifactCalls = (gh) => gh.calls.filter((c) => c[0] === 'pr-artifact').length;

test('pollOnce reads the artifact list only when proof is required, and routes a PR without a report for its head', async (t) => {
  const dir = tmpRun(t);
  const world = { list: [] };
  const gh = fakeGh(world);
  const off = await pollOnce({ runDir: dir, gh, config: { prWatch: { selfLogin: 'run-agent' } } });
  assert.deepEqual([verdict(off), artifactCalls(gh)], ['MERGE', 0]);
  const config = { prWatch: { selfLogin: 'run-agent' }, proof: {} };
  const missing = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual([verdict(missing), artifactCalls(gh)], ['ROUTE', 1]);
  world.list = [{ number: 3, name: 'verification-report', commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }];
  const present = await pollOnce({ runDir: dir, gh, config });
  assert.equal(verdict(present), 'MERGE');
  assert.match(present.digest.prs[0].reasons.at(-1), /^proof: verification-report/);
  const again = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual([verdict(again), artifactCalls(gh)], ['MERGE', 2], 'a present report for the same head is not read again');
});

test('pollOnce: a stale report, a disabled preview and a failing read each give their own verdict', async (t) => {
  const dir = tmpRun(t);
  const world = { list: [{ number: 3, name: 'verification-report', commitOid: '2'.repeat(40), updatedAt: '2026-12-30T10:00:00Z' }] };
  const gh = fakeGh(world);
  const config = { prWatch: { selfLogin: 'run-agent' }, proof: {} };
  const stale = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual([verdict(stale), stale.digest.prs[0].reasons], ['ROUTE', ['proof: stale for this head']]);
  world.fail = 'HTTP 404: Not Found';
  const off = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual([verdict(off), off.digest.prs[0].reasons], ['ROUTE', ['proof: artifacts unavailable, comment needed']]);
  const block = await pollOnce({ runDir: dir, gh, config: { ...config, proof: { whenUnavailable: 'block' } } });
  assert.equal(verdict(block), 'WAIT');
  world.fail = 'i/o timeout';
  const unknown = await pollOnce({ runDir: dir, gh, config });
  assert.deepEqual([verdict(unknown), unknown.digest.prs[0].reasons], ['WAIT', ['proof: could not be read (i/o timeout)']]);
});

// ---- the human sign-off of the proof (proof.humanApproval, human decision 2027-01-01)
const signOff = { humanApproval: { required: true } };
const labelled = (at, { actor = 'reviewer-human', label = 'proof-approved', committedDate = '2027-01-01T08:00:00Z' } = {}) => snap('open-green.json', (n) => {
  n.labels.nodes.push({ name: label });
  n.timelineItems = { nodes: [{ createdAt: at, label: { name: label }, actor: { __typename: actor.endsWith('[bot]') ? 'Bot' : 'User', login: actor.replace(/\[bot\]$/, '') } }] };
  n.commits.nodes[0].commit.committedDate = committedDate;
});
const published = (at) => withProof({ status: 'present', publishedAt: at }, signOff);

test('sign-off off by default: an org without proof.humanApproval merges on the proof alone', () => {
  const e = digest(snap('open-green.json'), withProof({ status: 'present', publishedAt: '2027-01-01T09:00:00Z' }));
  assert.equal(e.verdict, 'MERGE');
  assert.equal(e.proofApproval, undefined);
});

test('sign-off required, no label: WAIT for the human, never MERGE, with a HUMAN line', () => {
  const e = digest(snap('open-green.json'), published('2027-01-01T09:00:00Z'));
  assert.deepEqual([e.verdict, e.reasons], ['WAIT', ['for the human: review the proof for 1111111 and add the proof-approved label']]);
  assert.deepEqual(e.proofApproval, { label: 'proof-approved', reason: e.reasons[0] });
  assert.ok(digestLines({ prs: [e], nextMerge: [] }).includes(`HUMAN ${KEY} ${e.reasons[0]}`));
  assert.deepEqual(validate('pr-digest.schema.json', { generatedAt: '2027-01-01T00:00:00Z', prs: [e], nextMerge: [] }).errors, []);
});

test('sign-off: a label added before the head\'s proof was published does not count', () => {
  const e = digest(labelled('2027-01-01T08:30:00Z'), published('2027-01-01T09:00:00Z'));
  assert.equal(e.verdict, 'WAIT');
  assert.match(e.reasons[0], /add the proof-approved label again \(it was added before the proof for 1111111\)/);
});

test('sign-off: a label added after the head\'s proof counts and is named in the merge evidence', () => {
  const e = digest(labelled('2027-01-01T09:30:00Z'), published('2027-01-01T09:00:00Z'));
  assert.equal(e.verdict, 'MERGE');
  assert.deepEqual(e.reasons.slice(-2), ['proof: verification-report for 1111111', 'proof approved: proof-approved by reviewer-human for 1111111']);
  assert.equal(e.proofApproval, undefined);
});

test('sign-off: when the head moves, the old label no longer counts', () => {
  // the new head's proof is not published yet: the proof item routes, the label is not consulted
  const stale = digest(labelled('2027-01-01T09:30:00Z'), withProof({ status: 'stale', publishedFor: '2'.repeat(40) }, signOff));
  assert.deepEqual([stale.verdict, stale.items[0].rule, stale.proofApproval], ['ROUTE', 'proof-stale', undefined]);
  // the new head's proof is published after the label was added: the human signs off again
  assert.equal(digest(labelled('2027-01-01T09:30:00Z'), published('2027-01-01T10:00:00Z')).verdict, 'WAIT');
  // a proof time the list did not give: the head commit's time still binds the label
  const noTime = digest(labelled('2027-01-01T09:30:00Z', { committedDate: '2027-01-01T09:45:00Z' }), withProof({ status: 'present' }, signOff));
  assert.match(noTime.reasons[0], /again \(it was added before the proof/);
});

test('sign-off: a bot or the run\'s own account adding the label is not a human sign-off; a custom label is read', () => {
  assert.match(digest(labelled('2027-01-01T09:30:00Z', { actor: 'github-actions[bot]' }), published('2027-01-01T09:00:00Z')).reasons[0], /added by github-actions\[bot\], not by a human/);
  assert.match(digest(labelled('2027-01-01T09:30:00Z', { actor: 'run-agent' }), published('2027-01-01T09:00:00Z')).reasons[0], /added by run-agent/);
  const custom = withProof({ status: 'present', publishedAt: '2027-01-01T09:00:00Z' }, { humanApproval: { required: true, label: 'qa-ok' } });
  assert.equal(digest(labelled('2027-01-01T09:30:00Z', { label: 'qa-ok' }), custom).verdict, 'MERGE');
  assert.match(digest(labelled('2027-01-01T09:30:00Z'), custom).reasons[0], /add the qa-ok label$/);
});

test('sign-off with the comment fallback: the marked comment\'s time binds the label', () => {
  const off = { status: 'unavailable', kind: 'preview-off', reason: 'HTTP 404' };
  const withComment = (labelAt) => {
    const s = labelled(labelAt);
    s.comments.push({ id: 990, author: 'run-agent', body: `${commentMarker(HEAD)}\nreport`, createdAt: '2027-01-01T09:00:00Z' });
    return s;
  };
  assert.equal(digest(withComment('2027-01-01T09:30:00Z'), withProof(off, signOff)).verdict, 'MERGE');
  assert.equal(digest(withComment('2027-01-01T08:30:00Z'), withProof(off, signOff)).verdict, 'WAIT');
});

test('the snapshot keeps labeled events, the head commit time and comment times', () => {
  const s = labelled('2027-01-01T09:30:00Z', { actor: 'labeler[bot]' });
  assert.deepEqual(s.labelEvents, [{ label: 'proof-approved', at: '2027-01-01T09:30:00Z', actor: 'labeler[bot]' }]);
  assert.equal(s.headCommittedAt, '2027-01-01T08:00:00Z');
  assert.ok(s.comments.every((c) => 'createdAt' in c));
});
