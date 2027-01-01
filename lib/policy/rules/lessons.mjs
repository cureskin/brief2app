// Guard for the lessons sidecar (ADR-035). `.brief2app/lessons/<role>.json` is written only by `brief2app lessons`, which
// validates what it stores, so no agent writes it with a file tool or a shell command; a developer-type agent never
// rewrites an agent profile either (its own or another's), because a profile is where its rules and permissions live.
// A developer-type agent may add or remove lessons only for its own role and never acknowledges an edited file (a person
// does). Used by policy-guard for Claude Code and, through it, by the opencode plugin. Reads the file system (symlinks,
// folder listings), never writes; returns a denial reason or null.
import fs from 'node:fs';
import path from 'node:path';
import { SUBST, segments, splitRedirs, stripPrefix } from '../shell/parse.mjs';
import { reaches } from '../../util/fsutil.mjs';
import { isLessonRole, lessonsDir } from '../../core/delivery/lessons.mjs';
import { agentProfileDirs } from '../../hosts/index.mjs';

export const LESSONS_RULE = 'lessons are written only by "brief2app lessons add|remove" (it validates the text and the evidence); never edit .brief2app/lessons directly';
export const PROFILE_RULE = 'developer agents never edit agent profiles (their rules, tools and permissions live there); record a lesson with "brief2app lessons add <role> --lesson ... --evidence ..." instead';

const roleOf = (agentType) => String(agentType ?? '').split(/[:/]/).pop();

/** Commands whose operands are files they change. */
const WRITERS = new Set(['tee', 'cp', 'mv', 'rm', 'rmdir', 'install', 'truncate', 'ln', 'touch', 'chmod', 'chown', 'patch', 'dd', 'unlink', 'shred', 'rsync']);
/** Commands that remove, move away or alias their operands: a folder that contains a protected one is as protected as the files in it. */
const REMOVERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'mv', 'ln']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'perl', 'php', 'deno', 'bun']);
const INLINE_FLAG = /^-[a-zA-Z]*[ecEpr]$|^--(?:eval|print)$/;

/** The folders this agent may not write: `[{ dir, rule }]` (the lessons folder for everyone, the profile folders for a developer-type agent). */
const protectedDirs = ({ root, agentType, env }) => [
  { dir: lessonsDir(root), rule: LESSONS_RULE },
  ...(isLessonRole(roleOf(agentType)) ? agentProfileDirs(root, env).map((dir) => ({ dir, rule: PROFILE_RULE })) : []),
];

/** Why a write to `abs` is refused for this agent, or null: it is inside a protected folder lexically or through a symlink. */
function pathReason(abs, ctx) {
  return protectedDirs(ctx).find(({ dir }) => reaches(dir, abs))?.rule ?? null;
}

/** Why removing, moving or linking `abs` is refused, or null: it is a protected folder or a folder above one (`rm -rf` on the folder above it). */
function containsReason(abs, ctx) {
  return protectedDirs(ctx).find(({ dir }) => reaches(abs, dir))?.rule ?? null;
}

/** Targets of an Edit, Write, MultiEdit or NotebookEdit call. */
export function editReason(targets, ctx) {
  for (const t of targets) {
    const reason = pathReason(path.resolve(ctx.cwd, t), ctx);
    if (reason) return `writing ${t} is blocked: ${reason}`;
  }
  return null;
}

const isCli = (seg) => {
  const name = path.basename(seg[0] ?? '');
  return name === 'b2a' || name === 'brief2app' || (name === 'node' && /brief2app\.mjs$/.test(seg[1] ?? ''));
};

/** `{ action, role }` of a `lessons add|remove|ack` segment (`b2a lessons add <role> ...`; the role is `''` when missing), else null. */
function lessonsCall(seg) {
  const args = seg.slice(path.basename(seg[0]) === 'node' ? 2 : 1);
  if (args[0] !== 'lessons' || !['add', 'remove', 'ack'].includes(args[1])) return null;
  const rest = args.slice(2);
  const at = rest.findIndex((a, i) => !a.startsWith('-') && !(i > 0 && /^--(lesson|evidence|reason)$/.test(rest[i - 1])));
  return { action: args[1], role: at < 0 ? '' : rest[at] };
}

/** The non-option words of a file command; `skip` names the options that take a value (`mv -t dir`). */
function operands(args, skip = []) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (skip.includes(a)) { i++; continue; }
    if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

/** The directory `env -C <dir>`, `env --chdir=<dir>` or `sudo -D <dir>` runs the command in, from the words before the launcher is stripped, else null. */
function launcherDir(words) {
  const at = words.findIndex((w) => ['env', 'sudo'].includes(path.basename(w)));
  if (at < 0) return null;
  for (let i = at + 1; i < words.length && words[i].startsWith('-'); i++) {
    const [opt, val] = words[i].split('=');
    if (['-C', '--chdir', '-D'].includes(opt)) return val ?? words[i + 1] ?? SUBST;
  }
  return null;
}

const MAX_DIRS = 64;
const dynamic = (w) => !w || w === '-' || /[$~]/.test(w);

/**
 * Where relative paths of a command may resolve: the hook's working directory and the directory of every `cd`, `pushd` and
 * `env -C` before it in the same command (the guard cannot tell which run in a subshell, so it checks them all). A directory
 * it cannot compute (`cd "$DIR"`, `cd -`, `popd`) is `unknown`: a relative target is then refused when it is named like a protected file.
 */
class Where {
  constructor(cwd) { this.dirs = [cwd]; this.unknown = false; }

  /** Every earlier directory may be the current one (a `cd` can run in a subshell), so the new one is resolved against each of them; too many candidates fall back to the name check. */
  cd(word) {
    if (dynamic(word)) { this.unknown = true; return; }
    const next = new Set([...this.dirs, ...this.dirs.map((d) => path.resolve(d, word))]);
    if (next.size > MAX_DIRS) { this.unknown = true; return; }
    this.dirs = [...next];
  }

  /** The reasons for a write target `t` of a command that also ran in `extra` (an `env -C` directory). */
  reason(t, ctx, extra = null) {
    const check = (abs) => pathReason(abs, ctx);
    if (path.isAbsolute(t)) return check(t);
    const dirs = this.#withLauncher(extra);
    const hit = dirs.map((d) => check(path.resolve(d, t))).find(Boolean);
    if (hit) return hit;
    if (this.unknown || (extra && dynamic(extra))) return knownNames(ctx).get(path.basename(t)) ?? null;
    return null;
  }

  contains(t, ctx, extra = null) {
    if (path.isAbsolute(t)) return containsReason(t, ctx);
    return this.#withLauncher(extra).map((d) => containsReason(path.resolve(d, t), ctx)).find(Boolean) ?? null;
  }

  /** The candidate directories plus, when the command runs under `env -C <dir>`, that directory resolved against each of them. */
  #withLauncher(extra) {
    if (!extra || dynamic(extra)) return this.dirs;
    return [...new Set([...this.dirs, ...this.dirs.map((d) => path.resolve(d, extra))])];
  }
}

/** The names of the files that exist in a protected folder, plus this role's own file names: a relative target with one of them after a `cd` the guard cannot follow is refused. */
function knownNames(ctx) {
  const names = new Map();
  for (const { dir, rule } of protectedDirs(ctx)) {
    let list = [];
    try { list = fs.readdirSync(dir); } catch { /* no such folder yet */ }
    for (const n of list) names.set(n, rule);
  }
  const own = roleOf(ctx.agentType);
  if (isLessonRole(own)) { names.set(`${own}.json`, LESSONS_RULE); names.set(`${own}.md`, PROFILE_RULE); }
  return names;
}

/** Why a shell command may not run for this agent, or null: a write to a protected path, a lesson for another role, an acknowledgement. */
export function bashReason(command, ctx) {
  const own = roleOf(ctx.agentType);
  const where = new Where(ctx.cwd);
  for (const raw of segments(command)) {
    const { targets, words } = splitRedirs(raw);
    const extra = launcherDir(words);
    for (const t of targets) {
      if (t === '/dev/null') continue;
      const reason = where.reason(t, ctx, extra);
      if (reason) return `shell redirection to ${t} is blocked: ${reason}`;
    }
    let seg;
    try { seg = stripPrefix(raw); } catch { continue; }
    if (!seg.length) continue;
    const cmd = path.basename(seg[0]);
    const args = seg.slice(1);
    if (cmd === 'cd' || cmd === 'pushd') { where.cd(operands(args)[0]); continue; }
    if (cmd === 'popd') { where.unknown = true; continue; }
    if (isCli(seg)) {
      const call = lessonsCall(seg);
      if (call?.action === 'ack' && isLessonRole(own)) return 'a developer agent never acknowledges an edited lessons file (a person reads it first, then runs "brief2app lessons ack <role>")';
      if (call && call.action !== 'ack' && isLessonRole(own) && call.role !== own) return `"lessons ${call.action}" names ${call.role || 'no role'}: a developer agent records lessons only for its own role (${own})`;
      continue;
    }
    const touches = (a) => (a.startsWith('-') ? null : where.reason(a, ctx, extra));
    if (WRITERS.has(cmd)) {
      const hit = args.map((a) => touches(a.startsWith('of=') ? a.slice(3) : a)).find(Boolean);
      if (hit) return `${cmd} on a protected path is blocked: ${hit}`;
      if (REMOVERS.has(cmd)) {
        const sources = cmd === 'mv' ? movedFrom(args) : operands(args);
        const above = sources.map((a) => where.contains(a, ctx, extra)).find(Boolean);
        if (above) return `${cmd} of a folder that holds a protected path is blocked: ${above}`;
      }
    } else if ((cmd === 'sed' || cmd === 'perl') && args.some((a) => /^-[^-]*i|^--in-place/.test(a))) {
      const hit = args.map(touches).find(Boolean);
      if (hit) return `${cmd} -i on a protected path is blocked: ${hit}`;
    }
    if (INTERPRETERS.has(cmd) && args.some((a) => INLINE_FLAG.test(a))) {
      const text = args.join(' ');
      if (/\.brief2app[\\/]+lessons|lessons[\\/]+[a-z0-9-]+\.json/.test(text)) return `inline code touching the lessons files is blocked: ${LESSONS_RULE}`;
      if (isLessonRole(own) && agentProfileDirs(ctx.root, ctx.env).some((d) => text.includes(path.relative(ctx.root, d)))) return `inline code touching agent profiles is blocked: ${PROFILE_RULE}`;
    }
  }
  return null;
}

/** The sources of `mv`: every operand but the last, or all of them when the destination is given with `-t`. */
function movedFrom(args) {
  const list = operands(args, ['-t', '--target-directory']);
  return args.some((a) => /^-t|^--target-directory/.test(a)) ? list : list.slice(0, -1);
}

/** Shell commands that write the lessons sidecar or an agent profile (for developer agents). */
export const lessonsBash = {
  id: 'lessons.bash',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || event.tool !== 'Bash') return null;
    const cwd = path.resolve(event.cwd || event.projectRoot);
    return bashReason(String(event.toolInput?.command || ''), { root: event.projectRoot, cwd, agentType: event.agentType, env: facts.env });
  },
};
