// Claude adapter cost source (ADR-026): Claude Code's native OpenTelemetry export to the org's OTel backend, every
// datapoint stamped with b2a.run, b2a.phase, b2a.task and b2a.role. Export only: it collects nothing into the
// ledger and never feeds budget checks, and the plugin never queries the backend. The env itself comes from the
// runtime adapter's telemetryEnv (lib/hosts/claude-code/adapter.mjs), so this file names no host env var.
import { exportEnabled } from '../../../core/cost/otlp.mjs';

export const ID = 'claude-otel';

export const source = Object.freeze({
  id: ID,
  /** The runtime exports OTel and the org config sets an OTLP endpoint. */
  available: (rt, telemetry) => Boolean(rt?.capabilities?.has('otel')) && exportEnabled(telemetry),
  collect: () => [],
  tagEnv: (tags, { rt, telemetry } = {}) => rt.telemetryEnv(tags, { telemetry }),
});
