// Self-improvement: save retros locally, prepare a change in a temp clone, open the PR.
// Nothing leaves the machine before G5 is approved (enforced in bin: improve open-pr).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeJson, readJsonIfExists, atomicWrite } from '../../util/fsutil.mjs';
import { childEnv } from '../delivery/gh-auth.mjs';
import { ORG_LAYERS, parseRef, parseYamlSafe, validateLayer } from '../config/resolve.mjs';
import { PR_LABEL, PR_LABEL_COLOR, PR_LABEL_DESCRIPTION, labelCreateCommand } from '../delivery/pr-label.mjs';

export const retrosDir = (home = os.homedir()) => path.join(home, '.brief2app', 'retros');

export function saveLocal(retro, { home } = {}) {
  const dir = path.join(retrosDir(home), retro.runId);
  writeJson(path.join(dir, 'retro.json'), retro);
  for (const p of retro.proposals) if (p.patch) atomicWrite(path.join(dir, `${p.slug}.patch`), p.patch);
  return dir;
}

/** Most recent N retros (by run id, which sorts by time). */
export function recentRetros({ home, limit = 10 } = {}) {
  const dir = retrosDir(home);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).sort().reverse().slice(0, limit)
    .map((id) => readJsonIfExists(path.join(dir, id, 'retro.json')))
    .filter(Boolean);
}

export function branchName(slug, date = new Date()) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) throw new Error(`invalid slug ${slug}`);
  return `improve/${date.toISOString().slice(0, 10).replace(/-/g, '')}-${slug}`;
}

export const digest = (s) => createHash('sha256').update(s).digest('hex');

// Env names that look like credentials; stripped before running patch-controlled code.
const SECRET_ENV = /TOKEN|SECRET|PASSW|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|^AWS_|^AZURE_|^GOOGLE_APPLICATION/i;

/** Env for untrusted proposal checks: no credentials, and gh pointed at an empty config dir. */
export function checkEnv(base = process.env, ghConfigDir) {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !SECRET_ENV.test(k)));
  return { ...env, GH_CONFIG_DIR: ghConfigDir, GIT_TERMINAL_PROMPT: '0' };
}

function run(cmd, args, opts) {
  return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 600_000, ...opts });
}

/** Stage everything and diff it against the base commit. */
function staged(dir, base, env, exec) {
  exec('git', ['-C', dir, 'add', '-A'], { env });
  return exec('git', ['-C', dir, 'diff', '--cached', base], { env });
}

/**
 * Clone target, branch, apply patch, run tests and plugin validation.
 * Only the clone gets credentials. Checks run patch-controlled code, so they run in a copy of the
 * clone, and the clone (which open-pr publishes from) must be unchanged afterwards.
 * @returns {{dir, branch, base, diff, checks: {name, passed, output}[]}}
 */
export function prepare({ target, proposal, creds, exec = run, tmpRoot = os.tmpdir() }) {
  if (!proposal.patch) throw new Error(`proposal ${proposal.slug} has no patch`);
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'b2a-improve-'));
  exec('gh', ['repo', 'clone', target, dir, '--', '--depth', '50'], { env: childEnv(creds) });
  // ponytail: env-strip only, no sandbox (HOME, keychain and network stay reachable); see docs/SECURITY.md.
  const env = checkEnv(process.env, path.join(dir, '..', `${path.basename(dir)}.gh`));
  const branch = branchName(proposal.slug);
  exec('git', ['-C', dir, 'checkout', '-b', branch], { env });
  const base = exec('git', ['-C', dir, 'rev-parse', 'HEAD'], { env }).trim();
  const patchFile = path.join(dir, '..', `${path.basename(dir)}.patch`);
  fs.writeFileSync(patchFile, proposal.patch);
  exec('git', ['-C', dir, 'apply', '--whitespace=nowarn', patchFile], { env });
  const diff = staged(dir, base, env, exec);
  const work = fs.mkdtempSync(path.join(tmpRoot, 'b2a-check-'));
  fs.cpSync(dir, work, { recursive: true, verbatimSymlinks: true });
  const checks = [];
  for (const [name, cmd, args] of [
    ['npm ci', 'npm', ['ci', '--no-audit', '--no-fund']],
    ['npm test', 'npm', ['test']],
    ['claude plugin validate --strict', 'claude', ['plugin', 'validate', '--strict', '.']],
  ]) {
    try {
      const output = exec(cmd, args, { cwd: work, env });
      checks.push({ name, passed: true, output: output.slice(-2000) });
    } catch (err) {
      checks.push({ name, passed: false, output: String(err.stdout || '').slice(-1000) + String(err.stderr || err.message).slice(-1000) });
      if (name === 'npm ci') break;
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  if (exec('git', ['-C', dir, 'rev-parse', 'HEAD'], { env }).trim() !== base || staged(dir, base, env, exec) !== diff) {
    throw new Error(`the checks changed the prepared repository ${dir}; checks must not modify it`);
  }
  return { dir, branch, base, diff, checks };
}

/**
 * The diff to publish, always from the prepared base: staged changes before open-pr commits,
 * the saved commit after. Rejects any extra commit between base and what would be published.
 */
export function currentDiff(dir, base, commit, exec = run) {
  if (!base) throw new Error('the prepared record has no base commit; re-run improve prepare');
  const env = checkEnv(process.env, os.devNull);
  const rev = (r) => exec('git', ['-C', dir, 'rev-parse', r], { env }).trim();
  if (!commit) {
    if (rev('HEAD') !== base) throw new Error(`workdir HEAD moved off the prepared base ${base}`);
    return exec('git', ['-C', dir, 'diff', '--cached', base], { env });
  }
  if (rev('HEAD') !== commit) throw new Error(`workdir HEAD is not the prepared commit ${commit}`);
  if (rev(`${commit}^`) !== base) throw new Error(`commit ${commit} is not directly on the prepared base ${base}`);
  return exec('git', ['-C', dir, 'diff', base, commit], { env });
}

export function prBody(proposal, checks) {
  return [
    '## Problem',
    proposal.rationale,
    '',
    '## Change',
    `Files: ${proposal.files.map((f) => `\`${f}\``).join(', ')}`,
    '',
    '## Expected effect',
    proposal.expectedEffect || 'See problem statement.',
    '',
    '## How it was tested',
    ...checks.map((c) => `- ${c.passed ? '✅' : '❌'} \`${c.name}\``),
    '',
    'Proposed by the brief2app retro agent and reviewed by a developer before submission.',
  ].join('\n');
}

const errorText = (err) => `${err?.stderr ?? ''}\n${err?.message ?? ''}`;
const isLabelError = (err) => /label/i.test(errorText(err));

/**
 * `gh pr create` with the brief2app label (human decision 2026-12-31, ADR-039), never without it. `labels` (the
 * self-improvement and scope labels) come after it. A label error (a label missing on the target, or one the user may not
 * apply) first creates the labels (`already exists` is fine), then retries with the labels that could be created, then
 * with brief2app alone, and records the labels it dropped in `state.droppedLabels`. When brief2app itself cannot be
 * applied it throws, with the commit and push kept in `state` so the run resumes: an unlabelled PR is never opened.
 */
function createLabelledPr({ base, labels, target, dir, env, exec, state }) {
  const wanted = [PR_LABEL, ...labels.filter((l) => l !== PR_LABEL)];
  const create = (names) => exec('gh', [...base, ...names.flatMap((l) => ['--label', l])], { cwd: dir, env }).trim();
  try {
    return create(wanted);
  } catch (err) {
    if (!isLabelError(err)) throw err;
  }
  const failed = new Set();
  for (const name of wanted) {
    const args = ['label', 'create', name, '--repo', target, ...(name === PR_LABEL ? ['--color', PR_LABEL_COLOR, '--description', PR_LABEL_DESCRIPTION] : [])];
    try {
      exec('gh', args, { cwd: dir, env });
    } catch (err) {
      if (!/already exists/i.test(errorText(err))) failed.add(name);
    }
  }
  const attempts = [wanted.filter((l) => l === PR_LABEL || !failed.has(l)), [PR_LABEL]].filter((names, i, all) => i === 0 || names.length !== all[0].length);
  let last;
  for (const names of attempts) {
    try {
      const url = create(names);
      const dropped = wanted.filter((l) => !names.includes(l));
      if (dropped.length) state.droppedLabels = dropped;
      return url;
    } catch (err) {
      if (!isLabelError(err)) throw err;
      last = err;
    }
  }
  throw new Error(`could not open the pull request with the ${PR_LABEL} label on ${target}: ${errorText(last).trim().split('\n').filter(Boolean).at(-1)}. The commit is pushed and kept, so run improve open-pr again after the label exists and you may apply it (${labelCreateCommand(target)}); a pull request is never opened without it`, { cause: last });
}

/**
 * Commit, push (target or fork) and open the PR. Returns PR URL.
 * Resumable: progress (commit, pushed, url) is written to `state` and persisted via `save` after
 * each step, so a retry skips what already happened.
 */
export function openPr({ dir, branch, target, fork, title, body, creds, exec = run, state = {}, save = () => {}, labels = ['self-improvement', 'scope:generic'] }) {
  if (state.url) return state.url;
  const env = childEnv(creds);
  if (!state.commit) {
    const plain = checkEnv(process.env, os.devNull); // committing needs no credentials
    exec('git', ['-C', dir, 'commit', '-m', title], { env: plain });
    state.commit = exec('git', ['-C', dir, 'rev-parse', 'HEAD'], { env: plain }).trim();
    save(state);
  }
  const headOwner = (fork || target).split('/')[0];
  if (!state.pushed) {
    if (fork) exec('gh', ['repo', 'fork', target, '--clone=false'], { env });
    // gh as a per-command credential helper: works with GH_TOKEN alone; token never in argv or URL.
    exec('git', ['-C', dir, '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
      'push', `https://github.com/${fork || target}.git`, `${branch}:${branch}`], { env });
    state.pushed = true;
    save(state);
  }
  const base = ['pr', 'create', '--repo', target, '--head', `${headOwner}:${branch}`, '--title', title, '--body', body];
  state.url = createLabelledPr({ base, labels, target, dir, env, exec, state });
  save(state);
  return state.url;
}

// ---- org-scoped proposals: update the org config where it lives ----

/**
 * Where an org-scoped proposal goes: the top-level org config the run loaded.
 * A local file is updated in place; a github: ref gets a PR. Managed (admin) files and
 * https URLs cannot be changed from here.
 * @returns {{kind:'local', path} | {kind:'github', owner, repo, path, ref} | {kind:'none', reason}}
 */
export function orgTarget(sources = [], projectRoot = process.cwd()) {
  const top = sources.find((s) => ORG_LAYERS.includes(s.layer) && s.sha256);
  if (!top) return { kind: 'none', reason: 'no org config file or github: ref was loaded (managed and default configs are not updated by brief2app)' };
  const ref = parseRef(top.ref, projectRoot);
  if (ref.kind === 'url') return { kind: 'none', reason: `org config is an https URL (${ref.url}); propose the change to its owner` };
  if (ref.pin || top.pin) return { kind: 'none', reason: `org config ${ref.raw} is pinned by sha256; update it and the pin by hand` };
  return ref;
}

/** Apply a proposal patch written against `org-config.yaml`; the result must be a valid org config. */
export function applyOrgPatch(current, patch, { exec = run, tmpRoot = os.tmpdir() } = {}) {
  if (!patch) throw new Error('org proposal has no patch');
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'b2a-org-'));
  try {
    fs.writeFileSync(path.join(dir, 'org-config.yaml'), current);
    fs.writeFileSync(path.join(dir, 'p.patch'), patch);
    exec('git', ['apply', '--whitespace=nowarn', '--include=org-config.yaml', 'p.patch'], { cwd: dir, env: checkEnv(process.env, os.devNull) });
    const next = fs.readFileSync(path.join(dir, 'org-config.yaml'), 'utf8');
    if (next === current) throw new Error('org proposal patch changed nothing in org-config.yaml');
    validateLayer(parseYamlSafe(next, 'proposed org config'), 'proposed org config');
    let diff = '';
    fs.mkdirSync(path.join(dir, 'before'));
    fs.writeFileSync(path.join(dir, 'before', 'org-config.yaml'), current);
    try {
      exec('git', ['diff', '--no-index', '--no-color', 'before/org-config.yaml', 'org-config.yaml'], { cwd: dir, env: checkEnv(process.env, os.devNull) });
    } catch (err) {
      diff = String(err.stdout || ''); // exit 1 = files differ
    }
    return { next, diff };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** github: org config: clone, branch, write the patched file, stage. Same G5 binding as plugin PRs. */
export function prepareOrgPr({ target, proposal, creds, exec = run, tmpRoot = os.tmpdir() }) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'b2a-orgpr-'));
  exec('gh', ['repo', 'clone', `${target.owner}/${target.repo}`, dir, '--', '--depth', '50', ...(target.ref ? ['--branch', target.ref] : [])], { env: childEnv(creds) });
  const env = checkEnv(process.env, os.devNull);
  const branch = branchName(proposal.slug);
  exec('git', ['-C', dir, 'checkout', '-b', branch], { env });
  const base = exec('git', ['-C', dir, 'rev-parse', 'HEAD'], { env }).trim();
  const file = path.join(dir, target.path);
  const { next } = applyOrgPatch(fs.readFileSync(file, 'utf8'), proposal.patch, { exec, tmpRoot });
  fs.writeFileSync(file, next);
  const diff = staged(dir, base, env, exec);
  return { dir, branch, base, diff, checks: [{ name: 'org config schema', passed: true, output: '' }] };
}
