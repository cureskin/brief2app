// Replays the guard decision corpus (guard-decisions.jsonl) through both hosts: the Claude Code hook scripts (JSON on stdin,
// hookSpecificOutput on stdout) and the opencode plugin (`execute.before` throws, session idle re-prompts). One corpus line is
// one tool call or stop event and the decision every host must give, with the exact reason text. The fixtures are real
// folders (a run folder with a G2 approval, git repos with a GitHub origin); `gh` is a fake script on PATH, and no test
// reaches the network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { ROOT, FIX, forgetLookups } from '../helpers.mjs';
import * as opencodePlugin from '../../lib/hosts/opencode/plugin.mjs';

const RUN_ID = '20270101-200211-fbd8ea';
const HOOKS = path.join(ROOT, 'hooks', 'scripts');
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore', env: { ...process.env, ...GIT_ENV } });
const write = (f, text) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const editJson = (f, fn) => { const j = readJson(f); fn(j); fs.writeFileSync(f, JSON.stringify(j, null, 2)); };

function repo(dir, origin) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  if (origin) git(dir, 'remote', 'add', 'origin', origin);
  write(path.join(dir, 'README.md'), 'x\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'init');
}

const FIXTURES = {
  norun: () => {},
  pre: (root, run) => fs.rmSync(path.join(run, 'approvals.jsonl')),
  g2: () => {},
  stop: (root) => write(path.join(root, '.brief2app', 'STOP'), ''),
  corrupt: (root) => write(path.join(root, '.brief2app', 'active-run'), 'not-a-run\n'),
  nostate: (root, run) => fs.rmSync(path.join(run, 'run-state.json')),
  locked: (root, run) => {
    editJson(path.join(run, 'effective-config.json'), (e) => { e.config.locked = ['frameworks']; e.config.licensing = { denylist: ['GPL-3.0'] }; });
    editJson(path.join(run, 'artifacts', 'architecture.json'), (a) => { a.dependencies = [{ name: 'left-pad', license: 'MIT', purpose: 'x' }, { name: 'gplpkg', license: 'GPL-3.0', purpose: 'x' }]; });
  },
  budget: (root, run) => editJson(path.join(run, 'effective-config.json'), (e) => { e.config.budgets = { perRunUsdMax: 0.5 }; }),
  'budget-warn': (root, run) => editJson(path.join(run, 'effective-config.json'), (e) => { e.config.budgets = { perRunUsdMax: 0.85 }; }),
  improve: (root, run) => {
    write(path.join(run, 'improve.json'), JSON.stringify({ target: 'flash/brief2app', fork: 'me/brief2app' }));
    editJson(path.join(run, 'effective-config.json'), (e) => { e.config.selfImprove = { mode: 'on' }; });
  },
  noorigin: (root) => git(root, 'remote', 'remove', 'origin'),
  outputs: (root, run) => {
    fs.copyFileSync(path.join(FIX, 'valid', 'qa-report.json'), path.join(run, 'artifacts', 'qa-report.json'));
    write(path.join(run, 'artifacts', 'qa-bad.json'), '{}');
    write(path.join(run, 'artifacts', 'broken.json'), '{oops');
    write(path.join(run, 'artifacts', 'notes.txt'), 'x');
    write(path.join(run, 'artifacts', 'qa-report-notes.txt'), 'x');
    write(path.join(run, 'artifacts', 'qa-report-broken.json'), '{oops');
  },
  fixing: (root, run) => editJson(path.join(run, 'artifacts', 'pr-tracker.json'), (t) => { t.prs['example-org/api#1'] = { state: 'open', developer: 'developer', fixing: { since: '2027-01-01T00:00:00Z' } }; }),
  usage: () => {},
  multi: (root) => {
    fs.rmSync(path.join(root, '.git'), { recursive: true, force: true });
    repo(path.join(root, 'api'), 'https://github.com/acme/api.git');
    repo(path.join(root, 'web'), 'git@github.com:acme/web.git');
  },
};
export const FIXTURE_NAMES = Object.keys(FIXTURES);

const FAKE_GH = `#!/bin/sh
case "$*" in
  "label list"*) echo brief2app ;;
  "api repos/"*) [ -n "$FAKE_GH_FAIL" ] && exit 1; echo "$FAKE_GH_PARENT" ;;
  "pr view"*) echo "$FAKE_GH_HEAD" ;;
esac
exit 0
`;

/** The folders the fixtures live in, created once: { tmp, bin, scratch, nongit, roots: {name: {root, wt, run}} }. */
export function workspace() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'b2a-corpus-')));
  const bin = path.join(tmp, 'bin');
  write(path.join(bin, 'gh'), FAKE_GH);
  fs.chmodSync(path.join(bin, 'gh'), 0o755);
  const scratch = path.join(tmp, 'scratch-repo');
  repo(scratch, 'https://github.com/other/scratch.git');
  const nongit = path.join(tmp, 'plain-dir');
  fs.mkdirSync(nongit);
  const asText = (...entries) => `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
  write(path.join(tmp, 'transcripts', 'open-shell.jsonl'), asText(
    { type: 'assistant', timestamp: '2027-01-01T10:00:00Z', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm start' } }] } },
    { type: 'user', timestamp: '2027-01-01T10:00:01Z', toolUseResult: { backgroundTaskId: 'bg1' }, message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'Command running in background with ID: bg1' }] } },
  ));
  write(path.join(tmp, 'transcripts', 'usage.jsonl'), asText(
    { type: 'assistant', timestamp: '2027-01-01T10:00:00Z', message: { id: 'm1', model: 'claude-sonnet-4-5', usage: { input_tokens: 1000, output_tokens: 100 }, content: [] } },
  ));
  const roots = {};
  for (const [name, setup] of Object.entries(FIXTURES)) {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, '.brief2app', 'runs'), { recursive: true });
    const run = path.join(root, '.brief2app', 'runs', RUN_ID);
    if (name !== 'norun') {
      fs.cpSync(path.join(FIX, 'run-v0.42', RUN_ID), run, { recursive: true });
      write(path.join(root, '.brief2app', 'active-run'), `${RUN_ID}\n`);
    }
    repo(root, 'https://github.com/acme/app.git');
    fs.mkdirSync(path.join(root, 'sub'));
    git(root, 'config', 'alias.pp', 'push');
    git(root, 'worktree', 'add', '-q', path.join(tmp, `${name}-wt`), '-b', 'wt-branch');
    setup(root, run);
    roots[name] = { root, wt: path.join(tmp, `${name}-wt`), run };
  }
  return { tmp, bin, scratch, nongit, roots, cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }) };
}

const fill = (s, w, fx) => String(s)
  .replaceAll('{{ROOT}}', w.roots[fx].root).replaceAll('{{WT}}', w.roots[fx].wt).replaceAll('{{RUN}}', w.roots[fx].run)
  .replaceAll('{{FAKE_GH_TOKEN}}', `ghp_${'z'.repeat(36)}`).replaceAll('{{PLUGIN}}', ROOT).replaceAll('{{SCRATCH}}', w.scratch).replaceAll('{{NONGIT}}', w.nongit).replaceAll('{{TMP}}', w.tmp);
const fillDeep = (v, w, fx) => (typeof v === 'string' ? fill(v, w, fx) : Array.isArray(v) ? v.map((x) => fillDeep(x, w, fx)) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillDeep(x, w, fx)])) : v);
export const mask = (text, w) => String(text ?? '').replaceAll(w.tmp, '<tmp>');

/** The environment every hook runs with (and the test process itself, for the in-process opencode path). */
export function hookEnv(w, line) {
  forgetLookups();
  const env = { ...process.env, ...GIT_ENV, PATH: `${w.bin}:${process.env.PATH}`, CLAUDE_PROJECT_DIR: w.roots[line.fx].root, B2A_RUNTIME: 'claude-code', FAKE_GH_PARENT: line.ghParent ?? '', FAKE_GH_HEAD: line.ghHead ?? '', FAKE_GH_FAIL: line.ghFail ? '1' : '' };
  for (const k of ['GH_REPO', 'GH_HOST', 'B2A_PROJECT_DIR', 'OPENCODE_SESSION_ID', 'OPENCODE']) delete env[k];
  return { ...env, ...(line.env ?? {}) };
}

/** A line's tool call as Claude Code sends it. */
export function claudeInput(line, w) {
  const fx = line.fx;
  const cwd = fill(line.cwd ?? '{{ROOT}}', w, fx);
  const base = { session_id: 's1', cwd, hook_event_name: 'PreToolUse', ...(line.agent ? { agent_type: line.agent, agent_id: 'a1' } : {}) };
  const ti = fillDeep(line.input ?? {}, w, fx);
  if (line.toolInput) return { ...base, tool_name: line.tool, tool_input: fillDeep(line.toolInput, w, fx) };
  switch (line.tool) {
    case 'Bash': return { ...base, tool_name: 'Bash', tool_input: { command: fill(line.command, w, fx), ...(line.background ? { run_in_background: true } : {}), ...ti } };
    case 'Edit': return { ...base, tool_name: 'Edit', tool_input: { file_path: fill(line.path, w, fx), new_string: fill(line.content ?? '', w, fx) } };
    case 'Write': return { ...base, tool_name: 'Write', tool_input: { file_path: fill(line.path, w, fx), content: fill(line.content ?? '', w, fx) } };
    case 'MultiEdit': return { ...base, tool_name: 'MultiEdit', tool_input: { paths: line.paths.map((p) => fill(p, w, fx)), content: fill(line.content ?? '', w, fx) } };
    case 'NotebookEdit': return { ...base, tool_name: 'NotebookEdit', tool_input: { notebook_path: fill(line.path, w, fx), new_source: fill(line.content ?? '', w, fx) } };
    default: return { ...base, tool_name: line.tool, tool_input: ti };
  }
}

/** The same call as an opencode `execute.before` event, or null when opencode has no such tool. */
export function opencodeEvent(line, w) {
  const fx = line.fx;
  if (line.hosts && !line.hosts.includes('opencode')) return null;
  if (line.cwd && line.tool !== 'Bash') return null;
  const base = { agent: line.agent, sessionID: 's1' };
  switch (line.tool) {
    case 'Bash': return { ...base, tool: 'shell', input: { command: fill(line.command, w, fx), workdir: fill(line.cwd ?? '{{ROOT}}', w, fx), background: line.background === true } };
    case 'Edit': return { ...base, tool: 'edit', input: { path: fill(line.path, w, fx), newString: fill(line.content ?? '', w, fx) } };
    case 'Write': return { ...base, tool: 'write', input: { path: fill(line.path, w, fx), content: fill(line.content ?? '', w, fx) } };
    case 'MultiEdit': return { ...base, tool: 'patch', input: { patchText: `${line.paths.map((p) => `*** Update File: ${fill(p, w, fx)}`).join('\n')}\n${fill(line.content ?? '', w, fx)}` } };
    case 'Agent': return { ...base, tool: 'subagent', input: fillDeep(line.input ?? {}, w, fx) };
    default: return null;
  }
}

function runScript(script, input, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(HOOKS, `${script}.mjs`)], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('close', (code) => resolve({ code, stdout, stderr }));
    p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

/** The Claude Code decision of a tool call: policy-guard, then git-guard for Bash; the first denial wins. */
export async function claudeDecision(line, w) {
  const input = line.raw !== undefined ? line.raw : claudeInput(line, w);
  const env = hookEnv(w, line);
  for (const script of input.tool_name === 'Bash' ? ['policy-guard', 'git-guard'] : ['policy-guard']) {
    const r = await runScript(script, input, env);
    if (r.code !== 0) return { decision: 'crash', reason: mask(r.stderr, w).trim().slice(0, 60) };
    if (!r.stdout) continue;
    const out = JSON.parse(r.stdout).hookSpecificOutput;
    if (out?.permissionDecision === 'deny') return { decision: 'deny', reason: mask(out.permissionDecisionReason, w) };
  }
  return { decision: 'allow' };
}

/** The stop-event answers of Claude Code: artifact-check's block reason and budget-check's message. */
export async function claudeStop(line, w) {
  const env = hookEnv(w, line);
  const transcript = line.transcript ? path.join(w.tmp, 'transcripts', `${line.transcript}.jsonl`) : '/nonexistent/agent.jsonl';
  const base = { cwd: w.roots[line.fx].root, session_id: 's1', agent_id: line.agentId ?? 'a1', agent_transcript_path: transcript, transcript_path: transcript };
  const sub = line.event === 'subagent-stop';
  const input = { ...base, hook_event_name: sub ? 'SubagentStop' : 'Stop', ...(sub ? { agent_type: line.agent, last_assistant_message: line.message } : {}) };
  const art = sub ? await runScript('artifact-check', input, env) : null;
  const bud = await runScript('budget-check', input, env);
  const json = (r) => (r?.stdout ? JSON.parse(r.stdout) : null);
  return { artifact: json(art)?.decision === 'block' ? mask(json(art).reason, w) : null, budget: json(bud)?.systemMessage ? mask(json(bud).systemMessage, w) : null };
}

async function inProcess(line, w, fn) {
  const saved = { ...process.env };
  Object.assign(process.env, hookEnv(w, line));
  for (const k of ['GH_REPO', 'GH_HOST', 'B2A_PROJECT_DIR', 'OPENCODE_SESSION_ID', 'OPENCODE']) if (!(k in (line.env ?? {}))) delete process.env[k];
  try {
    return await fn(opencodePlugin.pluginEnv(w.roots[line.fx].root, process.env));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/** The opencode decision of the same call: `execute.before` throws the guard's reason. */
export async function opencodeDecision(line, w, guards) {
  const event = opencodeEvent(line, w);
  if (!event) return null;
  const directory = w.roots[line.fx].root;
  return inProcess(line, w, async (env) => {
    const handlers = opencodePlugin.createHandlers({ ctx: { location: { directory } }, guards, env });
    try { await handlers.beforeTool(event); return { decision: 'allow' }; } catch (err) { return { decision: 'deny', reason: mask(err.message, w) }; }
  });
}

/** opencode's idle check of a subagent: the prompt that goes back to the agent (artifact-check's block reason), or null. */
export async function opencodeStop(line, w, guards) {
  const directory = w.roots[line.fx].root;
  const sub = line.event === 'subagent-stop';
  return inProcess(line, w, async (env) => {
    const prompts = [];
    const ctx = {
      location: { directory },
      session: {
        get: async () => (sub ? { parentID: 'p', agent: line.agent } : {}),
        context: async () => [{ type: 'assistant', content: [{ type: 'text', text: line.message ?? '' }] }],
        prompt: async (p) => { prompts.push(p.text); },
      },
    };
    await opencodePlugin.createHandlers({ ctx, guards, env }).onIdle('s1');
    return prompts.length ? mask(prompts[0], w) : null;
  });
}

export const loadGuards = () => opencodePlugin.loadGuards();
