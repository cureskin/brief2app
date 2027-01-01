// A self-improvement PR may not change the guards. They moved from hooks/scripts into lib/policy and the host shims (ADR-040),
// so the protected paths follow them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SENSITIVE_PATHS } from '../lib/core/improve/redact.mjs';
import { ROOT } from './helpers.mjs';

const protectedPath = (p) => SENSITIVE_PATHS.some((re) => re.test(p));

test('the guard rules, the host shims and the plugin entries are protected paths', () => {
  for (const p of ['hooks/scripts/git-guard.mjs', 'lib/policy/rules/git/command.mjs', 'lib/policy/engine.mjs', 'lib/hosts/claude-code/hook-shim.mjs', 'lib/hosts/opencode/plugin.mjs', 'lib/hosts/opencode/package.mjs', 'opencode/server.js', '.github/CODEOWNERS', 'schemas/org-config.schema.json']) {
    assert.equal(protectedPath(p), true, p);
  }
  for (const p of ['lib/core/proof/proof-report.mjs', 'lib/cli/commands/proof.mjs', 'lib/hosts/opencode/skills.mjs', 'docs/ADAPTERS.md']) assert.equal(protectedPath(p), false, p);
});

test('CODEOWNERS names every protected folder of the policy', () => {
  const owners = fs.readFileSync(path.join(ROOT, '.github', 'CODEOWNERS'), 'utf8');
  for (const p of ['/hooks/', '/lib/policy/', '/lib/hosts/claude-code/hook-shim.mjs', '/lib/hosts/opencode/plugin.mjs', '/lib/hosts/opencode/package.mjs', '/opencode/']) assert.ok(owners.includes(`\n${p} `), p);
});
