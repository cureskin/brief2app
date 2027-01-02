import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { PLUGIN_ROOT } from '../../core/setup/deps.mjs';
import { resolveConfig, parseYamlSafe, validateLayer, migrate } from '../../core/config/resolve.mjs';
import { atomicWrite } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'config',
  usage: [
    'config show|validate [file]|init|migrate <file>',
  ],
};

export const run = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { 'org-config': { type: 'string' }, 'user-org-config': { type: 'string' }, force: { type: 'boolean', default: false } } });
  const root = projectRoot();
  if (action === 'show') {
    const eff = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'] });
    out(eff);
  } else if (action === 'validate') {
    const file = positionals[0];
    if (file) {
      const data = validateLayer(parseYamlSafe(fs.readFileSync(file, 'utf8'), file), file, { project: path.basename(file) === 'project-config.yaml' });
      out({ valid: true, file, keys: Object.keys(data) });
    } else {
      const eff = await resolveConfig({ projectRoot: root, flag: values['org-config'], userConfigPath: values['user-org-config'] });
      out({ valid: true, sources: eff.sources, conflicts: eff.conflicts, warnings: eff.warnings });
    }
  } else if (action === 'init') {
    const dest = path.join(root, '.brief2app', 'org-config.yaml');
    if (fs.existsSync(dest) && !values.force) throw new Error(`${dest} exists (use --force to overwrite)`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, 'templates', 'org-config.example.yaml'), dest);
    out({ created: dest });
  } else if (action === 'migrate') {
    const file = positionals[0];
    if (!file) throw new UsageError('config migrate <file>');
    const r = migrate(parseYamlSafe(fs.readFileSync(file, 'utf8'), file));
    if (r.changed) {
      const text = fs.readFileSync(file, 'utf8');
      atomicWrite(file, `schemaVersion: ${r.config.schemaVersion}\n${text.replace(/^schemaVersion:.*\n/m, '')}`);
    }
    out({ file, changed: r.changed, schemaVersion: r.config.schemaVersion });
  } else throw new UsageError('config show|validate|init|migrate');
};
