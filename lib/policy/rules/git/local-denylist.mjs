import { GIT_BUILTINS, GIT_DENIED, GIT_DENIED_ACTIONS, GIT_EXEC_OPTIONS, OTHER_PUBLISH } from './parse.mjs';
import { GIT_REMOTE_READONLY, checkConfigRead } from './config.mjs';

/** Commands a local git subcommand would run through a shell (rebase --exec, submodule foreach, bisect run, ...). */
export function gitExecCommands(sub, args) {
  const action = args.find((a) => !a.startsWith('-'));
  if (sub === 'submodule' && action === 'foreach') return [args.slice(args.indexOf('foreach') + 1).filter((a) => !/^(--recursive|-q|--quiet)$/.test(a)).join(' ')];
  if (sub === 'bisect' && action === 'run') return [args.slice(args.indexOf('run') + 1).join(' ')];
  const spec = GIT_EXEC_OPTIONS[sub];
  if (!spec) return [];
  const cmds = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') break;
    if (a.startsWith('--')) {
      const [name, inline] = a.includes('=') ? [a.slice(2, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a.slice(2), undefined];
      // git accepts unambiguous abbreviations of long options (--exe for --exec)
      if (name.length >= 3 && spec.long.some((l) => l.startsWith(name))) cmds.push(inline ?? args[++i] ?? '');
    } else if (spec.short && /^-[a-zA-Z]/.test(a) && a.slice(1).includes(spec.short)) {
      // bundled short options (-ix cmd, -xcmd): the value follows the letter or is the next word
      const rest = a.slice(a.indexOf(spec.short, 1) + 1);
      if (rest) cmds.push(rest);
      else if (sub !== 'grep') cmds.push(args[++i] ?? ''); // grep -O alone uses the default pager
    }
  }
  return cmds;
}

/** True when `name` is an alias in the git config (an existing global or system config may define one). */
function isGitAlias(name, dir, exec) {
  try {
    return exec('git', ['-C', dir, 'config', '--get', `alias.${name}`]) !== '';
  } catch (e) {
    return e?.status !== 1; // exit 1: no such key; anything else (git missing, timeout): cannot tell, fail closed
  }
}

/** null if a non-push git subcommand may run, else the reason it is denied. */
export function checkGitLocal(g, dir, exec) {
  const action = g.args.find((a) => !a.startsWith('-'));
  if (GIT_DENIED.has(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: ${GIT_DENIED.get(g.sub)}`;
  if (/^remote-/.test(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: ${OTHER_PUBLISH}`;
  if (/^credential/.test(g.sub)) return `git ${g.sub} is not allowed during a brief2app run: it would print stored credentials`;
  const deniedAction = GIT_DENIED_ACTIONS[g.sub]?.[action];
  if (deniedAction) return `git ${g.sub} ${action} is not allowed during a brief2app run: ${deniedAction}`;
  if (g.sub === 'remote') {
    const rest = g.args.filter((a) => a !== '-v' && a !== '--verbose');
    if (rest.length === 0 || GIT_REMOTE_READONLY.has(rest[0])) return null;
    return `git remote ${rest[0]} is not allowed during a brief2app run (it could redirect a push; read-only: git remote, -v, get-url, show)`;
  }
  if (g.sub === 'config') return checkConfigRead(g.args);
  // A builtin always wins over an alias; any other name may be an alias that expands to push or a shell command.
  if (!GIT_BUILTINS.has(g.sub) && isGitAlias(g.sub, dir, exec)) {
    return `git ${g.sub} is a git alias, and aliases are not expanded by the guard; run the git command it stands for`;
  }
  return null;
}
