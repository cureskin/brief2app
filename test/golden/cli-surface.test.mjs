// Characterization of the CLI surface (restructure commit 1): the command list, the `help` text, and how each command
// answers with no arguments and with an unknown action (exit code and first line). The restructure keeps all of it
// byte-identical, except the one reviewed help change of the command-metadata commit. Regenerate with UPDATE_GOLDEN=1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, cli } from '../helpers.mjs';

const GOLDEN = path.join(ROOT, 'test', 'golden');
const SURFACE = path.join(GOLDEN, 'cli-surface.json');
const HELP = path.join(GOLDEN, 'help.txt');
const update = process.env.UPDATE_GOLDEN === '1';
const COMMANDS = [
  'init-run', 'resume', 'next', 'step', 'record-artifact', 'validate', 'gaps', 'plan', 'gate', 'approve', 'parallelism', 'review-scope',
  'request-size', 'impact', 'human-prs', 'affected', 'onboard', 'adr', 'compliance', 'sarif', 'port', 'agents-health', 'lessons', 'agents',
  'setup', 'runtimes', 'watch-prs', 'pr-digest', 'pr-threads', 'resolve-thread', 'proof', 'budget', 'cost', 'telemetry', 'models', 'status',
  'finish', 'config', 'profiles', 'opencode', 'improve', 'gh', 'ci', 'retro', 'engines', 'version', 'help',
];

function isolated(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-golden-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = {
    B2A_CACHE_DIR: path.join(dir, '.cache'), B2A_DATA_DIR: path.join(dir, '.plugin-data'), B2A_MANAGED_DIR: path.join(dir, '.managed'),
    B2A_ENGINES_OFFLINE: '1', B2A_NO_BACKOFF: '1', B2A_SCF_DIR: path.join(dir, '.scf'), B2A_SESSION: 'golden', B2A_RUNTIME: 'claude-code',
    HOME: dir,
  };
  return { dir, env };
}

const firstLine = (s, dir) => String(s ?? '').split('\n')[0].split(dir).join('<tmp>');

function probe(dir, env, args) {
  const r = cli(dir, args, env);
  return { code: r.code, stdout: firstLine(r.stdout, dir), stderr: firstLine(r.stderr, dir) };
}

test('the CLI answers every command the same way with no arguments and with an unknown action', (t) => {
  const { dir, env } = isolated(t);
  const surface = {};
  for (const c of COMMANDS) {
    if (c === 'help') { surface[c] = { none: probe(dir, env, [c]).code }; continue; }
    const none = probe(dir, env, [c]);
    const bogus = probe(dir, env, [c, '__unknown__']);
    if (c === 'version') { none.stdout = '{'; bogus.stdout = '{'; }
    surface[c] = { none, bogus };
  }
  surface['<unknown command>'] = probe(dir, env, ['no-such-command']);
  if (update) fs.writeFileSync(SURFACE, `${JSON.stringify(surface, null, 2)}\n`);
  assert.deepEqual(surface, JSON.parse(fs.readFileSync(SURFACE, 'utf8')));
  assert.equal(surface['<unknown command>'].code, 64);
});

test('the help text lists every command and is unchanged', (t) => {
  const { dir, env } = isolated(t);
  const help = cli(dir, ['help'], env).stdout.replace(/^brief2app \S+/, 'brief2app <version>');
  if (update) fs.writeFileSync(HELP, help);
  assert.equal(help, fs.readFileSync(HELP, 'utf8'));
  const HIDDEN = ['ci']; // maintainer tooling: callable, not listed (lib/cli/commands/internal)
  for (const c of COMMANDS.filter((x) => x !== 'help' && !HIDDEN.includes(x))) assert.match(help, new RegExp(`(^|\\s|\\|)${c}( |\\||$)`, 'm'), c);
});
