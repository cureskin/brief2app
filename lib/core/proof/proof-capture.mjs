// `brief2app proof capture` (ADR-033, human rules 2027-01-01): the Before and after evidence of a verification report is
// captured by the CLI, never typed or drawn. One call runs one test command on the base (a temporary worktree at the
// base commit) and on the head worktree, records each side's commit, exit code, duration and the last lines of its
// output, copies the screenshots that side's run created, hashes everything, and appends one part to the PR's
// capture.json. `proof publish` renders the Before and after section from those records and refuses a report whose
// blocks or images do not match them. The output is never edited. An evidence-only test (`--evidence-test`) is copied
// into both worktrees for the run and removed after, so a non-happy-flow scenario is captured without being committed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { readJsonIfExists, sha256, sha256File, writeJson } from '../../util/fsutil.mjs';
import { assertValid } from '../../util/validate.mjs';
import { parsePrKey } from '../delivery/pr-threads.mjs';
import { IMAGE_EXT } from './proof-report.mjs';

export const CAPTURE_DEFAULTS = Object.freeze({ timeoutSec: 600, lines: 80 });
const runGit = (args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 64 << 20 });

/** The PR's proof folder in the run (capture.json and the captured screenshots live there). */
export const captureDir = (runDir, p) => path.join(runDir, 'artifacts', 'proof', `${p.owner}__${p.name}__${p.number}`);
export const captureFile = (runDir, p) => path.join(captureDir(runDir, p), 'capture.json');

/** Run `command` with `sh -c` in `cwd`: `{ exit, timedOut, durationMs, output }` (stdout and stderr together, the last `lines` lines, unedited). */
export function runTest(command, { cwd, timeoutSec = CAPTURE_DEFAULTS.timeoutSec, lines = CAPTURE_DEFAULTS.lines, env = process.env, now = Date.now }) {
  const start = now();
  const r = spawnSync('sh', ['-c', `exec 2>&1\n${command}`], { cwd, env, encoding: 'utf8', timeout: timeoutSec * 1000, maxBuffer: 256 << 20 });
  const durationMs = Math.max(0, now() - start);
  const all = String(r.stdout ?? '').replace(/\n$/, '').split('\n');
  const timedOut = r.error?.code === 'ETIMEDOUT' || (r.status === null && r.signal === 'SIGTERM');
  return { exit: timedOut ? null : (r.status ?? null), timedOut, durationMs, output: all.slice(-lines).join('\n') };
}

const PAGE_TEXT_MAX = 200000;

/** Files under `dir` (recursive) with one of `exts`, modified at or after `since` (ms). */
export function newFiles(dir, since, exts) {
  const out = [];
  const walk = (d) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else if (exts.includes(path.extname(e.name).toLowerCase()) && fs.statSync(f).mtimeMs >= since - 5) out.push(f);
    }
  };
  walk(dir);
  return out.sort();
}

/** Image files under `dir` (recursive) modified at or after `since` (ms). */
export function newImages(dir, since) {
  return newFiles(dir, since, IMAGE_EXT);
}

/**
 * Dependencies of the base worktree, the way the repo allows: nothing without a package.json; the head's node_modules
 * linked when the lockfile is the same on both sides; else the lockfile's own clean install (`npm ci`, `pnpm install
 * --frozen-lockfile`, `yarn install --frozen-lockfile`). Returns what it did.
 */
export function prepareDeps(headDir, baseDir, { exec = execFileSync, timeoutSec = CAPTURE_DEFAULTS.timeoutSec } = {}) {
  if (!fs.existsSync(path.join(baseDir, 'package.json'))) return 'none';
  const locks = [['package-lock.json', 'npm', ['ci', '--no-audit', '--no-fund']], ['npm-shrinkwrap.json', 'npm', ['ci', '--no-audit', '--no-fund']], ['pnpm-lock.yaml', 'pnpm', ['install', '--frozen-lockfile']], ['yarn.lock', 'yarn', ['install', '--frozen-lockfile']]];
  const lock = locks.find(([f]) => fs.existsSync(path.join(baseDir, f)));
  const headModules = path.join(headDir, 'node_modules');
  if (lock && fs.existsSync(headModules) && fs.existsSync(path.join(headDir, lock[0]))
    && sha256File(path.join(headDir, lock[0])) === sha256File(path.join(baseDir, lock[0]))) {
    fs.symlinkSync(headModules, path.join(baseDir, 'node_modules'), 'dir');
    return 'linked';
  }
  const [, cmd, args] = lock || [null, 'npm', ['install', '--no-audit', '--no-fund']];
  exec(cmd, args, { cwd: baseDir, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutSec * 1000, maxBuffer: 256 << 20 });
  return `${cmd} ${args.join(' ')}`;
}

const rel = (to, from) => path.relative(from, to).split(path.sep).join('/');

/**
 * Capture one Before and after part. `key` owner/repo#n; `test` the command (one test, or the e2e test of one scenario);
 * `worktree` the head worktree (clean, at the commit that is or will be the PR head); `base` the base ref or commit
 * (the caller resolves the PR base branch tip); `screenshots` a folder, relative to each side's worktree or absolute,
 * whose new images are copied; `evidenceTest` + `into`: a test file from outside the repo copied to `into` in both
 * worktrees for the run and removed after (never committed; refused when `into` is tracked); `noBehaviourChange` marks a
 * refactor or migration whose test passes on both sides; `setup` the one-line real-backend setup of a ui part (rendered
 * as the section's `Setup:` line); `fault` what a browser-side route fault in the evidence test produced (rendered as
 * "fault injected in the browser: ...", never the backend's behaviour). Returns the part appended to capture.json.
 */
export async function captureProof({
  runDir, key, test, worktree, base, title = null, screenshots = null, evidenceTest = null, into = null, noBehaviourChange = false,
  setup = null, fault = null, timeoutSec = CAPTURE_DEFAULTS.timeoutSec, lines = CAPTURE_DEFAULTS.lines, git = runGit, deps = prepareDeps, now = Date.now,
}) {
  const p = parsePrKey(key);
  if (!p) throw new Error(`not a PR key: ${key} (use owner/repo#n)`);
  if (!test) throw new Error('--test "<command>" is required: the command that runs the test of this part');
  if (!base) throw new Error('the base ref is required');
  if (Boolean(evidenceTest) !== Boolean(into)) throw new Error('--evidence-test and --into go together');
  const head = path.resolve(worktree);
  const headSha = String(git(['-C', head, 'rev-parse', 'HEAD'])).trim().toLowerCase();
  const dirty = String(git(['-C', head, 'status', '--porcelain', '--untracked-files=no'])).trim();
  if (dirty) throw new Error(`the head worktree has uncommitted changes: commit them first, the evidence must be of commit ${headSha.slice(0, 7)}`);
  const baseSha = String(git(['-C', head, 'rev-parse', `${base}^{commit}`])).trim().toLowerCase();
  let source = null;
  if (evidenceTest) {
    if (path.isAbsolute(into) || into.split(/[\\/]/).includes('..')) throw new Error(`--into ${into} must be a path inside the repo`);
    const tracked = String(git(['-C', head, 'ls-files', '--', into])).trim();
    if (tracked) throw new Error(`--into ${into} is tracked in the repo: an evidence-only test never replaces a committed file; pick a new path`);
    if (fs.existsSync(path.join(head, into))) throw new Error(`--into ${into} already exists in the head worktree: remove it or pick a new path`);
    source = fs.readFileSync(path.resolve(evidenceTest), 'utf8');
  }

  const dir = captureDir(runDir, p);
  const file = captureFile(runDir, p);
  const record = readJsonIfExists(file) || { pr: p.key, parts: [] };
  const id = (record.parts.at(-1)?.id ?? 0) + 1;
  fs.mkdirSync(path.join(dir, 'capture'), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-proof-base-'));
  const baseDir = path.join(tmp, 'base');
  const placed = [];
  const place = (cwd) => {
    const target = path.join(cwd, into);
    const made = fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, source);
    placed.push({ target, made, root: cwd });
  };
  const unplace = () => {
    for (const { target, made, root } of placed.splice(0)) {
      fs.rmSync(target, { force: true });
      // folders the copy created, when the run left them empty
      for (let d = path.dirname(target); made && d.startsWith(made) && d !== root; d = path.dirname(d)) {
        try { fs.rmdirSync(d); } catch { break; }
      }
    }
  };
  const side = (name, cwd, sha) => {
    if (source !== null) place(cwd);
    const start = now();
    const r = runTest(test, { cwd, timeoutSec, lines, now });
    const images = [];
    const pages = [];
    if (screenshots) {
      const shotDir = path.isAbsolute(screenshots) ? screenshots : path.join(cwd, screenshots);
      newImages(shotDir, start).forEach((img, i) => {
        const to = path.join(dir, 'capture', `${id}-${name}-${i + 1}${path.extname(img).toLowerCase()}`);
        fs.copyFileSync(img, to);
        images.push({ file: rel(to, dir), sha256: sha256File(to) });
      });
      // the page text the e2e test saved next to its screenshots (<name>.txt), read for the demo marker check
      newFiles(shotDir, start, ['.txt']).forEach((f, i) => {
        const to = path.join(dir, 'capture', `${id}-${name}-${i + 1}.txt`);
        fs.copyFileSync(f, to);
        pages.push({ file: rel(to, dir), sha256: sha256File(to), text: fs.readFileSync(to, 'utf8').slice(0, PAGE_TEXT_MAX) });
      });
    }
    unplace();
    return { sha, ...r, outputSha256: sha256(r.output), images, ...(pages.length ? { pages } : {}) };
  };
  let part;
  try {
    git(['-C', head, 'worktree', 'add', '--detach', baseDir, baseSha]);
    const depsDone = deps(head, baseDir, { timeoutSec });
    const before = side('before', baseDir, baseSha);
    const after = side('after', head, headSha);
    part = {
      id, title: title || test, test, createdAt: new Date(now()).toISOString(), deps: depsDone, noBehaviourChange: Boolean(noBehaviourChange),
      ...(setup ? { setup: String(setup).replace(/\s+/g, ' ').trim() } : {}),
      ...(fault ? { fault: String(fault).replace(/\s+/g, ' ').trim() } : {}),
      ...(source !== null ? { evidenceOnly: true, evidenceTest: { path: into, source, sha256: sha256(source) } } : {}),
      base: { ref: base, ...before }, head: after,
    };
  } finally {
    unplace();
    try { git(['-C', head, 'worktree', 'remove', '--force', baseDir]); } catch { /* already gone */ }
    try { git(['-C', head, 'worktree', 'prune']); } catch { /* best effort */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  for (const old of record.parts) if (!old.supersededBy && old.title === part.title && old.head?.sha === part.head.sha) old.supersededBy = part.id;
  record.parts.push(part);
  writeJson(file, assertValid('proof-capture.schema.json', record, 'proof capture'));
  return part;
}

/** A fence for `text`: three backticks, or tildes when a line of it starts with backticks. Null when both appear. */
function fenceFor(text) {
  const lines = String(text).split('\n');
  if (!lines.some((l) => /^\s*```/.test(l))) return '```';
  if (!lines.some((l) => /^\s*~~~/.test(l))) return '~~~';
  return null;
}

const secs = (ms) => `${(ms / 1000).toFixed(1)} s`;
const exitText = (s) => (s.timedOut ? 'timed out' : `exit ${s.exit}`);

/**
 * The problems of the head's capture parts before they can be published: the test must pass on the head, and fail on
 * the base unless the part is marked `noBehaviourChange` (both pass then); an output must fit in a fenced block.
 */
export function partProblems(part, { demoMarkers = [] } = {}) {
  const errors = [];
  const name = `capture ${part.id} ("${part.title}")`;
  if (part.head.exit !== 0) errors.push(`${name}: the test does not pass on the head (${exitText(part.head)}): fix it and capture again`);
  if (part.noBehaviourChange) {
    if (part.base.exit !== 0) errors.push(`${name}: marked no behaviour change, but the test fails on the base (${exitText(part.base)})`);
  } else if (part.base.exit === 0) {
    errors.push(`${name}: the test passes on the base too, so it does not show the change: capture a test that fails on the base, or pass --no-behaviour-change for a refactor or migration`);
  }
  // no demo or sample data mode (human review 2027-01-01): a ui capture's page text and output must not show a demo marker
  const markers = (demoMarkers || []).filter(Boolean);
  for (const [label, s] of [['base', part.base], ['head', part.head]]) {
    if (!s.images.length) continue;
    const texts = [s.output, ...(s.pages || []).map((pg) => pg.text)].join('\n').toLowerCase();
    const hit = markers.find((m) => texts.includes(String(m).toLowerCase()));
    if (hit) errors.push(`${name}: the ${label} run shows the demo marker "${hit}": ui evidence comes from the app running on its real data source with every feature on, never a demo or sample data mode; fix the setup and capture again`);
  }
  return errors;
}

/** The `## Before and after` section rendered from the head's capture parts (paths of images relative to `reportDir`). */
export function renderBeforeAfter(parts, { dir, reportDir }) {
  const out = ['## Before and after', ''];
  // the real-backend setup of the ui parts (human approval of the #332 UI proof, 2027-01-01): one Setup line first
  const setups = [...new Set(parts.map((x) => x.setup).filter(Boolean))];
  if (setups.length) out.push(`Setup: ${setups.join('; ')}`, '');
  for (const part of parts) {
    const b = part.base;
    const h = part.head;
    out.push(`### ${part.title}`, '');
    out.push(`Test: \`${part.test}\` at ${h.sha.slice(0, 7)} (base ${b.sha.slice(0, 7)})${part.noBehaviourChange ? ', no behaviour change' : ''}`, '');
    if (part.fault) out.push(`fault injected in the browser: ${part.fault} (produced by the evidence test, not the backend's behaviour)`, '');
    if (part.evidenceOnly) {
      const fence = fenceFor(part.evidenceTest.source) || '~~~~';
      out.push(`Evidence-only test (not committed): \`${part.evidenceTest.path}\``, '', '<details><summary>Test source</summary>', '', fence, part.evidenceTest.source.replace(/\n$/, ''), fence, '', '</details>', '');
    }
    // side by side (human review 2027-01-01): one table, the evidence in the first row, the results in the second
    const cell = (side, s) => [
      ...s.images.map((img, i) => `![${side}: ${part.title.replace(/[[\]|]/g, '')} (${i + 1})](${rel(path.join(dir, img.file), reportDir)})`),
      ...(s.images.length ? [] : [`<pre>${cellText(s.output)}</pre>`]),
    ].join('<br>');
    const result = (s) => `exit ${s.timedOut ? 'none (timed out)' : s.exit}, ${secs(s.durationMs)}${s.images.length ? `<br><pre>${cellText(s.output)}</pre>` : ''}`;
    const baseName = String(b.ref || 'base').replace(/^origin\//, '').replace(/\|/g, '');
    out.push(
      `| Before (${baseName} ${b.sha.slice(0, 7)}) | After (head ${h.sha.slice(0, 7)}) |`,
      '| --- | --- |',
      `| ${cell('Before', b)} | ${cell('After', h)} |`,
      `| ${result(b)} | ${result(h)} |`,
      '',
    );
  }
  return out.join('\n');
}

/** Output for a table cell: HTML-escaped (the pipe too) with `<br>` for line breaks, so it stays one row. */
export function cellText(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '&#124;').replace(/\r?\n/g, '<br>');
}
const uncell = (text) => String(text).replace(/<br>/g, '\n').replace(/&#124;/g, '|').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

/** Fenced block contents (outside the evidence `<details>` source) and image destinations of a Markdown text. */
function blocksAndImages(text) {
  const blocks = [];
  const images = [];
  let fence = null;
  let buf = [];
  for (const line of String(text).split('\n')) {
    const f = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && !line.trim().slice(f[1].length)) { blocks.push(buf.join('\n')); fence = null; buf = []; } else buf.push(line);
      continue;
    }
    if (f) { fence = f[1]; continue; }
    for (const m of line.matchAll(/<pre>([\s\S]*?)<\/pre>/g)) blocks.push(uncell(m[1]));
    for (const m of line.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g)) images.push(m[1]);
  }
  return { blocks, images };
}

/**
 * Put the captured Before and after section into `text` for `head`. A `## Before and after` the developer left in the
 * report (the template's placeholder, or an earlier render) is checked first: each code block must be a captured
 * output, test source or rendered text of this head and each image a captured image (sha256), else the report is
 * refused: a hand-written log or a drawn screenshot is never published. Returns `{ text, attachments, errors }`.
 */
export function applyCapture({ text, head, runDir, p, reportDir, demoMarkers = [] }) {
  const dir = captureDir(runDir, p);
  const record = readJsonIfExists(captureFile(runDir, p));
  const parts = (record?.parts || []).filter((x) => x.head?.sha === head && !x.supersededBy);
  const errors = [];
  if (!parts.length) return { text, attachments: [], errors: [`no proof capture for the head ${head.slice(0, 7)}: run b2a proof capture for each part (the Before and after is captured, never written)`] };
  const warnings = [];
  for (const part of parts) {
    errors.push(...partProblems(part, { demoMarkers }));
    if ((part.base.images.length || part.head.images.length) && !part.head.pages?.length) {
      warnings.push(`capture ${part.id} ("${part.title}") has screenshots but no page text: have the e2e test save the page text next to each screenshot (<name>.txt) or assert that no demo marker is shown, and look at every image before publishing`);
    }
  }
  const outputs = new Set(parts.flatMap((x) => [x.base.outputSha256, x.head.outputSha256, ...(x.evidenceTest ? [sha256(x.evidenceTest.source.replace(/\n$/, ''))] : [])]));
  const imageHashes = new Set(parts.flatMap((x) => [...x.base.images, ...x.head.images].map((i) => i.sha256)));
  const section = renderBeforeAfter(parts, { dir, reportDir });
  const lines = String(text).split('\n');
  const start = lines.findIndex((l) => /^##\s+before and after\s*#*\s*$/i.test(l.trim()));
  let rest = lines;
  if (start >= 0) {
    let end = lines.findIndex((l, i) => i > start && /^##\s+\S/.test(l));
    if (end < 0) end = lines.length;
    const body = lines.slice(start + 1, end).join('\n');
    rest = [...lines.slice(0, start), ...lines.slice(end)];
    const kept = body.replace(/<!--[\s\S]*?-->/g, '').trim();
    if (kept && `## Before and after\n${body}`.trim() !== section.trim()) {
      const before = errors.length;
      const { blocks, images } = blocksAndImages(kept);
      for (const b of blocks) if (!outputs.has(sha256(b))) errors.push(`a code block under "## Before and after" is not a captured output of ${head.slice(0, 7)}: a log is captured by proof capture, never typed or edited`);
      for (const d of images) {
        const f = path.resolve(reportDir, d);
        if (!fs.existsSync(f) || !imageHashes.has(sha256File(f))) errors.push(`image ${d} under "## Before and after" is not a screenshot proof capture took for ${head.slice(0, 7)}`);
      }
      if (errors.length === before) errors.push('the "## Before and after" section is rendered by proof publish from proof capture: leave only the template comment there and write your summary in the other sections');
    }
  }
  const attachments = parts.flatMap((x) => [...x.base.images, ...x.head.images].map((i) => path.join(dir, i.file)));
  return { text: `${rest.join('\n').replace(/\s*$/, '')}\n\n${section}`, attachments, errors, warnings, imageHashes, tests: parts.map((x) => x.test) };
}
