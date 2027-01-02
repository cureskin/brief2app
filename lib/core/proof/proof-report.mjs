// The verification report a developer attaches to a PR (docs/PROOF.md, ADR-033): its template, the checks that
// decide whether it proves the change type it names, and the scrub that masks tokens, cookies and personal data before
// it leaves the machine. Pure text and file-stat functions, no network: `lib/core/proof/proof-publish.mjs` sends it.
import fs from 'node:fs';
import path from 'node:path';
import { findSecrets, findOrgData } from '../improve/redact.mjs';
import { isEvalFile, isUiFileIn } from '../project/repo-roles.mjs';

export const PROOF_TYPES = Object.freeze(['api', 'ci', 'eval', 'script', 'ui']);
export const HEAD_PLACEHOLDER = '{{HEAD_SHA}}';
export const DATA_SOURCES = Object.freeze(['fixture', 'local', 'mock', 'none', 'test']);
export const IMAGE_EXT = Object.freeze(['.gif', '.jpeg', '.jpg', '.png', '.svg', '.webp']);
export const VIDEO_EXT = Object.freeze(['.mov', '.mp4', '.webm']);
export const MAX_ATTACHMENTS = 50;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const IMAGE_REF = /!\[([^\]]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const DOCS_FILE = /\.(md|mdx|txt|rst)$|(^|\/)(docs?|\.github|\.husky|\.vscode)\/|(^|\/)(LICENSE|CODEOWNERS|\.gitignore|\.editorconfig)$/i;
const SCRIPT_FILE = /(^|\/)(scripts|bin|migrations?|ci|tools)\//i;
const DEPS_FILE = /(^|\/)(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|\.nvmrc|requirements[^/]*\.txt|poetry\.lock|Pipfile(\.lock)?|go\.(mod|sum)|Cargo\.(toml|lock)|Gemfile(\.lock)?|pyproject\.toml|uv\.lock|composer\.(json|lock))$/i;
const TEST_FILE = /(^|\/)(__tests__|tests?|e2e|spec)\/.+\.[a-z0-9]+$|\.(test|spec|e2e|cy)\.[cm]?[jt]sx?$|(^|\/)test_[^/]+\.py$|_test\.(go|py)$|_spec\.rb$|\.(evals?|fixtures?)\.(json|ya?ml)$/i;
const PLACEHOLDER = /\bTODO\b|\{\{|<(?:command|n|screen|state|key field|value|test name|what the screenshot shows|what it checked|one line|name|path|command output)\b[^>\n]*>/i;
/** A ui caption that names a fake data source: ui proof is the e2e test's screenshot of the scenario (human rules 2027-01-01). */
const FAKE_SOURCE = /\b(?:mock(?:ed|s)?|demo|msw|fixture[- ]servers?|stub(?:bed|s)?)\b/i;
const TEST_LINE = /^\s*(?:[-*]\s+)?\**test\**\s*:\s*\**\s*(.+?)\s*$/im;
const SETUP_LINE = /^\s*(?:[-*]\s+)?\**setup\**\s*:\s*\**\s*(.+?)\s*$/im;
const COMMIT = /\b[0-9a-f]{7,40}\b/i;

export const SECTION_TITLES = Object.freeze({
  commands: 'Commands run',
  results: 'Results',
  transcript: 'Run transcript',
  tests: 'Tests',
  output: 'Output',
  why: 'Why no screenshot or flow applies',
  beforeAfter: 'Before and after',
  differences: 'Differences from the mocks',
  evalRuns: 'Eval runs',
});

/**
 * The change types the changed files need proof for. `info` is the repo's entry in the project profile
 * (`{ role, evalPaths }`, lib/core/project/repo-roles.mjs): a file under its `evalPaths` (prompts, eval suites) needs
 * `eval` (repeated runs on the real gateway; a fix for answers that vary between runs has no single failing test), and
 * the role decides the rest: in a `ui` repo every code file is `ui`, so a UI-only task is never asked for api proof.
 * Without a role, or in an `api` or mixed repo, path rules decide: `ui` for a UI file, `script` for a test file or
 * for code under a `scripts/`, `bin/`, `migrations/`, `ci/` or `tools/` folder (no HTTP surface: the proof is the test
 * output), `api` for other code, `ci` when only docs, CI and dependency manifest or lock files changed (a dependency
 * bump's proof is the scan and test output before and after, not a request line). A test file counts as `script`
 * wherever it sits, so a test-only change is never asked for request lines or screenshots it cannot honestly have.
 */
export function classifyFiles(files, info = null) {
  const list = (files || []).filter(Boolean);
  if (!list.length) return [];
  const types = new Set();
  const uiRepo = info?.role === 'ui';
  for (const f of list) {
    if (isEvalFile(f, info)) types.add('eval');
    else if (TEST_FILE.test(f)) types.add('script');
    else if (DEPS_FILE.test(f)) continue;
    else if (uiRepo) {
      if (SCRIPT_FILE.test(f)) types.add('script');
      else if (!DOCS_FILE.test(f)) types.add('ui');
    } else if (isUiFileIn(f, info)) types.add('ui');
    else if (!DOCS_FILE.test(f)) types.add(SCRIPT_FILE.test(f) ? 'script' : 'api');
  }
  return types.size ? [...types].sort() : ['ci'];
}

/**
 * The needed types a declaration leaves out: a UI change needs `ui`, other code needs `api`, script code needs `script`
 * or `api` (so an api change that also touches scripts needs only `api`); docs and CI files accept any type.
 */
export function missingTypes(declared, needed) {
  const have = new Set(declared);
  const lacking = ['ui', 'api'].filter((t) => needed.includes(t) && !have.has(t));
  if (needed.includes('script') && !have.has('script') && !have.has('api')) lacking.push('script');
  if (needed.includes('eval') && !have.has('eval')) lacking.push('eval');
  return lacking;
}

const PROSE_FILE = /\.(md|mdx|rst|txt)$/i;

/**
 * The files a report's evidence ran or covered: the PR's changed files (prose aside, unless it is an eval prompt or a
 * dependency manifest) and the test files the capture commands name. A later commit that touches one needs a new report.
 */
export function provenFiles(changed, commands, info = null) {
  const covered = changed.filter((f) => !PROSE_FILE.test(f) || DEPS_FILE.test(f) || isEvalFile(f, info));
  const named = commands.flatMap((c) => String(c).split(/[\s"'=]+/)).map((t) => t.replace(/^\.\//, '')).filter((t) => TEST_FILE.test(t));
  return [...new Set([...covered, ...named])].sort();
}

/** Skeleton report for the change types, with the head sha placeholder the publish command fills. */
export function reportTemplate(types) {
  const t = [...types].sort();
  const lines = [
    '# Verification report', '',
    `Head SHA: ${HEAD_PLACEHOLDER}`,
    `Change type: ${t.join(', ')}`,
    `Data: ${t.includes('ui') ? 'local' : 'test'}`, '',
    `## ${SECTION_TITLES.commands}`, '',
    '- `<command>`: <what it checked>', '',
    `## ${SECTION_TITLES.results}`, '',
    'Passed: <n>',
    'Failed: <n>', '',
  ];
  if (t.includes('ui')) {
    lines.push(
      `## ${SECTION_TITLES.differences}`, '',
      '<!-- what the real backend did that the fixtures or mocks did not; mark an observation you could not confirm "(unconfirmed)"; write "- none found" when there are none -->',
      '- <one line>', '',
    );
  }
  if (t.includes('api')) {
    lines.push(
      `## ${SECTION_TITLES.tests}`, '',
      '- `<test name>`: passed', '',
    );
  }
  if (t.includes('eval')) {
    lines.push(
      `## ${SECTION_TITLES.evalRuns}`, '',
      '<!-- the real eval suite on the real gateway, run on the base and on the head, the same number of runs each: one row per scenario, failures as failed/runs -->',
      'Gateway: real', '',
      '| Scenario | Before (base): failed/runs | Before fail rate | After (head): failed/runs | After fail rate |',
      '| --- | --- | --- | --- | --- |',
      '| <scenario> | <n>/<runs> | <rate> | <n>/<runs> | <rate> |', '',
    );
  }
  if (t.includes('script')) {
    lines.push(
      `## ${SECTION_TITLES.transcript}`, '',
      '<!-- the real output of the script, CLI, job or migration, or of its tests, from a run against fixture, local or test data -->', '',
      '```',
      '$ <command>',
      '<command output>',
      '```', '',
    );
  }
  if (t.includes('ci')) {
    lines.push(
      `## ${SECTION_TITLES.output}`, '',
      '```',
      '<command output that shows what was checked>',
      '```', '',
      `## ${SECTION_TITLES.why}`, '',
      '<one line: why no screenshot or flow applies to this change>', '',
    );
  }
  lines.push(...beforeAfterTemplate());
  return lines.join('\n');
}

/**
 * The `## Before and after` placeholder (human rules 2027-01-01): `proof publish` renders the section from the PR's
 * `proof capture` records of the head, so the developer never writes it.
 */
function beforeAfterTemplate() {
  return [
    `## ${SECTION_TITLES.beforeAfter}`, '',
    '<!-- proof publish renders this section from b2a proof capture (one capture per changed behaviour: the same test on the base, failing, and on the head, passing). Never type a log or draw a screenshot here. Each part comes out side by side:',
    '',
    '### what the part proves',
    '',
    'Test: `the test command` at <head sha> (base <base sha>)',
    '',
    'A ui report starts the section with one Setup line (proof capture --setup): the UI base and head commits with the data-source flag, the backend repo and commit, the stores, how sign-in and seeding worked, and the ports, for example',
    'Setup: UI 9f8e7d6 -> 1a2b3c4 with VITE_DATA_SOURCE=api; org/api at 4d5e6f7 from main, local MongoDB and Redis on 4017/4018, sign-in by its e2e fake OAuth server, records seeded through the API; app on 3017, API on 4016',
    'A state the real service cannot produce on its own is a browser-side route fault in the evidence test (proof capture --fault): the part says "fault injected in the browser: <what>", never the backend behaviour.',
    '',
    '| Before (main <base sha>) | After (head <head sha>) |',
    '| --- | --- |',
    '| the screenshot or the test output on the base | the screenshot or the test output on the head |',
    '| exit 1, 4.1 s | exit 0, 3.9 s |',
    '-->', '',
  ];
}

const norm = (s) => String(s).toLowerCase().replace(/[`*_]/g, '').replace(/[:.\s]+$/g, '').replace(/\s+/g, ' ').trim();
const FENCE = /^\s*(```|~~~)/;

/** Header fields (`Key: value` lines before the first `##`) and the level-2 sections (a fenced block is never split). */
export function parseReport(text) {
  const fields = {};
  const sections = [];
  let current = null;
  let fence = false;
  for (const line of String(text).split('\n')) {
    if (FENCE.test(line)) fence = !fence;
    const h = !fence && /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) {
      current = { title: norm(h[1]), body: [] };
      sections.push(current);
      continue;
    }
    if (current) { current.body.push(line); continue; }
    const f = /^\s*(?:[-*]\s+)?\**([A-Za-z][A-Za-z ]{1,24}?)\**\s*:\s*\**\s*(.+?)\s*$/.exec(line);
    if (f) fields[norm(f[1])] = f[2].replace(/[`*]/g, '').trim();
  }
  return { fields, sections: sections.map((s) => ({ title: s.title, body: s.body.join('\n') })) };
}

const stripFences = (s) => {
  let fence = false;
  return s.split('\n').filter((l) => { if (FENCE.test(l)) { fence = !fence; return false; } return !fence; }).join('\n');
};
const stripComments = (s) => s.replace(/<!--[\s\S]*?-->/g, '');
const words = (s) => stripComments(s).replace(/\s+/g, ' ').trim();
const hasFence = (s) => /^\s*(```|~~~)/m.test(s);
const hasFilledFence = (s) => /```[^\n]*\n\s*\S[\s\S]*?```|~~~[^\n]*\n\s*\S[\s\S]*?~~~/.test(s);

/** Every image reference outside fenced code and comments: `[{ alt, dest }]`. */
export function imageRefs(text) {
  return [...stripComments(stripFences(String(text))).matchAll(IMAGE_REF)].map((m) => ({ alt: m[1].trim(), dest: m[2] }));
}

/** The report with each image reference replaced by `fn(alt, dest)`. */
export const replaceImages = (text, fn) => String(text).replace(IMAGE_REF, (_m, alt, dest) => fn(alt.trim(), dest));

const isRemote = (d) => /^[a-z][a-z0-9+.-]*:/i.test(d);

const BEFORE_ALT = /^before\b/i;
const AFTER_ALT = /^after\b/i;
const SIDE_LABEL = /^\s*[*_]*(before|after)\b[^\n]*:\s*[*_]*\s*$/i;

/**
 * The `###` parts of the Before and after section (as `proof publish` renders them from `proof capture`): `{ title,
 * test, beforeImage, afterImage, beforeCode, afterCode, image }`. `test` is the part's `Test:` line; a side's image is a
 * screenshot whose alt text starts with "Before" or "After"; a side's code is a filled code block under a `Before...:`
 * or `After...:` line. `image` is true when the After is a screenshot (a ui part).
 */
export function beforeAfterParts(body) {
  const parts = [];
  let cur = null;
  let fence = false;
  let side = null;
  let filled = false;
  const close = () => { if (fence && filled && cur && side) cur[`${side}Code`] = true; };
  for (const line of stripComments(String(body)).split('\n')) {
    if (FENCE.test(line)) {
      if (fence) close();
      fence = !fence;
      filled = false;
      continue;
    }
    if (fence) { if (line.trim()) filled = true; continue; }
    const h = /^###\s+(.+?)\s*#*\s*$/.exec(line);
    if (h) { cur = { title: h[1], text: [] }; parts.push(cur); side = null; continue; }
    if (!cur) continue;
    cur.text.push(line);
    // the side-by-side table proof publish renders: | Before (...) | After (...) |, then the evidence and result rows
    if (/^\s*\|/.test(line)) {
      const cells = line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim());
      if (cells.length >= 2 && BEFORE_ALT.test(cells[0]) && AFTER_ALT.test(cells[1])) cur.table = true;
      else if (cur.table) {
        const filled = (c) => /<pre>(?!\s*<\/pre>)[\s\S]*?\S[\s\S]*?<\/pre>/.test(c);
        if (filled(cells[0] || '')) cur.beforeCode = true;
        if (filled(cells[1] || '')) cur.afterCode = true;
      }
      continue;
    }
    const m = SIDE_LABEL.exec(line);
    if (m) side = m[1].toLowerCase();
  }
  return parts.map((p) => {
    const text = stripComments(p.text.join('\n'));
    const alts = imageRefs(text).map((r) => r.alt);
    const afterImage = alts.some((a) => AFTER_ALT.test(a));
    return {
      title: p.title, test: TEST_LINE.exec(text)?.[1] ?? null, beforeImage: alts.some((a) => BEFORE_ALT.test(a)), afterImage,
      beforeCode: Boolean(p.beforeCode), afterCode: Boolean(p.afterCode), image: afterImage,
    };
  });
}

// Counts may carry thousands separators ("13,877", "13_877", "13 877"); a bare (\d+) read "13,877" as 13.
const COUNT_PASSED = /passed\W{0,4}(\d{1,3}(?:[,_ ]\d{3})+(?!\d)|\d+)/i;
const COUNT_FAILED = /failed\W{0,4}(\d{1,3}(?:[,_ ]\d{3})+(?!\d)|\d+)/i;
const toCount = (raw) => Number(raw.replace(/[,_ ]/g, ''));

/**
 * Check a report. `opts`: `{ types, head, cfg (proofConfig), reportDir, attachments (absolute paths) }`. Returns `{ errors,
 * warnings, counts: { passed, failed }, images }`; `proof publish` uploads the report either way and lists the errors in it.
 */
export function validateReport(text, { types, head, cfg, reportDir, attachments = [] }) {
  const errors = [];
  const warnings = [];
  const parsed = parseReport(text);
  const declared = [...types].sort();
  const need = (cond, msg) => { if (!cond) errors.push(msg); };

  need(!PLACEHOLDER.test(stripComments(text)), 'the report still has template placeholders (TODO, {{...}} or <...>): fill every one');
  need(parsed.fields['head sha']?.toLowerCase() === head, `"Head SHA:" must be the PR head ${head} (write ${HEAD_PLACEHOLDER} and the publish command fills it)`);
  const fieldTypes = (parsed.fields['change type'] || '').toLowerCase().split(/[\s,]+/).filter(Boolean).sort();
  need(fieldTypes.join(',') === declared.join(','), `"Change type:" must be ${declared.join(', ')} (the types given to the publish command), found ${fieldTypes.join(', ') || 'none'}`);
  const data = (parsed.fields.data || '').toLowerCase();
  need(DATA_SOURCES.includes(data), `"Data:" must be one of ${DATA_SOURCES.join(', ')}: proof runs the real code on test, fixture or local data, never production data`);
  need(data !== 'none' || declared.every((t) => t === 'ci'), '"Data: none" is only for a ci change; a ui, api or script change runs against fixture, local or test data');

  const section = (key) => {
    const s = parsed.sections.find((x) => x.title === norm(SECTION_TITLES[key]));
    if (!s) { errors.push(`missing section "## ${SECTION_TITLES[key]}"`); return null; }
    if (!words(s.body)) { errors.push(`section "## ${SECTION_TITLES[key]}" is empty`); return null; }
    return s;
  };

  const commands = section('commands');
  if (commands) need(/^\s*(?:[-*]|\d+[.)])\s+\S/m.test(commands.body) || hasFence(commands.body), 'section "## Commands run" lists no command');
  const results = section('results');
  const passed = COUNT_PASSED.exec(results?.body ?? '');
  const failed = COUNT_FAILED.exec(results?.body ?? '');
  if (results) need(passed && failed, 'section "## Results" needs "Passed: <n>" and "Failed: <n>"');
  const counts = { passed: passed ? toCount(passed[1]) : null, failed: failed ? toCount(failed[1]) : null };
  if (counts.failed > 0) warnings.push(`the report records ${counts.failed} failing check(s): fix them before the PR can merge`);

  const refs = imageRefs(text);
  const attached = new Set(attachments);
  for (const r of refs) {
    need(r.alt, `image ${r.dest} has no alt text`);
    if (isRemote(r.dest)) { errors.push(`image ${r.dest} is not a local file: attach screenshots with --attach, never link them`); continue; }
    need(attached.has(path.resolve(reportDir, r.dest)), `image ${r.dest} is referenced but not attached (--attach ${path.resolve(reportDir, r.dest)})`);
  }

  if (declared.includes('ui')) section('differences');
  if (declared.includes('api')) {
    const tests = section('tests');
    if (tests) need(/^\s*(?:[-*]|\d+[.)]|\|)\s*\S/m.test(tests.body), 'section "## Tests" lists no test with its result');
  }
  if (declared.includes('eval')) checkEvalRuns(section('evalRuns'), need);
  if (declared.includes('script')) {
    const s = section('transcript');
    if (s) need(hasFilledFence(s.body), `section "## ${SECTION_TITLES.transcript}" needs the real output of the script or its tests in a code block`);
  }
  if (declared.includes('ci')) {
    const out = section('output');
    if (out) need(hasFilledFence(out.body), 'section "## Output" needs the command output in a code block');
    const why = section('why');
    if (why) need(words(why.body).length >= 15, 'section "## Why no screenshot or flow applies" needs a one-line reason');
  }
  const captured = declared.filter((x) => x !== 'eval');
  const ba = captured.length ? section('beforeAfter') : null;
  if (ba) {
    // human rules 2027-01-01: the same test on the base (normally failing) and on the head (passing), captured by proof capture
    const parts = beforeAfterParts(ba.body);
    const where = `under "## ${SECTION_TITLES.beforeAfter}"`;
    need(parts.length > 0, `section "## ${SECTION_TITLES.beforeAfter}" needs one "###" part per changed behaviour, rendered by proof publish from b2a proof capture`);
    for (const p of parts) {
      need(p.test && COMMIT.test(p.test), `"### ${p.title}" ${where} needs a "Test:" line naming the test and the commit`);
      if (p.image) need(p.beforeImage, `"### ${p.title}" ${where} needs the e2e test's screenshot on the base (alt text "Before: ...") next to the one on the head`);
      else need(p.beforeCode && p.afterCode, `"### ${p.title}" ${where} needs the test output on the base and on the head, in code blocks under "Before...:" and "After...:"`);
    }
    if (declared.includes('ui')) {
      // the real backend (human approval of the #332 UI proof, 2027-01-01): one Setup line with the commits
      const setup = SETUP_LINE.exec(stripComments(ba.body))?.[1] ?? '';
      need(setup && COMMIT.test(setup), `section "## ${SECTION_TITLES.beforeAfter}" needs a "Setup:" line with the commits (proof capture --setup "..."): the UI base and head commits with the data-source flag, the backend repo and commit, the stores, how sign-in and seeding worked, and the ports`);
      const shots = parts.filter((p) => p.image).length;
      need(shots >= Math.max(1, cfg.types.ui.minAttachments), `section "## ${SECTION_TITLES.beforeAfter}" needs at least ${Math.max(1, cfg.types.ui.minAttachments)} part(s) with the e2e test's screenshots on the base and the head, one per changed screen and state (found ${shots})`);
      for (const r of imageRefs(ba.body)) {
        const word = FAKE_SOURCE.exec(r.alt);
        need(!word, `the caption "${r.alt}" says "${word?.[0]}": ui proof is the screenshot an e2e test takes of the scenario, never the app browsed on mock or demo data`);
      }
    }
    if (declared.some((x) => x !== 'ui' && x !== 'eval')) need(parts.some((p) => !p.image && p.beforeCode && p.afterCode), `section "## ${SECTION_TITLES.beforeAfter}" needs the ${declared.filter((x) => x !== 'ui' && x !== 'eval').join(' and ')} test output on the base and on the head (code blocks)`);
  }
  for (const t of declared) {
    for (const title of cfg.types[t].extraSections) {
      const s = parsed.sections.find((x) => x.title === norm(title));
      need(s && (words(s.body) || hasFence(s.body)), `missing or empty section "## ${title}" (required for ${t} by proof.types.${t}.extraSections)`);
    }
  }
  return { errors, warnings, counts, images: refs.length };
}

const RUNS = /(\d+)\s*\/\s*(\d+)/;

/**
 * The `## Eval runs` section: the gateway is the real one, and every scenario row holds failed/runs on the base and on
 * the head (the same number of runs each, at least one), so a fix for answers that vary between runs shows as a rate, not as one test.
 */
function checkEvalRuns(section, need) {
  if (!section) return;
  const gateway = /^\s*(?:[-*]\s+)?\**gateway\**\s*:\s*\**\s*(.+?)\s*$/im.exec(stripComments(section.body))?.[1] ?? '';
  need(/^real\b/i.test(gateway), 'section "## Eval runs" needs a "Gateway: real" line: eval proof runs against the real gateway, never a mock or a stub');
  const rows = stripComments(section.body).split('\n').filter((l) => /^\s*\|/.test(l)).map((l) => l.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim())).filter((c) => c.length >= 3 && RUNS.test(c[1]) && RUNS.test(c[3] ?? ''));
  need(rows.length > 0, 'section "## Eval runs" needs one table row per scenario with failed/runs before (base) and after (head), for example 79/200 and 0/200');
  for (const c of rows) {
    const [, bp, br] = RUNS.exec(c[1]);
    const [, ap, ar] = RUNS.exec(c[3]);
    need(Number(br) > 0 && Number(ar) > 0 && Number(bp) <= Number(br) && Number(ap) <= Number(ar), `"## Eval runs" row "${c[0]}": failed cannot exceed runs, and runs must be at least 1`);
    need(br === ar, `"## Eval runs" row "${c[0]}": before and after need the same number of runs (${br} and ${ar})`);
  }
}

/** Why an attachment's content must never be uploaded (an SVG is text, so it is scanned like the report), or null. */
export function unsafeAttachment(f) {
  if (path.extname(f).toLowerCase() !== '.svg') return null;
  let text;
  try { text = fs.readFileSync(f, 'utf8'); } catch { return null; }
  const { changed, left } = scrubText(text);
  return changed || left.length ? `SVG ${f} holds tokens or personal data (${[...Object.keys(changed || {}), ...left].join(', ')}): take the screenshot again from seeded local records` : null;
}

/** The report with a "## Proof problems" section before its first section, one line per problem; unchanged when there are none. */
export function withProblems(text, problems) {
  if (!problems.length) return text;
  const section = [
    '## Proof problems', '',
    'This report was uploaded with these problems. The PR approval is the proof approval: decide with them in mind.', '',
    ...problems.map((p) => `- ${p.replace(/\s+/g, ' ').replace(/</g, '&lt;')}`), '',
  ];
  const lines = String(text).split('\n');
  const at = lines.findIndex((l) => /^##\s/.test(l));
  lines.splice(at < 0 ? lines.length : at, 0, ...section);
  return lines.join('\n');
}

/** Check the attachment files: they exist, are an image or video type under the size caps, at most 50, no duplicates, no unsafe content. */
export function validateAttachments(files) {
  const errors = [];
  if (files.length > MAX_ATTACHMENTS) errors.push(`at most ${MAX_ATTACHMENTS} attachments (found ${files.length})`);
  if (new Set(files).size !== files.length) errors.push('an attachment is listed twice');
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    let stat;
    try { stat = fs.statSync(f); } catch { errors.push(`attachment ${f} does not exist`); continue; }
    if (!stat.isFile()) { errors.push(`attachment ${f} is not a file`); continue; }
    if (IMAGE_EXT.includes(ext)) {
      if (stat.size > MAX_IMAGE_BYTES) errors.push(`image ${f} is over 10 MB`);
      if (stat.size === 0) errors.push(`image ${f} is empty`);
      const unsafe = unsafeAttachment(f);
      if (unsafe) errors.push(unsafe);
    } else if (VIDEO_EXT.includes(ext)) {
      if (stat.size > MAX_VIDEO_BYTES) errors.push(`video ${f} is over 100 MB`);
    } else if (['.htm', '.html', '.xhtml'].includes(ext)) {
      errors.push(`attachment ${f}: an HTML file is never evidence (human rule 2027-01-01): proof is the test output and the e2e test's screenshots that proof capture takes`);
    } else {
      errors.push(`attachment ${f}: only images (${IMAGE_EXT.join(' ')}) and videos (${VIDEO_EXT.join(' ')}) are attached; put text in the report`);
    }
  }
  return errors;
}

const MASK = '[REDACTED]';
const SCRUBBERS = [
  { id: 'authorization', re: /(\bproxy-authorization|\bauthorization)(["']?\s*[:=]\s*["']?)(?:(?:bearer|basic|token)\s+)?[^\s"',}]+/gi, to: `$1$2${MASK}` },
  { id: 'cookie', re: /^([ \t]*["']?(?:set-)?cookie["']?[ \t]*[:=][ \t]*).+$/gim, to: `$1${MASK}` },
  { id: 'url-token', re: /([?&](?:access_?token|id_?token|refresh_?token|token|api_?key|key|secret|password|session(?:_?id)?|sid|signature|sig|code)=)[^&\s"')]+/gi, to: `$1${MASK}` },
  { id: 'json-secret', re: /("(?:password|passwd|secret|client_?secret|token|access_?token|refresh_?token|id_?token|api_?key|authorization|cookie|session(?:_?id)?)"\s*:\s*)"[^"]*"/gi, to: `$1"${MASK}"` },
  { id: 'phone', re: /(?<![\w.+])\+\d{1,3}(?:[\s.-]?\(?\d{2,5}\)?){2,4}(?!\w)/g, to: '[phone]' },
];

/**
 * Mask what must not leave the machine: authorization headers, cookies, token-like URL parameters and JSON fields,
 * emails (except example and noreply addresses), international phone numbers, internal hosts and private IPs. Secret
 * formats (`findSecrets`) are never masked silently: they are returned in `left`, and the caller refuses to publish.
 * Returns `{ text, changed: { <rule>: <count> } | null, left: [<secret rule id>] }`.
 */
export function scrubText(input) {
  let text = String(input);
  const changed = {};
  const count = (id) => { changed[id] = (changed[id] || 0) + 1; };
  for (const { id, re, to } of SCRUBBERS) {
    text = text.replace(re, (m) => {
      const out = m.replace(new RegExp(re.source, re.flags.replace('g', '')), to);
      if (out !== m) count(id);
      return out;
    });
  }
  const hits = findOrgData(text).filter((h) => ['email', 'internal-host', 'private-ip'].includes(h.id));
  for (const h of [...hits].sort((a, b) => b.index - a.index)) {
    text = `${text.slice(0, h.index)}[${h.id}]${text.slice(h.index + h.match.length)}`;
    count(h.id);
  }
  const left = [...new Set(findSecrets(text).map((s) => s.id))];
  return { text, changed: Object.keys(changed).length ? changed : null, left };
}
