export function flagValue(args, names) {
  for (let i = 0; i < args.length; i++) {
    for (const n of names) {
      if (args[i] === n) return args[i + 1];
      if (args[i].startsWith(`${n}=`)) return args[i].slice(n.length + 1);
    }
  }
  return undefined;
}

/** Path argument of `git worktree add [options] <path> [<commit-ish>]`, or null. */
export function worktreeAddPath(args) {
  if (args[0] !== 'add') return null;
  for (let i = 1; i < args.length; i++) {
    if (/^(-b|-B|--reason)$/.test(args[i])) { i++; continue; }
    if (args[i] === '--') return args[i + 1] ?? null;
    if (!args[i].startsWith('-')) return args[i];
  }
  return null;
}
