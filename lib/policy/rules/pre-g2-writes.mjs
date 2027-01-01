import path from 'node:path';
import { segments, stripPrefix, redirections, SHELL_WRAPPERS } from '../shell/parse.mjs';
import { isInside } from '../../util/fsutil.mjs';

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

export function bashWritesBeforeG2(command, ctx) {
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

const APPROVALS_REDIRECT = /(^|[\s/])\.brief2app\/runs\/[^\s]*approvals\.jsonl/;

/** A shell redirect into an approvals log: the log is append-only through the CLI. */
export const approvalsAppendOnly = {
  id: 'approvals-append-only',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || event.tool !== 'Bash') return null;
    const command = String(event.toolInput?.command || '');
    return APPROVALS_REDIRECT.test(command) && />/.test(command) ? 'approvals.jsonl is append-only; record decisions with the brief2app CLI' : null;
  },
};

/** Before G2 a shell command may only read, except the brief2app CLI and writes inside .brief2app/. */
export const preG2Shell = {
  id: 'pre-g2-writes.shell',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || event.tool !== 'Bash' || facts.g2Approved) return null;
    return bashWritesBeforeG2(String(event.toolInput?.command || ''), { cwd: path.resolve(event.cwd || event.projectRoot), b2aDir: path.join(event.projectRoot, '.brief2app'), pluginRoot: facts.pluginRoot });
  },
};
