// Standard OpenTelemetry SDK env (OTLP exporter and resource attributes) from the org's `telemetry` config and the
// run tags (ADR-026). Protocol only: no OTel package is added, and nothing here sends data. A runtime adapter that
// exports OTel (lib/hosts/claude-code/adapter.mjs) adds its own switch on top. The headers value is never put in the env map:
// the config names the env var that holds it (`otlp.headersEnv`), and the launcher copies it at launch time.
import { shQuote } from '../../util/shell-quote.mjs';

/** The four run tags stamped on every datapoint, in order, and their attribute names. */
export const TAGS = Object.freeze([['run', 'b2a.run'], ['phase', 'b2a.phase'], ['task', 'b2a.task'], ['role', 'b2a.role']]);
export const HEADERS_VAR = 'OTEL_EXPORTER_OTLP_HEADERS';

// Same id rule as the running-agents registry: low-cardinality ids, never free text.
const TAG_VALUE = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/;

/** Whether telemetry export is on: an OTLP endpoint is set (the default config has none, so it is off). */
export const exportEnabled = (telemetry) => Boolean(telemetry?.otlp?.endpoint);

/**
 * `OTEL_RESOURCE_ATTRIBUTES` value: the org's static attributes, then the b2a.* tags given (run, phase, task, role).
 * Values are percent-encoded (OTel's rule: no whitespace, quotes, commas, semicolons, backslashes or `=` in a value).
 */
export function resourceAttributes(tags = {}, statics = {}) {
  const pairs = Object.entries(statics ?? {}).filter(([k]) => !k.startsWith('b2a.')).map(([k, v]) => [k, String(v)]);
  for (const [tag, key] of TAGS) {
    const v = tags[tag];
    if (v == null || v === '') continue;
    if (!TAG_VALUE.test(String(v))) throw new Error(`${tag} "${v}" must be 1-128 letters, digits, ".", "_", ":", "@" or "-"`);
    pairs.push([key, String(v)]);
  }
  return pairs.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join(',');
}

/** The OTLP exporter env for the config, without the headers value. `{}` when export is off. */
export function otlpEnv(tags = {}, telemetry = {}) {
  if (!exportEnabled(telemetry)) return {};
  const ex = { metrics: true, logs: true, traces: false, ...(telemetry.exporters ?? {}) };
  const env = {
    OTEL_METRICS_EXPORTER: ex.metrics ? 'otlp' : 'none',
    OTEL_LOGS_EXPORTER: ex.logs ? 'otlp' : 'none',
    ...(ex.traces ? { OTEL_TRACES_EXPORTER: 'otlp' } : {}),
    OTEL_EXPORTER_OTLP_ENDPOINT: telemetry.otlp.endpoint,
    OTEL_EXPORTER_OTLP_PROTOCOL: telemetry.otlp.protocol ?? 'http/protobuf',
  };
  const attrs = resourceAttributes(tags, telemetry.resourceAttributes);
  if (attrs) env.OTEL_RESOURCE_ATTRIBUTES = attrs;
  if (telemetry.logToolDetails) env.OTEL_LOG_TOOL_DETAILS = '1';
  return env;
}

/** Name of the env var that holds the OTLP headers, or null. */
export const headersEnvName = (telemetry) => (exportEnabled(telemetry) && telemetry.otlp.headersEnv) || null;


/**
 * `export` lines for a POSIX shell. The headers line refers to the named variable (`"$NAME"`), so its value is
 * expanded by the shell at launch and never printed.
 */
export function shellLines(env, { headersEnv = null } = {}) {
  const lines = Object.entries(env).map(([k, v]) => `export ${k}=${shQuote(v)}`);
  if (headersEnv && Object.keys(env).length) lines.push(`export ${HEADERS_VAR}="$${headersEnv}"`);
  return lines;
}
