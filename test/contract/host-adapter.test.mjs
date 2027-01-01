// Contract test of the host adapters (lib/hosts/contract.mjs): every registered adapter meets it, and the contract
// rejects an adapter that lacks a base method or the methods of a capability it declares.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RUNTIMES } from '../../lib/hosts/index.mjs';
import { assertAdapter, BASE_METHODS, CAPABILITY_METHODS } from '../../lib/hosts/contract.mjs';

test('every registered host adapter meets the contract', () => {
  for (const [id, create] of Object.entries(RUNTIMES)) {
    const adapter = create({ B2A_RUNTIME: id });
    assert.equal(assertAdapter(adapter), adapter);
    assert.equal(adapter.id, id);
  }
});

test('the contract names what is missing', () => {
  const neutral = RUNTIMES.neutral({});
  assert.throws(() => assertAdapter({ ...neutral, modelFor: undefined }), /missing modelFor/);
  assert.throws(() => assertAdapter({ ...neutral, capabilities: ['hooks'] }), /capabilities \(a Set\)/);
  assert.throws(() => assertAdapter({ ...neutral, capabilities: new Set(['hooks']) }), /layout \(capability hooks\)/);
  assert.throws(() => assertAdapter(null), /does not meet the contract/);
});

test('every capability method is a method adapters can have', () => {
  for (const methods of Object.values(CAPABILITY_METHODS)) assert.ok(methods.length);
  assert.ok(BASE_METHODS.includes('projectRoot'));
});
