// The host adapter contract (docs/ADAPTERS.md, ADR-024, ADR-040): what every adapter provides, and which methods a
// declared capability requires. A new CLI is supported by an adapter that passes `assertAdapter`; the core asks an
// adapter for a capability before it uses it, and a feature that needs one the host lacks answers `supported: false`.

/** Methods of every adapter (the neutral adapter provides them; a host adapter overrides what its host has). */
export const BASE_METHODS = Object.freeze([
  'agentProfilesDir', 'agentsHealth', 'dataDir', 'defaultTiers', 'exportProfile', 'headlessArgs', 'knownDataDirs', 'modelFor',
  'projectRoot', 'sessionId', 'telemetryEnv', 'transcripts', 'usage',
]);

/** Methods an adapter must have when it declares the capability: the layout and mirror of a CLI that keeps its own folders. */
export const CAPABILITY_METHODS = Object.freeze({
  hooks: ['layout', 'managedFiles', 'alsoReads', 'setupFiles'],
  subagentTranscripts: ['transcripts', 'usage'],
});

/** Throws when `adapter` lacks an id, a capability set, a base method, or a method one of its capabilities requires. */
export function assertAdapter(adapter) {
  const problems = [];
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id) problems.push('id');
  if (!(adapter?.capabilities instanceof Set)) problems.push('capabilities (a Set)');
  for (const m of BASE_METHODS) if (typeof adapter?.[m] !== 'function') problems.push(m);
  for (const cap of adapter?.capabilities ?? []) {
    for (const m of CAPABILITY_METHODS[cap] ?? []) if (typeof adapter[m] !== 'function') problems.push(`${m} (capability ${cap})`);
  }
  if (problems.length) throw new Error(`host adapter ${adapter?.id ?? '?'} does not meet the contract: missing ${problems.join(', ')}`);
  return adapter;
}
