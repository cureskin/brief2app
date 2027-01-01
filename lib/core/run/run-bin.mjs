// Per-run CLI wrapper R/bin/b2a: a plain sh script with absolute paths, so any agent shell (a subagent, another
// runtime, a human) runs the brief2app CLI and the run's scripts without the plugin on PATH or plugin env variables.
// init-run writes it and resume rewrites it, because the plugin path changes when the plugin updates.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../setup/deps.mjs';
import { atomicWrite } from '../../util/fsutil.mjs';
import { runtime } from '../../runtime/index.mjs';
import { shQuote } from '../../util/shell-quote.mjs';

/** Single-quoted for sh; refuses characters a path never needs. */
function quotePath(value) {
  const s = String(value);
  if (/[\0\n\r]/.test(s)) throw new Error(`refusing a path with a control character: ${JSON.stringify(s)}`);
  return shQuote(s);
}

export const runBinPath = (runDir) => path.join(runDir, 'bin', 'b2a');

/**
 * The wrapper's text. `projectRoot` is the directory holding `.brief2app/`; `depsDir` (the plugin data dir with the
 * runtime node_modules) is set only when known. Nothing else from the environment is written into the file.
 */
export function runBinScript({ runDir, projectRoot, nodePath = process.execPath, cliPath = path.join(PLUGIN_ROOT, 'bin', 'brief2app.mjs'), depsDir }) {
  for (const [k, v] of Object.entries({ runDir, projectRoot, nodePath, cliPath })) {
    if (!v || !path.isAbsolute(v)) throw new Error(`${k} must be an absolute path`);
  }
  const scripts = `${path.join(runDir, 'scripts')}/`;
  const node = quotePath(nodePath);
  const lines = [
    '#!/bin/sh',
    `# brief2app CLI for the run in ${runDir}.`,
    '# Written by `brief2app init-run`, rewritten by `brief2app resume` (the plugin path changes on update). Do not edit.',
    '#   b2a <command> [args]           the brief2app CLI, for example: b2a agents-health <run-id>',
    `#   b2a script <name|path> [args]  a run script under ${scripts} (.mjs with this node, .sh with bash)`,
  ];
  if (depsDir) lines.push(`B2A_DEPS_DIR=${quotePath(depsDir)}`, 'export B2A_DEPS_DIR');
  lines.push(
    `B2A_PROJECT_DIR=${quotePath(projectRoot)}`,
    'export B2A_PROJECT_DIR',
    'if [ "$1" = script ]; then',
    '  shift',
    '  s=${1:-}',
    '  case "$s" in',
    "    ''|-*) echo 'usage: b2a script <script name or path under the run scripts folder> [args]' >&2; exit 64 ;;",
    `    ..|../*|*/..|*/../*) echo "b2a script: no .. in a script path: $s" >&2; exit 64 ;;`,
    `    ${quotePath(scripts)}*) ;;`,
    `    */*) echo "b2a script: only scripts under the run's scripts/ folder run: $s" >&2; exit 64 ;;`,
    `    *) s=${quotePath(scripts)}"$s" ;;`,
    '  esac',
    '  shift',
    '  case "$s" in',
    '    *.sh) exec bash "$s" "$@" ;;',
    `    *) exec ${node} "$s" "$@" ;;`,
    '  esac',
    'fi',
    `exec ${node} ${quotePath(cliPath)} "$@"`,
    '',
  );
  return lines.join('\n');
}

/** Write R/bin/b2a (mode 0755) for a run; returns its path. */
export function writeRunBin(runDir, { projectRoot = path.resolve(runDir, '..', '..', '..'), depsDir = process.env.B2A_DEPS_DIR || runtime().dataDir(), ...opts } = {}) {
  const file = runBinPath(runDir);
  atomicWrite(file, runBinScript({ runDir: path.resolve(runDir), projectRoot: path.resolve(projectRoot), depsDir, ...opts }));
  fs.chmodSync(file, 0o755);
  return file;
}
