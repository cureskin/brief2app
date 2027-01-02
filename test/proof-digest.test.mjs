import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FIX } from './helpers.mjs';
import { normalizeSnapshot } from '../lib/core/delivery/pr-query.mjs';
import { prWatchConfig, digestPr, digestLines } from '../lib/core/delivery/pr-digest.mjs';
import { proofConfig, commentMarker } from '../lib/core/proof/proof.mjs';
import { pollOnce } from '../lib/core/delivery/pr-watch.mjs';
import { validate } from '../lib/util/validate.mjs';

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

test('a proof with problems is present but not clean: the merge evidence and the wait for approval both say so', () => {
  const remote = { status: 'present', problems: ['the test passes on the base too'] };
  const e = digest(snap('open-green.json'), withProof(remote));
  assert.equal(e.verdict, 'MERGE');
  assert.match(e.reasons.at(-1), /^proof: verification-report for 1111111, not clean: 1 problem\(s\)/);
  const waiting = digest(snap('open-green.json', (n) => { n.reviewDecision = 'REVIEW_REQUIRED'; n.latestReviews.nodes = []; }), withProof(remote));
  assert.equal(waiting.verdict, 'WAIT');
  assert.match(waiting.reasons[1], /not clean/);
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
    if (args[0] === 'api' && /compare/.test(args[1])) return JSON.stringify(world.compare);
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

test('pollOnce: problems recorded for the head show in the digest and clear on a clean republish', async (t) => {
  const dir = tmpRun(t);
  const gh = fakeGh({ list: [{ number: 3, name: 'verification-report', commitOid: HEAD, updatedAt: '2026-12-31T10:00:00Z' }] });
  const config = { prWatch: { selfLogin: 'run-agent' }, proof: {} };
  const record = (o) => fs.writeFileSync(path.join(dir, 'artifacts', 'proof-records.json'), JSON.stringify({ prs: { [KEY]: { name: 'verification-report', headSha: HEAD, mode: 'artifact', ...o } } }));
  record({ problems: ['x'] });
  assert.match((await pollOnce({ runDir: dir, gh, config })).digest.prs[0].reasons.at(-1), /not clean: 1 problem/);
  record({});
  assert.equal((await pollOnce({ runDir: dir, gh, config })).digest.prs[0].reasons.at(-1), 'proof: verification-report for 1111111');
});

test('pollOnce: a report of an earlier head merges after unrelated commits and routes after proven ones change', async (t) => {
  const old = '2'.repeat(40);
  const world = { list: [{ number: 3, name: 'verification-report', commitOid: old, updatedAt: '2026-12-30T10:00:00Z' }] };
  const config = { prWatch: { selfLogin: 'run-agent' }, proof: {} };
  const poll = async (files) => {
    const dir = tmpRun(t);
    fs.writeFileSync(path.join(dir, 'artifacts', 'proof-records.json'), JSON.stringify({ prs: { [KEY]: { name: 'verification-report', headSha: old, files: ['src/a.ts'] } } }));
    world.compare = { status: 'ahead', commits: [{ sha: HEAD }], files: files.map((filename) => ({ filename })) };
    const gh = fakeGh(world);
    const first = (await pollOnce({ runDir: dir, gh, config })).digest.prs[0];
    return { first, dir, gh };
  };
  const kept = await poll(['README.md']);
  assert.equal(kept.first.verdict, 'MERGE');
  assert.match(kept.first.reasons.at(-1), /for 2222222, still valid at 1111111/);
  await pollOnce({ runDir: kept.dir, gh: kept.gh, config });
  assert.equal(artifactCalls(kept.gh), 1, 'kept while the head and the record stay');
  const changed = await poll(['src/a.ts']);
  assert.deepEqual([changed.first.verdict, changed.first.items[0].rule], ['ROUTE', 'proof-stale']);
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
