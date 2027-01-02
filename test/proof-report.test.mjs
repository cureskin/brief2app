import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proofConfig } from '../lib/core/proof/proof.mjs';
import {
  HEAD_PLACEHOLDER, beforeAfterParts, classifyFiles, missingTypes, reportTemplate, parseReport, imageRefs, replaceImages, validateReport, validateAttachments, scrubText,
} from '../lib/core/proof/proof-report.mjs';

const HEAD = 'a'.repeat(40);
const cfg = proofConfig({});
const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-proof-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const UI = `# Verification report

Head SHA: ${HEAD}
Change type: ui
Data: local

## Commands run

- \`npx playwright test login.spec.ts\`: the login screens

## Results

Passed: 12
Failed: 0

## Screenshots

### Login, empty (after)

![Login form, empty, after the change](./login-after.png)

## Differences from the mocks

- The real API returns the hint text from the tenant settings; the fixture hard-codes it.
- Sign-in takes a second redirect on the real backend (unconfirmed).

## Before and after

Setup: UI 9f8e7d6 -> 1a2b3c4 with VITE_DATA_SOURCE=api; example-org/api at 4d5e6f7 from main, local MongoDB and Redis on 4017/4018, sign-in by its e2e fake OAuth server, users seeded through the API; app on 3017, API on 4016

### Login, empty

Test: \`npx playwright test login.spec.ts -g "empty"\` at 1a2b3c4 (base 9f8e7d6)

Before (base 9f8e7d6, exit 1, 4.1 s):

![Before: login form without the password hint](./login-before.png)

After (head 1a2b3c4, exit 0, 3.9 s):

![After: login form, empty, with the password hint](./login-after.png)
`;
const API = `# Verification report

Head SHA: ${HEAD}
Change type: api
Data: fixture

## Commands run

1. \`npm run test:e2e -- orders\`

## Results

Passed: 8
Failed: 0

## Tests

- orders.e2e: create then read: passed

## Before and after

### POST /orders keeps the note

Test: \`npx jest test/orders.e2e.test.ts -t "keeps the note"\` at 1a2b3c4 (base 9f8e7d6)

Before (base 9f8e7d6, exit 1, 2.0 s):

\`\`\`
## not a heading, inside a fence
FAIL test/orders.e2e.test.ts
  x POST /orders keeps the note: expected 201, received 400
\`\`\`

After (head 1a2b3c4, exit 0, 1.8 s):

\`\`\`
PASS test/orders.e2e.test.ts
  v POST /orders keeps the note
\`\`\`
`;
const CI = `# Verification report

Head SHA: ${HEAD}
Change type: ci
Data: none

## Commands run

- \`npx eslint .\`

## Results

Passed: 1
Failed: 0

## Output

\`\`\`
eslint: 0 problems
\`\`\`

## Why no screenshot or flow applies

Only the workflow file changed; no screen or endpoint is touched.

## Before and after

### \`npx eslint .\`

Test: \`npx eslint .\` at 1a2b3c4 (base 9f8e7d6)

Before (base):

\`\`\`
eslint: 3 problems
\`\`\`

After (head):

\`\`\`
eslint: 0 problems
\`\`\`
`;
const SCRIPT = `# Verification report

Head SHA: ${HEAD}
Change type: script
Data: test

## Commands run

- \`npx jest scripts/db\`: the index maintenance script

## Results

Passed: 6
Failed: 0

## Run transcript

\`\`\`
$ npx jest scripts/db
PASS scripts/db/db-indexes.test.ts
Tests: 6 passed, 6 total
\`\`\`

## Before and after

### \`npm run db:indexes -- --dry-run\`

Test: \`npx jest scripts/db -t "dry run"\` at 1a2b3c4 (base 9f8e7d6)

Before (base):

\`\`\`
unknown option --dry-run
\`\`\`

After (head):

\`\`\`
would create 2 indexes, drop 0
\`\`\`
`;
const ok = (text, types, extra = {}) => validateReport(text, { types, head: HEAD, cfg, reportDir: '/r', attachments: ['/r/login-after.png', '/r/login-before.png'], ...extra });

test('a ui, api, ci and script report that follows the template passes', () => {
  assert.deepEqual(ok(UI, ['ui']).errors, []);
  assert.deepEqual(ok(API, ['api']).errors, []);
  assert.deepEqual(ok(CI, ['ci']).errors, []);
  assert.deepEqual(ok(SCRIPT, ['script']).errors, []);
  const r = ok(UI, ['ui']);
  assert.deepEqual([r.counts, r.images], [{ passed: 12, failed: 0 }, 3]);
});

test('the template of every type: placeholders to fill, and a Before and after that proof publish renders', () => {
  const t = reportTemplate(['ui', 'api', 'ci', 'script']);
  assert.match(t, /Head SHA: \{\{HEAD_SHA\}\}/);
  assert.match(t, /Data: local/, 'a ui report runs on the real backend with local records');
  assert.match(reportTemplate(['api']), /Data: test/);
  assert.match(t, /## Differences from the mocks\n\n<!--[^\n]*unconfirmed[^\n]*-->\n- <one line>/);
  assert.match(t, /Setup: UI [0-9a-f]{7} -> [0-9a-f]{7} with VITE_DATA_SOURCE=api;[^\n]*\n[^\n]*fault injected in the browser/);
  const unfilled = validateReport(t.split(HEAD_PLACEHOLDER).join(HEAD), { types: ['api', 'ci', 'script', 'ui'], head: HEAD, cfg, reportDir: '/r', attachments: [] });
  assert.ok(unfilled.errors.some((e) => /template placeholders/.test(e)));
  assert.doesNotMatch(t, /## Flow proof|## Screenshots|POST \//, 'no request lines and no hand-placed screenshots');
  assert.match(t, /## Before and after\n\n<!-- proof publish renders this section from b2a proof capture/);
  const script = reportTemplate(['script']);
  assert.match(script, /Change type: script\n[\s\S]*## Commands run[\s\S]*## Results[\s\S]*## Run transcript\n\n[\s\S]*```\n\$ <command>\n<command output>\n```/);
  assert.doesNotMatch(script, /## Tests|## Output/);
  const filled = `${script.split(HEAD_PLACEHOLDER).join(HEAD).replace('`<command>`: <what it checked>', '`node scripts/x.mjs`: the run')
    .replace('Passed: <n>', 'Passed: 1').replace('Failed: <n>', 'Failed: 0').replace('$ <command>\n<command output>', '$ node scripts/x.mjs\ndone: 3 rows')
    .replace(/## Before and after[\s\S]*$/, '')}${SCRIPT.slice(SCRIPT.indexOf('## Before and after'))}`;
  assert.deepEqual(ok(filled, ['script']).errors, []);
});

test('the head, change type and data lines are checked', () => {
  assert.ok(ok(UI.replace(HEAD, 'b'.repeat(40)), ['ui']).errors.some((e) => /Head SHA/.test(e)));
  assert.ok(ok(UI.replace('Change type: ui', 'Change type: api'), ['ui']).errors.some((e) => /Change type/.test(e)));
  assert.ok(ok(UI.replace('Data: local', 'Data: production'), ['ui']).errors.some((e) => /never production data/.test(e)));
  assert.ok(ok(UI.replace('Data: local\n', ''), ['ui']).errors.some((e) => /Data:/.test(e)));
  assert.ok(ok(UI.replace('Data: local', 'Data: none'), ['ui']).errors.some((e) => /only for a ci change/.test(e)));
});

test('commands and results are required with counts; failures are a warning', () => {
  assert.ok(ok(UI.replace('- `npx playwright test login.spec.ts`: the login screens', 'ran them'), ['ui']).errors.some((e) => /lists no command/.test(e)));
  assert.ok(ok(UI.replace('Failed: 0', ''), ['ui']).errors.some((e) => /Passed.*Failed/.test(e)));
  assert.ok(ok(UI.replace(/## Results[\s\S]*?## Screenshots/, '## Screenshots'), ['ui']).errors.some((e) => /missing section "## Results"/.test(e)));
  assert.ok(ok(UI.replace(/## Results\n\nPassed: 12\nFailed: 0\n\n/, '## Results\n\n'), ['ui']).errors.some((e) => /Results" (is empty|needs)/.test(e)));
  assert.match(ok(UI.replace('Failed: 0', 'Failed: 2'), ['ui']).warnings[0], /2 failing check/);
});

test('ui: screenshots must be attached local images with alt text; minAttachments counts the screenshot parts', () => {
  assert.ok(ok(UI, ['ui'], { attachments: [] }).errors.some((e) => /referenced but not attached/.test(e)));
  assert.ok(ok(UI.replace('![Login form, empty, after the change]', '![]'), ['ui']).errors.some((e) => /no alt text/.test(e)));
  assert.ok(ok(UI.replace('./login-after.png', 'https://example.com/x.png'), ['ui']).errors.some((e) => /not a local file/.test(e)));
  const two = proofConfig({ types: { ui: { minAttachments: 2 } } });
  assert.ok(ok(UI, ['ui'], { cfg: two }).errors.some((e) => /at least 2 part\(s\) with the e2e test's screenshots/.test(e)));
  assert.deepEqual(ok(UI.replace(/## Screenshots[\s\S]*?## Differences/, '## Differences'), ['ui']).errors, [], 'the Screenshots section is optional now');
  assert.deepEqual(imageRefs('```\n![a](b.png)\n```\n<!-- ![c](d.png) -->\n![e](f.png "t")'), [{ alt: 'e', dest: 'f.png' }]);
  assert.equal(replaceImages('x ![a](b.png) y', (alt, dest) => `[${alt}:${dest}]`), 'x [a:b.png] y');
});

test('api: a tests section is required, request lines are not (test logs replace them)', () => {
  assert.ok(ok(API.replace(/## Tests[\s\S]*?## Before/, '## Tests\n\nnone listed here\n\n## Before'), ['api']).errors.some((e) => /no test/.test(e)));
  assert.doesNotMatch(API, /-> 20\d/);
  assert.deepEqual(ok(API, ['api'], { cfg: proofConfig({ types: { api: { minRequests: 3 } } }) }).errors, [], 'minRequests is ignored');
  const parsed = parseReport(API);
  assert.deepEqual(parsed.sections.map((s) => s.title), ['commands run', 'results', 'tests', 'before and after']);
  assert.equal(parsed.fields['change type'], 'api');
});

test('ci: output in a code block and a reason are required', () => {
  assert.ok(ok(CI.replace(/```\neslint: 0 problems\n```/, 'no problems'), ['ci']).errors.some((e) => /code block/.test(e)));
  assert.ok(ok(CI.replace(/Only the workflow[^\n]*/, 'n/a'), ['ci']).errors.some((e) => /one-line reason/.test(e)));
});

test('script: a run transcript in a code block is required, request lines are not, data is not none', () => {
  assert.doesNotMatch(SCRIPT, /GET|POST/);
  assert.ok(ok(SCRIPT.replace(/## Run transcript[\s\S]*/, ''), ['script']).errors.some((e) => /missing section "## Run transcript"/.test(e)));
  assert.ok(ok(SCRIPT.replace(/```[\s\S]*```/, 'it passed'), ['script']).errors.some((e) => /Run transcript" needs the real output/.test(e)));
  assert.ok(ok(SCRIPT.replace('Data: test', 'Data: none'), ['script']).errors.some((e) => /only for a ci change/.test(e)));
  const c = proofConfig({ types: { script: { extraSections: ['Rollback'] } } });
  assert.ok(ok(SCRIPT, ['script'], { cfg: c }).errors.some((e) => /"## Rollback"/.test(e)));
});

test('extra sections of the org config are required per type', () => {
  const c = proofConfig({ types: { ci: { extraSections: ['Rollback'] } } });
  assert.ok(ok(CI, ['ci'], { cfg: c }).errors.some((e) => /"## Rollback"/.test(e)));
  assert.deepEqual(ok(`${CI}\n## Rollback\n\nRevert the workflow commit.\n`, ['ci'], { cfg: c }).errors, []);
});

test('changed files decide the types the report must declare', () => {
  assert.deepEqual(classifyFiles(['src/pages/Login.tsx', 'src/orders.ts']), ['api', 'ui']);
  assert.deepEqual(classifyFiles(['src/orders.ts']), ['api']);
  assert.deepEqual(classifyFiles(['docs/x.md', '.github/workflows/ci.yml', 'README.md']), ['ci']);
  assert.deepEqual(classifyFiles([]), []);
  assert.deepEqual(classifyFiles(['package.json', 'package-lock.json']), ['ci']);
  assert.deepEqual(classifyFiles(['server/package.json', 'yarn.lock', 'pnpm-lock.yaml', 'go.sum']), ['ci']);
  assert.deepEqual(classifyFiles(['packages/ui/package.json']), ['ci']);
  assert.deepEqual(classifyFiles(['packages/ui/package.json', 'src/orders.ts']), ['api']);
  assert.deepEqual(classifyFiles(['pyproject.toml', 'poetry.lock']), ['ci']);
  assert.deepEqual(classifyFiles(['composer.json', 'composer.lock', 'uv.lock']), ['ci']);
  assert.deepEqual(classifyFiles(['test/e2e/smoke.sh']), ['script']);
  assert.deepEqual(classifyFiles(['src/prompt/change-summary/change-summary.eval.json', 'src/prompt/change-summary/CLAUDE.md']), ['script']);
  assert.deepEqual(classifyFiles(['src/orders/orders.fixture.yaml']), ['script']);
  assert.deepEqual(classifyFiles(['src/prompt/change-summary/change-summary.prompt.json']), ['api']);
  assert.deepEqual(classifyFiles(['tests/test_orders.py', 'app/orders_test.py', 'pkg/orders_test.go', 'spec/orders_spec.rb']), ['script']);
  assert.deepEqual(classifyFiles(['package.json', 'src/orders.ts']), ['api']);
  assert.deepEqual(classifyFiles(['src/package.ts']), ['api']);
  assert.deepEqual(missingTypes(['ci'], ['api', 'ui']), ['ui', 'api']);
  assert.deepEqual(missingTypes(['ui'], ['api']), ['api']);
  assert.deepEqual(missingTypes(['api'], ['ci']), []);
  assert.deepEqual(classifyFiles(['scripts/db/db-indexes.ts', 'scripts/db/db-indexes.spec.ts']), ['script']);
  assert.deepEqual(classifyFiles(['bin/cli.mjs', 'packages/x/bin/run.js', 'db/migrations/001_init.sql', 'src/migration/002.ts']), ['script']);
  assert.deepEqual(classifyFiles(['scripts/README.md', 'docs/scripts/x.sh']), ['ci']);
  assert.deepEqual(classifyFiles(['scripts/views/report.html', 'scripts/run.ts']), ['script', 'ui']);
  assert.deepEqual(classifyFiles(['src/orders.ts', 'scripts/seed.ts']), ['api', 'script']);
  assert.deepEqual(classifyFiles(['ci/bundle-budget/check-bundle-budget.mjs', 'tools/gen.ts']), ['script']);
  assert.deepEqual(classifyFiles(['src/route/recent-auth-coverage.unit.test.ts', 'src/route/CLAUDE.md']), ['script']);
  assert.deepEqual(classifyFiles(['src/pages/login/login.spec.tsx', 'e2e/login.e2e.ts', 'src/__tests__/orders.ts']), ['script']);
  assert.deepEqual(classifyFiles(['src/orders.ts', 'src/orders.unit.test.ts']), ['api', 'script']);
  assert.deepEqual(classifyFiles(['src/pages/Login.tsx', 'src/pages/Login.test.tsx']), ['script', 'ui']);
  assert.deepEqual(missingTypes(['script'], classifyFiles(['src/route/x.unit.test.ts'])), []);
  assert.deepEqual(missingTypes(['api'], classifyFiles(['src/orders.ts', 'src/orders.unit.test.ts'])), []);
  assert.deepEqual(missingTypes(['ci'], classifyFiles(['src/route/x.unit.test.ts'])), ['script']);
  assert.deepEqual(classifyFiles(['server/src/components/aws/s3.ts', 'backend/pages/list.js']), ['api']);
  assert.deepEqual(classifyFiles(['src/components/server/Button.js', 'app/pages/backend/list.js']), ['ui']);
  assert.deepEqual(classifyFiles(['server/src/components/aws/s3.unit.test.ts']), ['script']);
  assert.deepEqual(classifyFiles(['server/views/mail.html', 'src/components/Button.ts', 'apps/web/pages/index.ts']), ['ui']);
  assert.deepEqual(classifyFiles(['src/subscripts/x.ts', 'src/binary.ts']), ['api']);
  assert.deepEqual(missingTypes(['script'], ['script']), []);
  assert.deepEqual(missingTypes(['api'], ['script']), []);
  assert.deepEqual(missingTypes(['ci'], ['script']), ['script']);
  assert.deepEqual(missingTypes(['ui'], ['script', 'ui']), ['script']);
  assert.deepEqual(missingTypes(['api'], ['api', 'script']), []);
  assert.deepEqual(missingTypes(['script'], ['api', 'script']), ['api']);
});

test('attachments: type, size, existence and svg content are checked', (t) => {
  const dir = tmp(t);
  const png = path.join(dir, 'a.png');
  fs.writeFileSync(png, 'x');
  const svg = path.join(dir, 'b.svg');
  fs.writeFileSync(svg, '<svg><text>ana@corp-mail.io</text></svg>');
  const txt = path.join(dir, 'c.txt');
  fs.writeFileSync(txt, 'x');
  const empty = path.join(dir, 'd.webp');
  fs.writeFileSync(empty, '');
  const mp4 = path.join(dir, 'e.mp4');
  fs.writeFileSync(mp4, 'x');
  assert.deepEqual(validateAttachments([png, mp4]), []);
  const errs = validateAttachments([svg, txt, empty, path.join(dir, 'gone.png'), dir, png, png]);
  for (const re of [/SVG .*email/, /only images/, /is empty/, /does not exist/, /is not a file/, /listed twice/]) assert.ok(errs.some((e) => re.test(e)), String(re));
  assert.ok(validateAttachments(Array.from({ length: 51 }, (_, i) => `/x/${i}.png`)).some((e) => /at most 50/.test(e)));
});

test('scrub masks headers, cookies, url tokens, json secrets, emails, phones and internal hosts', () => {
  const input = [
    'GET /me -> 200',
    'Authorization: Bearer abc.def.ghi',
    'curl -H "authorization: token zzz"',
    'Cookie: sid=123; theme=dark',
    'Set-Cookie: session=abc; HttpOnly',
    'GET /cb?code=12345&state=ok&access_token=tok123 -> 302',
    '{"password": "hunter2", "token": "t0k", "name": "Ana"}',
    'contact ana@corp-mail.io or sales@example.com',
    'call +91 98765 43210',
    'host db1.internal and 10.2.3.4',
  ].join('\n');
  const r = scrubText(input);
  assert.deepEqual(r.left, []);
  for (const gone of ['abc.def.ghi', 'zzz', 'sid=123', 'session=abc', '12345', 'tok123', 'hunter2', 't0k', 'ana@corp-mail.io', '98765 43210', 'db1.internal', '10.2.3.4']) {
    assert.ok(!r.text.includes(gone), `${gone} is still there`);
  }
  for (const kept of ['sales@example.com', '"name": "Ana"', 'state=ok', 'GET /me -> 200']) assert.ok(r.text.includes(kept), kept);
  for (const rule of ['authorization', 'cookie', 'url-token', 'json-secret', 'email', 'phone', 'internal-host', 'private-ip']) assert.ok(r.changed[rule] >= 1, rule);
  assert.equal(scrubText('nothing to hide').changed, null);
});

test('scrub never masks a secret format silently: it is left for the caller to refuse', () => {
  const token = `ghp_${'a1B2'.repeat(10)}`;
  const r = scrubText(`log: ${token}`);
  assert.deepEqual(r.left, ['github-token']);
  assert.ok(r.text.includes(token));
});

// ---- Before and after (human rules 2027-01-01): the same test on the base (failing) and on the head (passing)
test('before and after: every report needs the section with a Test line per part', () => {
  for (const [text, types] of [[UI, ['ui']], [API, ['api']], [CI, ['ci']], [SCRIPT, ['script']]]) {
    const without = text.replace(/\n## Before and after[\s\S]*$/, '\n');
    assert.ok(ok(without, types).errors.some((e) => /missing section "## Before and after"/.test(e)), types[0]);
    const noTest = text.replace(/\nTest: [^\n]*\n/, '\n');
    assert.ok(ok(noTest, types).errors.some((e) => /needs a "Test:" line naming the test and the commit/.test(e)), `${types[0]} without Test`);
  }
  assert.ok(ok(API.replace('at 1a2b3c4 (base 9f8e7d6)', 'on the branch'), ['api']).errors.some((e) => /"Test:" line naming the test and the commit/.test(e)));
});

test('before and after, ui: the e2e test screenshot on the base and on the head; no mock or demo captions', () => {
  const noBefore = UI.replace('![Before: login form without the password hint](./login-before.png)\n', '');
  assert.ok(ok(noBefore, ['ui']).errors.some((e) => /"### Login, empty" .* needs the e2e test's screenshot on the base/.test(e)));
  const codeOnly = UI.replace(/\n## Before and after[\s\S]*$/, '\n## Before and after\n\n### Login\n\nTest: `x` at 1a2b3c4\n\nBefore (base):\n\n```\nold\n```\n\nAfter (head):\n\n```\nnew\n```\n');
  assert.ok(ok(codeOnly, ['ui']).errors.some((e) => /at least 1 part\(s\) with the e2e test's screenshots/.test(e)), 'a ui change shows screenshots');
  for (const word of ['mock data', 'demo page', 'MSW handler', 'fixture server']) {
    const fake = UI.replace('After: login form, empty, with the password hint', `After: login form on ${word}`);
    assert.ok(ok(fake, ['ui']).errors.some((e) => /ui proof is the screenshot an e2e test takes/.test(e)), word);
  }
  assert.deepEqual(ok(API.replace('keeps the note', 'keeps the mock note'), ['api']).errors, [], 'the wording check is for ui captions only');
});

test('before and after, api, script and ci: the test output on the base and on the head in code blocks', () => {
  const emptyBefore = API.replace(/```\n## not a heading[\s\S]*?```/, '```\n```');
  assert.ok(ok(emptyBefore, ['api']).errors.some((e) => /"### POST \/orders keeps the note" .* needs the test output on the base and on the head/.test(e)));
  const noAfter = API.replace(/After \(head[\s\S]*?```\n[\s\S]*?```\n/, '');
  assert.ok(ok(noAfter, ['api']).errors.some((e) => /needs the test output on the base and on the head/.test(e)));
  const shotsOnly = API.replace(/### POST[\s\S]*$/, '### Orders\n\nTest: `x` at 1a2b3c4\n\n![Before: orders](./login-before.png)\n![After: orders](./login-after.png)\n');
  assert.ok(ok(shotsOnly, ['api']).errors.some((e) => /the api test output on the base and on the head/.test(e)));
  assert.deepEqual(ok(CI, ['ci']).errors, []);
  assert.deepEqual(ok(SCRIPT, ['script']).errors, []);
  assert.equal(beforeAfterParts(API.slice(API.indexOf('## Before and after'))).length, 1);
});

test('validateReport reads counts with thousands separators', () => {
  for (const [p, f, want] of [['13,877', '0', [13877, 0]], ['13_877', '1', [13877, 1]], ['13 877', '2,001', [13877, 2001]], ['8', '0', [8, 0]]]) {
    const r = ok(API.replace('Passed: 8', `Passed: ${p}`).replace('Failed: 0', `Failed: ${f}`), ['api']);
    assert.deepEqual([r.counts.passed, r.counts.failed], want, p);
  }
});

test('ui: the real-backend Setup line with its commits and the Differences from the mocks are required', () => {
  const noSetup = UI.replace(/\nSetup: [^\n]*\n/, '\n');
  assert.ok(ok(noSetup, ['ui']).errors.some((e) => /needs a "Setup:" line with the commits \(proof capture --setup/.test(e)));
  const noCommit = UI.replace(/\nSetup: [^\n]*\n/, '\nSetup: the real API, local MongoDB, seeded through the API\n');
  assert.ok(ok(noCommit, ['ui']).errors.some((e) => /"Setup:" line with the commits/.test(e)));
  const inComment = UI.replace(/\n(Setup: [^\n]*)\n/, '\n<!-- $1 -->\n');
  assert.ok(ok(inComment, ['ui']).errors.some((e) => /"Setup:" line/.test(e)), 'a commented-out Setup line does not count');
  const noDiff = UI.replace(/## Differences from the mocks[\s\S]*?## Before/, '## Before');
  assert.ok(ok(noDiff, ['ui']).errors.some((e) => /missing section "## Differences from the mocks"/.test(e)));
  assert.deepEqual(ok(API, ['api']).errors, [], 'backend reports need neither');
});
