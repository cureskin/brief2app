// Contract of a CLI command module (lib/cli/commands, ADR-040): it exports `run` and a `meta` with its name and usage
// lines, the name is the file name, and only a module under internal/ is hidden from help.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../helpers.mjs';
import { modules, commands } from '../../lib/cli/registry.mjs';

const DIR = path.join(ROOT, 'lib', 'cli', 'commands');
const files = fs.readdirSync(DIR, { recursive: true }).filter((f) => f.endsWith('.mjs')).map((f) => f.split(path.sep));

test('every command file is registered once, under its file name', () => {
  assert.deepEqual(Object.keys(modules).sort(), files.map((f) => f.at(-1).replace(/\.mjs$/, '')).sort());
  assert.deepEqual(Object.keys(commands).sort(), [...Object.keys(modules), 'help'].sort());
});

test('every command module exports run and a meta that names it', () => {
  for (const [name, m] of Object.entries(modules)) {
    assert.equal(typeof m.run, 'function', name);
    assert.equal(m.meta.name, name);
    assert.ok(Array.isArray(m.meta.usage) && m.meta.usage.every((u) => typeof u === 'string' && u.startsWith(name)), `${name} usage lines start with the command name`);
  }
});

test('a command is hidden from help only when it lives under internal/', () => {
  const internal = new Set(files.filter((f) => f.includes('internal')).map((f) => f.at(-1).replace(/\.mjs$/, '')));
  for (const [name, m] of Object.entries(modules)) assert.equal(Boolean(m.meta.hidden), internal.has(name), name);
});
