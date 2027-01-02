import path from 'node:path';
import { parseArgs } from 'node:util';
import { PLUGIN_ROOT } from '../../core/setup/deps.mjs';
import * as adr from '../../core/project/adr.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'adr',
  usage: [
    'adr index|check <dir>',
    'adr for-files --dir <dir> [--repo <name>] <file or glob>...   (MADR 4.0 ADRs with paths; which decisions govern these files)',
  ],
};

export const run = async ([action, ...rest]) => {
  const usage = 'adr index <dir> | adr check <dir> [--source recorded-from-code] | adr for-files --dir <dir> [--dir <dir>...] [--repo <name>] [--all] <file or glob>...';
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    dir: { type: 'string', multiple: true }, repo: { type: 'string' }, all: { type: 'boolean', default: false }, source: { type: 'string' },
  } });
  const root = projectRoot();
  if (action === 'index' || action === 'check') {
    if (!positionals[0]) throw new UsageError(usage);
    const dir = path.resolve(root, positionals[0]);
    if (action === 'index') { out({ ...adr.writeIndex(dir), template: path.join(PLUGIN_ROOT, adr.TEMPLATE) }); return; }
    const errors = adr.checkAdrDir(dir, { source: values.source });
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'for-files') {
    if (!values.dir?.length || !positionals.length) throw new UsageError(usage);
    const r = adr.adrsForFiles(values.dir.map((d) => path.resolve(root, d)), positionals, { repo: values.repo, all: values.all });
    out({ files: positionals, adrs: r.adrs.map(({ id, title, status, file, matched }) => ({ id, title, status, file, matched })), errors: r.errors });
  } else throw new UsageError(usage);
};
