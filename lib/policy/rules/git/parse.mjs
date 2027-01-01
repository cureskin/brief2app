const SHARED_STORE = 'another developer\'s in-flight work lives in the shared .git';

export const OTHER_PUBLISH = 'it would publish commits or refs outside git push, which is the only checked way to publish';

/** Denied git subcommands, with the reason. Everything else that runs locally is allowed. */
export const GIT_DENIED = new Map([
  ...['gc', 'prune', 'prune-packed', 'repack', 'maintenance', 'pack-refs', 'scalar', 'fsck', 'fsck-objects']
    .map((s) => [s, `object store maintenance and repair (${SHARED_STORE})`]),
  ...['update-ref', 'replace', 'filter-branch', 'filter-repo'].map((s) => [s, `rewriting shared refs or history (${SHARED_STORE})`]),
  ...['send-pack', 'http-push', 'svn', 'p4', 'cvsexportcommit', 'cvsserver', 'daemon', 'http-backend', 'instaweb', 'send-email', 'imap-send', 'for-each-repo']
    .map((s) => [s, OTHER_PUBLISH]),
]);

/** Denied actions of otherwise allowed subcommands (first non-option argument). */
export const GIT_DENIED_ACTIONS = {
  reflog: { expire: SHARED_STORE, delete: SHARED_STORE },
  worktree: { prune: SHARED_STORE, repair: SHARED_STORE },
  subtree: { push: OTHER_PUBLISH },
  lfs: { push: OTHER_PUBLISH },
};

/** Git builtins (git 2.4x). An unknown name may be an alias from an existing global config, so it is resolved first. */
export const GIT_BUILTINS = new Set(`add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore
  check-mailmap check-ref-format checkout checkout-index cherry cherry-pick clean clone column commit commit-graph commit-tree
  config count-objects credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export fast-import fetch
  fetch-pack fmt-merge-msg for-each-ref format-patch get-tar-commit-id grep hash-object help hook index-pack init init-db
  interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit merge merge-base merge-file merge-index merge-one-file
  merge-tree mergetool mktag mktree multi-pack-index mv name-rev notes pack-objects pack-redundant patch-id pull push
  quiltimport range-diff read-tree rebase receive-pack reflog remote request-pull rerere reset restore rev-list rev-parse revert
  rm shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule subtree switch
  symbolic-ref tag unpack-file unpack-objects update-index update-server-info upload-archive upload-pack var verify-commit
  verify-pack verify-tag version whatchanged worktree write-tree`.split(/\s+/));

/** Options whose value git runs as a command: the command gets the same checks as `sh -c`. */
export const GIT_EXEC_OPTIONS = {
  rebase: { short: 'x', long: ['exec'] },
  grep: { short: 'O', long: ['open-files-in-pager'] },
  difftool: { short: 'x', long: ['extcmd'] },
  clone: { short: 'u', long: ['upload-pack'] },
  fetch: { long: ['upload-pack'] },
  pull: { long: ['upload-pack'] },
  'ls-remote': { long: ['upload-pack'] },
  archive: { long: ['exec'] },
};

const GIT_GLOBAL_OPTS_WITH_ARG = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/** Parse `git [global opts] <sub> args...` */
export function parseGit(seg) {
  let i = 1;
  let cwdOverride = null;
  const cwds = []; // every -C, in order: git applies them one after another
  const configs = []; // every -c <key>=<value>, checked by checkGitConfigOption
  while (i < seg.length && seg[i].startsWith('-')) {
    // --config-env sets config from an env var we cannot see: reject outright
    if (/^--config-env(=|$)/.test(seg[i])) return { sub: null, args: [], cwdOverride, unsafe: 'git --config-env is not allowed' };
    if (GIT_GLOBAL_OPTS_WITH_ARG.has(seg[i])) {
      if (seg[i] === '-C') { cwdOverride = seg[i + 1]; cwds.push(seg[i + 1]); }
      if (seg[i] === '-c') {
        if (seg[i + 1] === undefined) return { sub: null, args: [], cwdOverride, unsafe: 'git -c  is not allowed during a brief2app run (config could redirect a push)' };
        configs.push(seg[i + 1]);
      }
      i += 2;
    } else i += 1;
  }
  return { sub: seg[i], args: seg.slice(i + 1), cwdOverride, cwds, configs, globals: seg.slice(1, i) };
}
