import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { validate } from '../lib/util/validate.mjs';
import { FIX } from './helpers.mjs';

const adr = () => JSON.parse(fs.readFileSync(path.join(FIX, 'valid', 'adr.json'), 'utf8'));

test('adr schema: integration delivery options with coverage, human setup and limits', () => {
  assert.deepEqual(validate('adr.schema.json', adr()).errors ?? [], []);
  const { options, ...plain } = adr();
  assert.equal(options.length, 2);
  assert.equal(validate('adr.schema.json', plain).valid, true, 'options stay optional');
});

test('adr schema: options need at least two choices and each its coverage, setup and limits', () => {
  const one = adr();
  one.options = one.options.slice(0, 1);
  assert.equal(validate('adr.schema.json', one).valid, false, 'a single option is no choice');
  for (const field of ['covers', 'humanSetup', 'limits', 'name']) {
    const bad = adr();
    delete bad.options[1][field];
    assert.equal(validate('adr.schema.json', bad).valid, false, `missing ${field}`);
  }
  const noSetup = adr();
  noSetup.options[0].humanSetup = [];
  assert.equal(validate('adr.schema.json', noSetup).valid, false, 'setup steps must be listed');
  const badId = adr();
  badId.options[0].covers = ['chat'];
  assert.equal(validate('adr.schema.json', badId).valid, false, 'covers takes requirement ids');
  const extra = adr();
  extra.options[0].price = 'free';
  assert.equal(validate('adr.schema.json', extra).valid, false, 'unknown option fields are rejected');
});
