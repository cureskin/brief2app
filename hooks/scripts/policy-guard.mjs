#!/usr/bin/env node
// PreToolUse policy guard (all tools). Active only while a brief2app run is active.
// Blocks: everything when .brief2app/STOP exists; Agent calls when the budget is exhausted;
// code edits outside .brief2app/ before a valid G2 approval; secret files; edits to the
// append-only approvals log; mutating shell commands before G2; denylisted/unapproved packages;
// background commands and polling loops in developer and integrator subagents (foreground rule);
// pattern kills (pkill, killall, kill $(pgrep ...), fuser -k) in those subagents;
// writes to .brief2app/lessons and, for developer agents, to agent profiles (lessons-guard.mjs, ADR-035).
// Fails closed on error.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runHook, isMain, projectRootOf, activeRun, readJsonSafe, allow, deny, hookLog } from './_hook.mjs';
import { segments, stripPrefix, redirections, SHELL_WRAPPERS } from '../../lib/policy/shell/parse.mjs';
import { isApproved } from '../../lib/core/run/approvals.mjs';
import { isInside } from '../../lib/util/fsutil.mjs';
import { findSecrets } from '../../lib/core/improve/redact.mjs';
import { check } from '../../lib/core/budget/budget.mjs';
import { bashReason, editReason } from './lessons-guard.mjs';
import { isPollingLoop, isBlindSleep, isForegroundRole, isPatternKill } from '../../lib/core/delivery/agent-health.mjs';

export const FOREGROUND_RULE = 'developers and integrators run every command in the foreground: set the Bash timeout to 600000 ms, '
  + 'split long suites (one e2e or integration file per command, related unit tests), and never use run_in_background, &, nohup '
  + 'or a polling loop (until/while ... sleep) or a blind sleep before reading a log. If the tool moves a command to the background, wait for its completion '
  + 'notification, read the output once, and never return while it runs.';

export const PATTERN_KILL_RULE = "pattern kills (pkill, killall, kill $(pgrep …), fuser -k) can stop other developers' processes: "
  + 'stop Nx with NX_DAEMON=false or `npx nx daemon --stop`, stop servers through the runner that started them';

/** Foreground and no-pattern-kill rules for developer and integrator subagents (hook input `agent_type`); null when allowed. */
export function foregroundReason(input) {
  if (input.tool_name !== 'Bash' || !isForegroundRole(input.agent_type)) return null;
  const ti = input.tool_input || {};
  if (ti.run_in_background === true) return `run_in_background is not allowed: ${FOREGROUND_RULE}`;
  if (isPollingLoop(ti.command)) return `polling loops are not allowed: ${FOREGROUND_RULE}`;
  if (isBlindSleep(ti.command)) return `sleep of 5 s or more is not allowed (a blind wait for a log ends late or too early): ${FOREGROUND_RULE}`;
  if (isPatternKill(ti.command)) return `${PATTERN_KILL_RULE}, or by the PID that runner reported.`;
  return null;
}

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

const SECRET_PATH_RES = [
  /(^|\/)\.env(\..*)?$/, /\.(pem|key|p12|pfx|jks|keystore)$/i, /(^|\/)id_(rsa|dsa|ecdsa|ed25519)$/,
  /(^|\/)\.npmrc$/, /(^|\/)\.netrc$/, /(^|\/)credentials(\.json)?$/i, /(^|\/)service-account.*\.json$/i, /(^|\/)\.aws\//,
];
const SECRET_PATH_ALLOW = [/\.env\.example$/, /\.env\.sample$/, /\.env\.template$/];

// Read-only commands allowed before G2 (plus the plugin CLI).
const READONLY_CMDS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd', 'echo', 'printf', 'test', '[', 'true', 'false',
  'which', 'stat', 'file', 'diff', 'sort', 'uniq', 'jq', 'tree', 'date', 'basename', 'dirname', 'realpath', 'du',
]);
// Options that make an allowlisted command write files or run programs: a short-flag regex
// (clustered flags too) and long names. GNU getopt accepts any unambiguous prefix (--outp,
// --compress), so a long option that is a prefix of a listed name is rejected (fail closed).
const READONLY_WRITE_OPTS = {
  sort: { short: /^-[^-]*o/, long: ['output', 'compress-program'] },
  find: { short: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/ },
  date: { short: /^-[^-I]*s/, long: ['set'] },
  tree: { short: /^-[^-]*o/, long: ['output'] },
  file: { short: /^-[^-]*C/, long: ['compile'] },
  rg: { long: ['pre'] },
};
export function readonlyWrites(seg) {
  const cmd = path.basename(seg[0]);
  const args = seg.slice(1);
  if (cmd === 'uniq' && args.filter((a) => a === '-' || !a.startsWith('-')).length > 1) return true; // uniq in out, uniq - out
  const { short, long = [] } = Object.hasOwn(READONLY_WRITE_OPTS, cmd) ? READONLY_WRITE_OPTS[cmd] : {};
  return args.some((a) => {
    if (!/^--./.test(a)) return !!short?.test(a);
    const name = a.slice(2).split('=')[0];
    return [...long, 'output'].some((l) => l.startsWith(name));
  });
}
const READONLY_GIT = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'branch', 'remote', 'config']);

const INSTALL_RES = [
  { mgr: 'npm', re: /^(npm|pnpm|yarn|bun)$/, sub: new Set(['install', 'i', 'add', 'in', 'isntall']) },
  { mgr: 'pip', re: /^(pip|pip3|uv|poetry)$/, sub: new Set(['install', 'add']) },
  { mgr: 'cargo', re: /^cargo$/, sub: new Set(['add', 'install']) },
  { mgr: 'go', re: /^go$/, sub: new Set(['get', 'install']) },
];

export function isSecretPath(p) {
  const n = p.replace(/\\/g, '/');
  return !SECRET_PATH_ALLOW.some((r) => r.test(n)) && SECRET_PATH_RES.some((r) => r.test(n));
}

function editTargets(toolInput) {
  const paths = Array.isArray(toolInput.paths) ? toolInput.paths : [];
  return [toolInput.file_path, toolInput.notebook_path, toolInput.path, ...paths].filter((x) => typeof x === 'string');
}

function editContent(toolInput) {
  if (typeof toolInput.content === 'string') return toolInput.content;
  if (typeof toolInput.new_string === 'string') return toolInput.new_string;
  if (Array.isArray(toolInput.edits)) return toolInput.edits.map((e) => e.new_string || '').join('\n');
  if (typeof toolInput.new_source === 'string') return toolInput.new_source;
  return '';
}

function pkgName(spec) {
  // @scope/name@1.2.3 -> @scope/name ; name==1.0 -> name ; name@latest -> name
  if (spec.startsWith('@')) return spec.split('@').slice(0, 2).join('@');
  return spec.split(/[@=<>~![]/)[0];
}

/** Packages named in install commands. */
export function installedPackages(command) {
  const out = [];
  for (const raw of segments(command)) {
    const seg = stripPrefix(raw);
    for (const { mgr, re, sub } of INSTALL_RES) {
      if (!re.test(seg[0] || '')) continue;
      if (!sub.has(seg[1])) continue;
      for (const a of seg.slice(2)) {
        if (a.startsWith('-')) continue;
        if (a.startsWith('.') || a.startsWith('/') || (a.includes('/') && !a.startsWith('@'))) continue; // local paths
        out.push({ mgr, name: pkgName(a) });
      }
    }
  }
  return out;
}

function checkPackages(command, ctx) {
  const pkgs = installedPackages(command);
  if (!pkgs.length) return null;
  const config = ctx.effective?.config || {};
  const deny = new Set((config.licensing?.denylist || []).map((l) => l.toLowerCase()));
  const deps = ctx.architecture?.dependencies || [];
  const byName = new Map(deps.map((d) => [d.name.toLowerCase(), d]));
  const frameworksLocked = (config.locked || []).some((k) => k === 'frameworks' || k.startsWith('frameworks.'));
  for (const p of pkgs) {
    const d = byName.get(p.name.toLowerCase());
    if (d && deny.has(String(d.license).toLowerCase())) {
      return `package ${p.name} has licence ${d.license}, which is on licensing.denylist`;
    }
    if (frameworksLocked && !d) {
      return `package ${p.name} is not in the approved dependency set (architecture.json) and frameworks are locked by org config`;
    }
  }
  return null;
}

function bashWritesBeforeG2(command, ctx) {
  for (const raw of segments(command)) {
    // redirections on the raw segment: a launcher must not swallow one as an option value (env -u >f)
    for (const t of redirections(raw)) {
      if (t === '/dev/null') continue;
      if (!t || /[$`~*?[]/.test(t)) return `shell redirection to an unresolvable target "${t}" before the plan is approved (G2)`;
      const abs = path.resolve(ctx.cwd, t);
      if (!isInside(ctx.b2aDir, abs)) return `shell redirection to ${t} before the plan is approved (G2)`;
    }
    const seg = stripPrefix(raw);
    if (!seg.length) continue;
    const cmd = path.basename(seg[0]);
    if (SHELL_WRAPPERS.has(cmd)) return `"${cmd}" is not allowed before the plan is approved (G2)`;
    if (cmd === 'node' && seg[1] && path.resolve(ctx.cwd, seg[1]) === path.join(ctx.pluginRoot, 'bin', 'brief2app.mjs')) continue;
    if (cmd === 'git' && READONLY_GIT.has(seg.find((a, i) => i > 0 && !a.startsWith('-')))) {
      if (seg.includes('branch') && seg.some((a) => /^-[dDmMcC]$|^--(delete|move|copy)$/.test(a))) return 'git branch modification before G2';
      if (seg.includes('config') && !seg.some((a) => a === '--get' || a === '--list' || a === '-l')) return 'git config writes before G2';
      if (seg.includes('remote') && seg.some((a) => ['add', 'remove', 'rm', 'set-url', 'rename'].includes(a))) return 'git remote modification before G2';
      continue;
    }
    if (READONLY_CMDS.has(cmd)) {
      if (readonlyWrites(seg)) return `"${seg.join(' ')}" can write files or run programs and is not allowed before the plan is approved (G2)`;
      continue;
    }
    return `command "${cmd}" can modify files and is not allowed before the plan is approved (G2); only read-only commands and the brief2app CLI may run`;
  }
  return null;
}

export function decide(input, { env = process.env, pluginRoot = fileURLToPath(new URL('../..', import.meta.url)) } = {}) {
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run) return allow();
  const b2aDir = path.join(projectRoot, '.brief2app');
  const tool = input.tool_name || '';
  const ti = input.tool_input || {};
  const blocked = (reason) => {
    hookLog(run, { role: 'policy-guard', tool, decision: 'deny', reason });
    return deny(reason);
  };

  if (fs.existsSync(path.join(b2aDir, 'STOP'))) return blocked('.brief2app/STOP exists; the run is halted. Remove the file to continue.');
  if (run.corrupt) return blocked(`.brief2app/active-run contains an invalid run id "${run.runId}"`);

  const state = readJsonSafe(path.join(run.dir, 'run-state.json'));
  if (!state) return blocked(`run state for ${run.runId} is missing or unreadable`);
  const effective = readJsonSafe(path.join(run.dir, 'effective-config.json'));
  const architecture = readJsonSafe(path.join(run.dir, 'artifacts', 'architecture.json'));

  if (tool === 'Agent' || tool === 'Task') {
    const budgets = effective?.config?.budgets || {};
    const overrides = state.budgetOverrides || {};
    // run and current-phase limits (overrides win), recomputed on every call so a raise unblocks
    const b = check(run.dir, { budgets, overrides, phase: state.currentPhase });
    if (b.level === 'stop') return blocked(`${b.messages.filter((m) => /exhausted/.test(m)).join('; ')}; run is blocked: budget. Raise it with: brief2app budget raise ${run.runId}`);
    return allow();
  }

  const g2 = () => isApproved(run.dir, 'G2');
  const cwd = path.resolve(input.cwd || projectRoot);

  const lessonsCtx = { root: projectRoot, cwd, agentType: input.agent_type, env };

  if (EDIT_TOOLS.has(tool)) {
    const lessonsReason = editReason(editTargets(ti), lessonsCtx);
    if (lessonsReason) return blocked(lessonsReason);
    for (const t of editTargets(ti)) {
      const abs = path.resolve(cwd, t);
      if (isSecretPath(abs)) return blocked(`writing ${t} is blocked: it matches a secret file pattern. Use the secret manager.`);
      if (abs === path.join(run.dir, 'approvals.jsonl') || path.basename(abs) === 'approvals.jsonl') return blocked('approvals.jsonl is append-only; record decisions with the brief2app CLI');
      if (isInside(b2aDir, abs)) continue;
      if (!g2()) return blocked(`editing ${t} outside .brief2app/ before the full plan is approved at G2 (no code before G2)`);
    }
    const secrets = findSecrets(editContent(ti));
    if (secrets.length) return blocked(`content contains what looks like a secret (${secrets[0].id}); never write secrets to files`);
    return allow();
  }

  if (tool === 'Bash') {
    const fg = foregroundReason(input);
    if (fg) return blocked(fg);
    const command = String(ti.command || '');
    const lessonsReason = bashReason(command, lessonsCtx);
    if (lessonsReason) return blocked(lessonsReason);
    const pkgReason = checkPackages(command, { effective, architecture });
    if (pkgReason) return blocked(pkgReason);
    if (/(^|[\s/])\.brief2app\/runs\/[^\s]*approvals\.jsonl/.test(command) && />/.test(command)) {
      return blocked('approvals.jsonl is append-only; record decisions with the brief2app CLI');
    }
    if (!g2()) {
      const reason = bashWritesBeforeG2(command, { cwd, b2aDir, pluginRoot });
      if (reason) return blocked(reason);
    }
    return allow();
  }
  return allow();
}

if (isMain(import.meta.url)) runHook((input) => decide(input), { failClosed: true });
