import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { shArg, shQuote } from '../lib/util/shell-quote.mjs';

test('shQuote and shArg give the shell exactly one word, whatever the value holds', () => {
  for (const value of ['plain', '/a b/c', "O'Neil", 'a;b', '$HOME `x`', '', '"q"', 'a\nb']) {
    for (const quote of [shQuote, shArg]) {
      const r = spawnSync('sh', ['-c', `printf %s ${quote(value)}`], { encoding: 'utf8' });
      assert.equal(r.stdout, value, `${quote.name}(${JSON.stringify(value)})`);
    }
  }
  assert.equal(shArg('/tmp/app-1/.opencode'), '/tmp/app-1/.opencode', 'a plain path is left as it is');
  assert.equal(shArg('/tmp/a b'), "'/tmp/a b'");
  assert.equal(shQuote("it's"), "'it'\\''s'");
});
