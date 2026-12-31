// Guard for the lessons sidecar (ADR-035). `.brief2app/lessons/<role>.json` is written only by `brief2app lessons`, which
// validates what it stores, so no agent writes it with a file tool or a shell command; a developer-type agent never
// rewrites an agent profile either (its own or another's), because a profile is where its rules and permissions live.
// A developer-type agent may add or remove lessons only for its own role. Used by policy-guard for Claude Code and,
// through it, by the opencode plugin. Pure: returns a denial reason or null.
import path from 'node:path';
import { segments, splitRedirs, stripPrefix } from './shell-parse.mjs';
import { isInside } from '../../lib/fsutil.mjs';
import { isLessonRole, lessonsDir } from '../../lib/lessons.mjs';
import { agentProfileDirs } from '../../lib/runtime/index.mjs';

export const LESSONS_RULE = 'lessons are written only by "brief2app lessons add|remove" (it validates the text and the evidence); never edit .brief2app/lessons directly';
export const PROFILE_RULE = 'developer agents never edit agent profiles (their rules, tools and permissions live there); record a lesson with "brief2app lessons add <role> --lesson ... --evidence ..." instead';

const roleOf = (agentType) => String(agentType ?? '').split(/[:/]/).pop();

/** Commands whose operands are files they change. */
const WRITERS = new Set(['tee', 'cp', 'mv', 'rm', 'rmdir', 'install', 'truncate', 'ln', 'touch', 'chmod', 'chown', 'patch', 'dd', 'unlink', 'shred', 'rsync']);
const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'perl', 'php', 'deno', 'bun']);
const INLINE_FLAGS = new Set(['-e', '-c', '--eval', '--print', '-p', '-r']);

/** Why a write to `abs` is refused for this agent, or null. */
function pathReason(abs, { root, agentType, env }) {
  if (isInside(lessonsDir(root), abs)) return LESSONS_RULE;
  if (isLessonRole(roleOf(agentType)) && agentProfileDirs(root, env).some((dir) => isInside(dir, abs))) return PROFILE_RULE;
  return null;
}

/** Targets of an Edit, Write, MultiEdit or NotebookEdit call. */
export function editReason(targets, ctx) {
  for (const t of targets) {
    const reason = pathReason(path.resolve(ctx.cwd, t), ctx);
    if (reason) return `writing ${t} is blocked: ${reason}`;
  }
  return null;
}

const isCli = (seg) => path.basename(seg[0] ?? '') === 'b2a' || (path.basename(seg[0] ?? '') === 'node' && /brief2app\.mjs$/.test(seg[1] ?? ''));

/** The role a `lessons add|remove` segment names (`b2a lessons add <role> ...`), else null. */
function lessonsTarget(seg) {
  const args = seg.slice(path.basename(seg[0]) === 'node' ? 2 : 1);
  if (args[0] !== 'lessons' || !['add', 'remove'].includes(args[1])) return null;
  const rest = args.slice(2);
  const at = rest.findIndex((a, i) => !a.startsWith('-') && !(i > 0 && /^--(lesson|evidence|reason)$/.test(rest[i - 1])));
  return at < 0 ? '' : rest[at];
}

/** Why a shell command may not run for this agent, or null: a write to a protected path, or a lesson for another role. */
export function bashReason(command, ctx) {
  const own = roleOf(ctx.agentType);
  for (const raw of segments(command)) {
    const { targets } = splitRedirs(raw);
    for (const t of targets) {
      if (t === '/dev/null') continue;
      const reason = pathReason(path.resolve(ctx.cwd, t), ctx);
      if (reason) return `shell redirection to ${t} is blocked: ${reason}`;
    }
    let seg;
    try { seg = stripPrefix(raw); } catch { continue; }
    if (!seg.length) continue;
    const cmd = path.basename(seg[0]);
    if (isCli(seg)) {
      const role = lessonsTarget(seg);
      if (role !== null && isLessonRole(own) && role !== own) return `"lessons ${seg.find((a) => a === 'add' || a === 'remove')}" names ${role || 'no role'}: a developer agent records lessons only for its own role (${own})`;
      continue;
    }
    const args = seg.slice(1);
    const touches = (a) => (a.startsWith('-') ? null : pathReason(path.resolve(ctx.cwd, a), ctx));
    if (WRITERS.has(cmd)) {
      const hit = args.map((a) => touches(a.startsWith('of=') ? a.slice(3) : a)).find(Boolean);
      if (hit) return `${cmd} on a protected path is blocked: ${hit}`;
    } else if (cmd === 'sed' || cmd === 'perl') {
      if (args.some((a) => /^-[^-]*i|^--in-place/.test(a))) {
        const hit = args.map(touches).find(Boolean);
        if (hit) return `${cmd} -i on a protected path is blocked: ${hit}`;
      }
    } else if (INTERPRETERS.has(cmd) && args.some((a) => INLINE_FLAGS.has(a))) {
      const text = args.join(' ');
      if (/\.brief2app[\\/]+lessons|lessons[\\/]+[a-z0-9-]+\.json/.test(text)) return `inline code touching the lessons files is blocked: ${LESSONS_RULE}`;
      if (isLessonRole(own) && agentProfileDirs(ctx.root, ctx.env).some((d) => text.includes(path.relative(ctx.root, d)))) return `inline code touching agent profiles is blocked: ${PROFILE_RULE}`;
    }
  }
  return null;
}
