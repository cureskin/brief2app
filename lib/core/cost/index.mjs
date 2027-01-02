// Cost sources behind one neutral interface (ADR-026). The core keeps the local ledger (ledger.jsonl, budget.check)
// as the one place budgets are enforced; a source only adds ledger entries (collect) or tags a spawned agent's
// telemetry (tagEnv). A source is `{ id, available(rt, telemetry), collect(ctx) -> [{ entry, seen }],
// tagEnv(tags, { rt, telemetry }) -> env }`. Org config `telemetry.source` picks them: `auto` (default) is
// claude-otel export (when an OTLP endpoint is set) plus claude-transcript for local budgets under Claude Code,
// and ledger-only elsewhere. A source the runtime cannot provide falls back to ledger-only with a reason, never a guess.
import { source as claudeOtel } from '../../hosts/claude-code/cost/otel.mjs';
import { source as claudeTranscript } from '../../hosts/claude-code/cost/transcript.mjs';
import { source as ledgerOnly } from './ledger-only.mjs';
import { unsupported } from '../../hosts/neutral/adapter.mjs';

export const SOURCES = Object.freeze({ [claudeOtel.id]: claudeOtel, [claudeTranscript.id]: claudeTranscript, [ledgerOnly.id]: ledgerOnly });
export const SOURCE_IDS = Object.freeze(['auto', ...Object.keys(SOURCES)]);

/**
 * The sources for a runtime and config: `{ sources: [source], notes: [string] }`. Notes say why a configured source
 * is not used (unsupported in this runtime, or no OTLP endpoint).
 */
export function selectSources({ rt, telemetry = {} } = {}) {
  const want = telemetry?.source ?? 'auto';
  if (!SOURCE_IDS.includes(want)) throw new Error(`telemetry.source must be one of ${SOURCE_IDS.join(', ')}, got "${want}"`);
  if (want === 'auto') {
    const picked = [claudeOtel, claudeTranscript].filter((s) => s.available(rt, telemetry));
    return { sources: picked.length ? picked : [ledgerOnly], notes: [] };
  }
  const s = SOURCES[want];
  if (s.available(rt, telemetry)) return { sources: [s], notes: [] };
  const capability = want === claudeTranscript.id ? 'subagentTranscripts' : 'otel';
  const reason = rt?.capabilities?.has(capability) ? `${want} needs telemetry.otlp.endpoint in the org config` : unsupported(rt?.id, capability, `cost source ${want}`).reason;
  return { sources: [ledgerOnly], notes: [`${reason}; using ledger-only`] };
}

/** Whether the selected sources include one by id. */
export const uses = (selection, id) => selection.sources.some((s) => s.id === id);

/**
 * Env for a spawned agent under the selected sources: `{ env, supported, reason? }`. A runtime without OTel export
 * answers `supported: false` with an empty env; under Claude Code with telemetry off the env is empty and supported.
 */
export function telemetryEnvFor({ rt, telemetry = {}, tags = {} } = {}) {
  if (!rt?.capabilities?.has('otel')) return { env: {}, ...unsupported(rt?.id, 'otel', 'telemetry export') };
  const env = Object.assign({}, ...selectSources({ rt, telemetry }).sources.map((s) => s.tagEnv(tags, { rt, telemetry })));
  return { env, supported: true };
}
