import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { proofConfig } from '../lib/proof.mjs';
import {
  HEAD_PLACEHOLDER, classifyFiles, missingTypes, reportTemplate, parseReport, imageRefs, replaceImages, validateReport, validateAttachments, scrubText,
} from '../lib/proof-report.mjs';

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
Data: mock

## Commands run

- \`npx playwright test login.spec.ts\`: the login screens

## Results

Passed: 12
Failed: 0

## Screenshots

### Login, empty (after)

![Login form, empty, after the change](./login-after.png)

## Before and after

### Login, empty

![Before: login form without the password hint](./login-before.png)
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

## Flow proof

\`\`\`
## not a heading, inside a fence
POST /orders -> 201 { "id": "ord_1" }
GET /orders/ord_1 -> 200 { "status": "open" }
\`\`\`

## Tests

- orders.e2e: create then read: passed

## Before and after

### POST /orders

Before:

\`\`\`
POST /orders -> 400 { "error": "unknown field note" }
\`\`\`

After:

\`\`\`
POST /orders -> 201 { "id": "ord_1" }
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

test('every type of the template, filled in, passes; unfilled it fails on placeholders', () => {
  const t = reportTemplate(['ui', 'api', 'ci', 'script']);
  assert.match(t, /Head SHA: \{\{HEAD_SHA\}\}/);
  const unfilled = validateReport(t.split(HEAD_PLACEHOLDER).join(HEAD), { types: ['api', 'ci', 'script', 'ui'], head: HEAD, cfg, reportDir: '/r', attachments: [] });
  assert.ok(unfilled.errors.some((e) => /template placeholders/.test(e)));
  assert.match(reportTemplate(['ui']), /## Screenshots/);
  assert.doesNotMatch(reportTemplate(['ui']), /## Flow proof/);
  const script = reportTemplate(['script']);
  assert.match(script, /Change type: script\n[\s\S]*## Commands run[\s\S]*## Results[\s\S]*## Run transcript\n\n[\s\S]*```\n\$ <command>\n<command output>\n```/);
  assert.doesNotMatch(script, /## Flow proof|## Screenshots|## Output/);
  const filled = script.split(HEAD_PLACEHOLDER).join(HEAD).replace('`<command>`: <what it checked>', '`node scripts/x.mjs`: the run')
    .replace('Passed: <n>', 'Passed: 1').replace('Failed: <n>', 'Failed: 0').replace('$ <command>\n<command output>', '$ node scripts/x.mjs\ndone: 3 rows')
    .replace('### `<command>`', '### `node scripts/x.mjs`').replaceAll('<command output>', 'rows: 3');
  assert.deepEqual(ok(filled, ['script']).errors, []);
});

test('the head, change type and data lines are checked', () => {
  assert.ok(ok(UI.replace(HEAD, 'b'.repeat(40)), ['ui']).errors.some((e) => /Head SHA/.test(e)));
  assert.ok(ok(UI.replace('Change type: ui', 'Change type: api'), ['ui']).errors.some((e) => /Change type/.test(e)));
  assert.ok(ok(UI.replace('Data: mock', 'Data: production'), ['ui']).errors.some((e) => /never production data/.test(e)));
  assert.ok(ok(UI.replace('Data: mock\n', ''), ['ui']).errors.some((e) => /Data:/.test(e)));
  assert.ok(ok(UI.replace('Data: mock', 'Data: none'), ['ui']).errors.some((e) => /only for a ci change/.test(e)));
});

test('commands and results are required with counts; failures are a warning', () => {
  assert.ok(ok(UI.replace('- `npx playwright test login.spec.ts`: the login screens', 'ran them'), ['ui']).errors.some((e) => /lists no command/.test(e)));
  assert.ok(ok(UI.replace('Failed: 0', ''), ['ui']).errors.some((e) => /Passed.*Failed/.test(e)));
  assert.ok(ok(UI.replace(/## Results[\s\S]*?## Screenshots/, '## Screenshots'), ['ui']).errors.some((e) => /missing section "## Results"/.test(e)));
  assert.ok(ok(UI.replace(/## Results\n\nPassed: 12\nFailed: 0\n\n/, '## Results\n\n'), ['ui']).errors.some((e) => /Results" (is empty|needs)/.test(e)));
  assert.match(ok(UI.replace('Failed: 0', 'Failed: 2'), ['ui']).warnings[0], /2 failing check/);
});

test('ui: screenshots must be attached local images with alt text', () => {
  assert.ok(ok(UI, ['ui'], { attachments: [] }).errors.some((e) => /referenced but not attached/.test(e)));
  assert.ok(ok(UI.replace('![Login form, empty, after the change]', '![]'), ['ui']).errors.some((e) => /no alt text/.test(e)));
  assert.ok(ok(UI.replace('./login-after.png', 'https://example.com/x.png'), ['ui']).errors.some((e) => /not a local file/.test(e)));
  const none = UI.replace(/!\[.*\]\(.*\)\n/, 'see the video\n');
  assert.ok(ok(none, ['ui']).errors.some((e) => /at least 1 image/.test(e)));
  const two = proofConfig({ types: { ui: { minAttachments: 2 } } });
  assert.ok(ok(UI, ['ui'], { cfg: two }).errors.some((e) => /at least 2 image/.test(e)));
  assert.ok(ok(UI.replace(/## Screenshots[\s\S]*?## Before/, '## Before'), ['ui']).errors.some((e) => /missing section "## Screenshots"/.test(e)));
  assert.deepEqual(imageRefs('```\n![a](b.png)\n```\n<!-- ![c](d.png) -->\n![e](f.png "t")'), [{ alt: 'e', dest: 'f.png' }]);
  assert.equal(replaceImages('x ![a](b.png) y', (alt, dest) => `[${alt}:${dest}]`), 'x [a:b.png] y');
});

test('api: request lines with a status and a tests section are required', () => {
  assert.ok(ok(API.replace(/POST .*\n|GET .*\n/g, 'nothing\n'), ['api']).errors.some((e) => /request line/.test(e)));
  assert.ok(ok(API.replace(/## Tests[\s\S]*/, '## Tests\n\nnone listed here\n'), ['api']).errors.some((e) => /no test/.test(e)));
  const many = proofConfig({ types: { api: { minRequests: 3 } } });
  assert.ok(ok(API, ['api'], { cfg: many }).errors.some((e) => /at least 3 request/.test(e)));
  const parsed = parseReport(API);
  assert.deepEqual(parsed.sections.map((s) => s.title), ['commands run', 'results', 'flow proof', 'tests', 'before and after']);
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
  assert.deepEqual(classifyFiles(['src/route/recent-auth-coverage.unit.test.ts', 'src/route/CLAUDE.md']), ['script']);
  assert.deepEqual(classifyFiles(['src/pages/login/login.spec.tsx', 'e2e/login.e2e.ts', 'src/__tests__/orders.ts']), ['script']);
  assert.deepEqual(classifyFiles(['src/orders.ts', 'src/orders.unit.test.ts']), ['api', 'script']);
  assert.deepEqual(classifyFiles(['src/pages/Login.tsx', 'src/pages/Login.test.tsx']), ['script', 'ui']);
  assert.deepEqual(missingTypes(['script'], classifyFiles(['src/route/x.unit.test.ts'])), []);
  assert.deepEqual(missingTypes(['api'], classifyFiles(['src/orders.ts', 'src/orders.unit.test.ts'])), []);
  assert.deepEqual(missingTypes(['ci'], classifyFiles(['src/route/x.unit.test.ts'])), ['script']);
  assert.deepEqual(classifyFiles(['server/src/components/aws/s3.ts', 'backend/pages/list.js']), ['api']);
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

// ---- Before and after (human decision 2027-01-01): the base branch next to the head
test('before and after: every report needs the section', () => {
  for (const [text, types] of [[UI, ['ui']], [API, ['api']], [CI, ['ci']]]) {
    const without = text.replace(/\n## Before and after[\s\S]*$/, '\n');
    assert.ok(ok(without, types).errors.some((e) => /missing section "## Before and after"/.test(e)), types[0]);
  }
  assert.match(reportTemplate(['ui']), /## Before and after\n[\s\S]*!\[Before: [\s\S]*!\[After: /);
  assert.match(reportTemplate(['api']), /## Before and after[\s\S]*Before:\n\n```[\s\S]*After:\n\n```/);
});

test('before and after, ui: a Before and After screenshot pair per changed screen and state; a new screen did not exist', () => {
  const noBefore = UI.replace('![Before: login form without the password hint](./login-before.png)\n', '');
  assert.ok(ok(noBefore, ['ui']).errors.some((e) => /"### Login, empty" under "## Before and after" needs a Before/.test(e)));
  const secondState = `${UI}\n### Login, error\n\n![After: login form with the error](./login-after.png)\n`;
  assert.ok(ok(secondState, ['ui']).errors.some((e) => /"### Login, error" .* needs a Before/.test(e)), 'each state needs its pair');
  const altWithoutSide = UI.replace('![Before: login form', '![Login form').replace('![After: login form', '![Login form');
  assert.ok(ok(altWithoutSide, ['ui']).errors.some((e) => /Before and an After screenshot/.test(e)));
  const newScreen = UI.replace('![Before: login form without the password hint](./login-before.png)', 'Before: did not exist');
  assert.deepEqual(ok(newScreen, ['ui']).errors, []);
  const noHeading = UI.replace('### Login, empty\n', '');
  assert.ok(ok(noHeading, ['ui']).errors.some((e) => /needs one "### <screen, state/.test(e)));
  const codeOnly = `${UI.replace(/\n## Before and after[\s\S]*$/, '\n')}\n## Before and after\n\n### Login\n\nBefore:\n\n\`\`\`\nold\n\`\`\`\n\nAfter:\n\n\`\`\`\nnew\n\`\`\`\n`;
  assert.ok(ok(codeOnly, ['ui']).errors.some((e) => /Before and an After screenshot/.test(e)), 'a ui change shows screenshots');
});

test('before and after, api, script and ci: the output on the base and on the head in code blocks, or an operation that did not exist', () => {
  const emptyBefore = API.replace(/Before:\n\n```\nPOST \/orders -> 400[^\n]*\n```/, 'Before:\n\n```\n```');
  assert.ok(ok(emptyBefore, ['api']).errors.some((e) => /"### POST \/orders" .* needs a Before/.test(e)));
  const noAfter = API.replace(/After:\n\n```\nPOST \/orders -> 201[^\n]*\n```\n/, '');
  assert.ok(ok(noAfter, ['api']).errors.some((e) => /needs an After/.test(e)));
  const newOp = API.replace(/Before:\n\n```\nPOST \/orders -> 400[^\n]*\n```/, 'Before: operation did not exist');
  assert.deepEqual(ok(newOp, ['api']).errors, []);
  const screenshotOnly = API.replace(/### POST \/orders[\s\S]*$/, '### Orders\n\n![Before: orders](./login-before.png)\n![After: orders](./login-after.png)\n');
  assert.ok(ok(screenshotOnly, ['api']).errors.some((e) => /the api output on the base and on the head/.test(e)));
  assert.deepEqual(ok(CI, ['ci']).errors, []);
  assert.deepEqual(ok(SCRIPT, ['script']).errors, []);
  const scriptNoBefore = SCRIPT.replace(/Before \(base\):\n\n```\nunknown option[^\n]*\n```\n/, '');
  assert.ok(ok(scriptNoBefore, ['script']).errors.some((e) => /"### `npm run db:indexes -- --dry-run`" .* needs a Before/.test(e)));
  assert.ok(ok(SCRIPT.replace(/\n## Before and after[\s\S]*$/, '\n'), ['script']).errors.some((e) => /missing section "## Before and after"/.test(e)));
  const newCommand = SCRIPT.replace(/Before \(base\):\n\n```\nunknown option[^\n]*\n```/, 'Before: command did not exist');
  assert.deepEqual(ok(newCommand, ['script']).errors, []);
  const scriptShots = SCRIPT.replace(/### `npm run[\s\S]*$/, '### Run\n\n![Before: run](./login-before.png)\n![After: run](./login-after.png)\n');
  assert.ok(ok(scriptShots, ['script']).errors.some((e) => /the script output on the base and on the head/.test(e)));
  assert.match(reportTemplate(['script']), /## Before and after[\s\S]*### `<command>`[\s\S]*Before:\n\n```[\s\S]*After:\n\n```/);
});

test('validateReport reads counts with thousands separators', () => {
  for (const [p, f, want] of [['13,877', '0', [13877, 0]], ['13_877', '1', [13877, 1]], ['13 877', '2,001', [13877, 2001]], ['8', '0', [8, 0]]]) {
    const r = ok(API.replace('Passed: 8', `Passed: ${p}`).replace('Failed: 0', `Failed: ${f}`), ['api']);
    assert.deepEqual([r.counts.passed, r.counts.failed], want, p);
  }
});
