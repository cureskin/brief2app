import fs from 'node:fs';
import { validate } from '../../util/validate.mjs';
import { parseYamlSafe } from '../../core/config/resolve.mjs';
import { readJson } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'validate',
  usage: [
    'validate <schema> <file>',
  ],
};

export const run = async ([schema, file]) => {
  if (!schema || !file) throw new UsageError('validate <schema.json> <file>');
  const data = file.endsWith('.yaml') || file.endsWith('.yml') ? parseYamlSafe(fs.readFileSync(file, 'utf8'), file) : readJson(file);
  const r = validate(schema.endsWith('.schema.json') ? schema : `${schema}.schema.json`, data);
  out(r);
  if (!r.valid) process.exitCode = 1;
};
