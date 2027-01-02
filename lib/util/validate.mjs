// ajv wrapper with every schema in schemas/ preloaded.
import fs from 'node:fs';
import path from 'node:path';
import { loadDep, PLUGIN_ROOT } from '../core/setup/deps.mjs';

const SCHEMA_DIR = path.join(PLUGIN_ROOT, 'schemas');
let ajv;

function getAjv() {
  if (ajv) return ajv;
  const Ajv2020 = loadDep('ajv/dist/2020').default;
  const addFormats = loadDep('ajv-formats').default;
  ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
  addFormats(ajv);
  for (const f of fs.readdirSync(SCHEMA_DIR).filter((n) => n.endsWith('.schema.json'))) {
    ajv.addSchema(JSON.parse(fs.readFileSync(path.join(SCHEMA_DIR, f), 'utf8')));
  }
  return ajv;
}

export function schemaNames() {
  return fs.readdirSync(SCHEMA_DIR).filter((n) => n.endsWith('.schema.json'));
}

function formatErrors(errors) {
  return errors.map((e) => {
    const where = e.instancePath || '(root)';
    const extra = e.params?.additionalProperty ? ` "${e.params.additionalProperty}"` : '';
    const allowed = e.params?.allowedValues ? ` (allowed: ${e.params.allowedValues.join(', ')})` : '';
    return `${where}: ${e.message}${extra}${allowed}`;
  });
}

/** @returns {{valid: boolean, errors: string[]}} */
export function validate(schemaName, data) {
  const fn = getAjv().getSchema(schemaName);
  if (!fn) throw new Error(`Unknown schema: ${schemaName}`);
  const valid = fn(data);
  return { valid, errors: valid ? [] : formatErrors(fn.errors) };
}

export function assertValid(schemaName, data, label = schemaName) {
  const { valid, errors } = validate(schemaName, data);
  if (!valid) throw new Error(`${label} failed ${schemaName}:\n  - ${errors.join('\n  - ')}`);
  return data;
}
