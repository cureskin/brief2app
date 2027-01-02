// Scanner findings for the reviewers: parse SARIF 2.1.0 from the CI scanners (Gitleaks, Trivy, Semgrep CE with org
// rules) and the optional claude-security adapter, tag each finding with brief2app control ids, a control domain and
// SCF ids (from PR-04's lookup, when loaded), and cut the diff hunks that hold a finding's lines, so the security and
// compliance reviewers read findings JSON and those hunks instead of the whole diff. Plain code: no scanner runs here
// and nothing is fetched but the CI artifacts (`gh run download`, read-only). See templates/ci/README.md and ADR-027.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from '../setup/deps.mjs';
import { parseYamlSafe } from '../config/resolve.mjs';
import { DOMAINS, library } from './compliance.mjs';

export const RULE_MAP_FILE = path.join(PLUGIN_ROOT, 'defaults', 'compliance', 'rule-map.yaml');
/** The template's scanners, all enabled by default (security.scanners.enabled). */
export const TOOLS = Object.freeze(['gitleaks', 'trivy', 'semgrep']);
/** Optional Claude adapter whose SARIF goes through the same mapper. */
export const OPTIONAL_TOOL = 'claude-security';
export const LEVELS = Object.freeze(['error', 'warning', 'note', 'none']);
export const DEFAULT_FAIL_ON = Object.freeze(['error']);
export const ARTIFACT_PREFIX = 'b2a-sarif-';
export const FETCH_FILE = 'b2a-sarif-fetch.json';
export const DEFAULT_WORKFLOW = 'security-scan.yml';
const DOMAIN_IDS = DOMAINS.map((d) => d.id);
const MESSAGE_MAX = 500;

/** security.scanners with defaults: { enabled, rulesRef, failOn, workflow }. */
export function scannerConfig(config = {}) {
  const s = config?.security?.scanners ?? {};
  return { enabled: s.enabled ?? [...TOOLS], rulesRef: s.rulesRef ?? null, failOn: s.failOn ?? [...DEFAULT_FAIL_ON], workflow: s.workflow ?? DEFAULT_WORKFLOW };
}

/**
 * Whether the security reviewer may also run claude-security's scan-changes: only under a runtime that reports the
 * claudeSecurity capability (Claude Code with the plugin installed) and with security.claudeSecurity not off.
 */
export function claudeSecurityStatus(config = {}, rt = { capabilities: new Set() }) {
  const mode = config?.security?.claudeSecurity ?? 'auto';
  if (mode === 'off') return { use: false, reason: 'security.claudeSecurity is off' };
  if (!rt.capabilities?.has('claudeSecurity')) return { use: false, reason: `the ${rt.id ?? 'current'} runtime has no claudeSecurity capability (Claude Code with the claude-security plugin installed); skipped` };
  return { use: true, reason: 'claude-security is installed and security.claudeSecurity is auto' };
}

// ---- SARIF parsing

/** gitleaks | trivy | semgrep | claude-security, or the driver name in lower case with dashes. */
export function toolId(driverName) {
  const n = String(driverName ?? '').toLowerCase();
  if (n.includes('gitleaks')) return 'gitleaks';
  if (n.includes('trivy')) return 'trivy';
  if (n.includes('semgrep') || n.includes('opengrep')) return 'semgrep';
  if (/claude[\s_-]*security/.test(n)) return OPTIONAL_TOOL;
  return n.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'unknown';
}

const CI_WORKSPACE = /^\/(?:home\/runner\/work\/[^/]+\/[^/]+|github\/workspace|__w\/[^/]+\/[^/]+)\//;

/**
 * A repo-relative path from a SARIF artifact URI: relative URIs as they are; file:// and absolute paths made relative
 * to the URI base (originalUriBaseIds), the repo root or a GitHub runner workspace; leading ./ dropped.
 */
export function normUri(uri, { base, repoRoot } = {}) {
  let p = String(uri ?? '');
  try { p = decodeURIComponent(p); } catch { /* keep as is */ }
  p = p.replace(/^file:\/\//, '').replace(/\\/g, '/');
  const strip = (prefix) => {
    if (!prefix) return false;
    let b = String(prefix).replace(/^file:\/\//, '').replace(/\\/g, '/');
    if (!b.endsWith('/')) b += '/';
    if (p.startsWith(b)) { p = p.slice(b.length); return true; }
    return false;
  };
  if (p.startsWith('/') && !strip(base) && !strip(repoRoot && path.resolve(repoRoot))) p = p.replace(CI_WORKSPACE, '');
  return p.replace(/^(\.\/)+/, '');
}

const asList = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : String(v).split(/,\s*/));

/** CWE ids ("CWE-89") named in tags ("CWE-89: ...", "external/cwe/cwe-89") or cwe fields. */
export function cwesOf(...sources) {
  const out = new Set();
  for (const v of sources.flatMap(asList)) for (const m of String(v).matchAll(/cwe[-/]?(\d+)/gi)) out.add(`CWE-${Number(m[1])}`);
  return [...out].sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
}

/**
 * Rule metadata as one flat object of lists: SARIF rule and result properties (except tags), each tag as a bare entry
 * of `tags` and, for `key:value` or `key=value` tags, under its key; then the org rule file's metadata (Semgrep).
 */
export function metadataOf(rule, result, extra) {
  const meta = {};
  const add = (k, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) return;
    for (const x of asList(v)) if (typeof x !== 'object' && !(meta[k] ??= []).includes(String(x))) meta[k].push(String(x));
  };
  for (const props of [rule?.properties, result?.properties, extra]) {
    if (!props || typeof props !== 'object') continue;
    for (const [k, v] of Object.entries(props)) {
      if (k !== 'tags') { add(k, v); continue; }
      for (const tag of asList(v)) {
        add('tags', tag);
        const m = /^([A-Za-z0-9_.-]+)[:=]\s*(.+)$/.exec(String(tag));
        if (m && !/^cwe/i.test(m[1])) add(m[1], m[2]);
      }
    }
  }
  return meta;
}

/** The org rule metadata for a SARIF rule id: an exact id, or a Semgrep id prefixed with its rules folder path. */
function ruleMeta(ruleMetadata, tool, ruleId) {
  if (!ruleMetadata?.size || tool !== 'semgrep' || !ruleId) return undefined;
  if (ruleMetadata.has(ruleId)) return ruleMetadata.get(ruleId);
  for (const [id, meta] of ruleMetadata) if (ruleId.endsWith(`.${id}`)) return meta;
  return undefined;
}

function ruleOf(run, result) {
  const comps = [run.tool?.driver, ...(run.tool?.extensions ?? [])];
  const ref = result.rule ?? {};
  const comp = comps[(ref.toolComponent?.index ?? -1) + 1] ?? run.tool?.driver;
  const index = ref.index ?? result.ruleIndex;
  const rules = comp?.rules ?? [];
  const id = result.ruleId ?? ref.id ?? (Number.isInteger(index) ? rules[index]?.id : undefined);
  return (Number.isInteger(index) && rules[index]) || rules.find((r) => r.id === id) || comps.flatMap((c) => c?.rules ?? []).find((r) => r.id === id) || { id };
}

/**
 * Parse one SARIF log: { runs: [{ tool, version, results: [finding without mapping] }] }. Throws on a file that is not
 * SARIF 2.1.x. `ruleMetadata` (Map rule id -> metadata) adds the org Semgrep rules' metadata.
 */
export function parseSarif(doc, { repoRoot, ruleMetadata } = {}) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.runs)) throw new Error('not a SARIF log: no runs array');
  if (doc.version && !String(doc.version).startsWith('2.1')) throw new Error(`unsupported SARIF version ${doc.version} (2.1.0 expected)`);
  return {
    runs: doc.runs.map((run) => {
      const driver = run.tool?.driver ?? {};
      const tool = toolId(driver.name);
      const base = run.originalUriBaseIds?.SRCROOT?.uri ?? run.originalUriBaseIds?.['%SRCROOT%']?.uri;
      const results = [];
      for (const result of run.results ?? []) {
        if (result.suppressions?.some((s) => !s.status || s.status === 'accepted')) continue;
        if (result.baselineState === 'absent') continue;
        const rule = ruleOf(run, result);
        const ruleId = String(result.ruleId ?? rule.id ?? 'unknown');
        const extra = ruleMeta(ruleMetadata, tool, ruleId);
        const metadata = metadataOf(rule, result, extra);
        const loc = result.locations?.[0]?.physicalLocation ?? {};
        const art = loc.artifactLocation ?? {};
        const uriBase = art.uriBaseId ? run.originalUriBaseIds?.[art.uriBaseId]?.uri ?? base : base;
        const region = loc.region ?? {};
        const startLine = Number.isInteger(region.startLine) && region.startLine > 0 ? region.startLine : 1;
        const endLine = Number.isInteger(region.endLine) && region.endLine >= startLine ? region.endLine : startLine;
        const text = result.message?.text ?? result.message?.markdown ?? rule.shortDescription?.text ?? rule.fullDescription?.text ?? ruleId;
        results.push({
          tool, ruleId,
          cwe: cwesOf(metadata.cwe, metadata.tags, extra?.cwe),
          level: LEVELS.includes(result.level) ? result.level : LEVELS.includes(rule.defaultConfiguration?.level) ? rule.defaultConfiguration.level : 'warning',
          file: normUri(art.uri ?? '', { base: uriBase, repoRoot }),
          startLine, endLine,
          message: String(text).replace(/\s+/g, ' ').trim().slice(0, MESSAGE_MAX),
          metadata,
        });
      }
      return { tool, version: driver.semanticVersion ?? driver.version ?? null, results };
    }),
  };
}

// ---- the rule map

/** Problems in a rule map: unknown control ids or domains, entries without exactly one matcher. */
export function ruleMapErrors(map, { lib = library(), label = 'rule map' } = {}) {
  const errors = [];
  if (!map || typeof map !== 'object') return [`${label}: not a mapping`];
  if (map.version !== undefined && map.version !== 1) errors.push(`${label}: version must be 1`);
  const control = (id, where) => { if (!lib.controls.has(id)) errors.push(`${label} ${where}: unknown control ${id}`); };
  const domain = (d, where) => { if (!DOMAIN_IDS.includes(d)) errors.push(`${label} ${where}: unknown domain ${d} (one of ${DOMAIN_IDS.join(', ')})`); };
  for (const [d, ids] of Object.entries(map.domainControls ?? {})) {
    domain(d, `domainControls.${d}`);
    if (!Array.isArray(ids)) errors.push(`${label} domainControls.${d}: a list of control ids`);
    else ids.forEach((id) => control(id, `domainControls.${d}`));
  }
  if (map.rules !== undefined && !Array.isArray(map.rules)) errors.push(`${label}: rules must be a list`);
  (Array.isArray(map.rules) ? map.rules : []).forEach((r, i) => {
    const where = `rules[${i}]`;
    if (!r || typeof r !== 'object') { errors.push(`${label} ${where}: not a mapping`); return; }
    const kinds = ['ruleId', 'metadata', 'cwe'].filter((k) => r[k] !== undefined);
    if (kinds.length !== 1) errors.push(`${label} ${where}: needs exactly one of ruleId, metadata or cwe`);
    if (r.metadata !== undefined && (typeof r.metadata !== 'object' || Array.isArray(r.metadata) || !Object.keys(r.metadata).length)) errors.push(`${label} ${where}: metadata is a mapping of key: value`);
    if (r.cwe !== undefined && !/^CWE-\d+$/.test(String(r.cwe))) errors.push(`${label} ${where}: cwe must look like CWE-89`);
    if (!Array.isArray(r.controls)) errors.push(`${label} ${where}: controls must be a list`);
    else r.controls.forEach((id) => control(id, where));
    if (r.domain === undefined) errors.push(`${label} ${where}: domain required`);
    else domain(r.domain, where);
    if (r.severity !== undefined && !LEVELS.includes(r.severity)) errors.push(`${label} ${where}: severity must be one of ${LEVELS.join(', ')}`);
  });
  return errors;
}

/** Parse a rule map from YAML text and check it; throws with every problem. */
export function parseRuleMap(text, label, { lib } = {}) {
  const map = parseYamlSafe(text, label) ?? {};
  const errors = ruleMapErrors(map, { lib, label });
  if (errors.length) throw new Error(errors.join('; '));
  return { version: 1, domainControls: map.domainControls ?? {}, rules: map.rules ?? [] };
}

let builtIn;
/** The plugin's rule map (defaults/compliance/rule-map.yaml). */
export const defaultRuleMap = () => (builtIn ??= parseRuleMap(fs.readFileSync(RULE_MAP_FILE, 'utf8'), 'defaults/compliance/rule-map.yaml'));

const wildcard = (pattern) => new RegExp(`^${String(pattern).split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
const toolHit = (entry, f) => entry.tool === undefined || entry.tool === f.tool;
const metaHit = (entry, f) => Object.entries(entry.metadata).every(([k, v]) => (f.metadata[k] ?? []).some((x) => x.toLowerCase() === String(v).toLowerCase()));
function hit(entry, f) {
  if (!toolHit(entry, f)) return false;
  if (entry.ruleId !== undefined) return wildcard(entry.ruleId).test(f.ruleId);
  if (entry.metadata !== undefined) return metaHit(entry, f);
  return f.cwe.includes(entry.cwe);
}
const result = (entry, via) => ({ controls: [...entry.controls], domain: entry.domain, ...(entry.severity ? { severity: entry.severity } : {}), via });

/**
 * Map one parsed finding: { controls, domain, severity?, via } or null when unmapped. Precedence: the org map (first
 * entry in file order), then the plugin's ruleId entries (exact, then wildcard), then metadata (a `b2a-domain` key on
 * the rule first, then the map's metadata entries), then CWE.
 */
export function mapFinding(f, { org = null, base = defaultRuleMap() } = {}) {
  const orgHit = (org?.rules ?? []).find((e) => hit(e, f));
  if (orgHit) return result(orgHit, 'org rule map');
  const byId = base.rules.filter((e) => e.ruleId !== undefined && hit(e, f));
  const exact = byId.find((e) => !String(e.ruleId).includes('*')) ?? byId[0];
  if (exact) return result(exact, `ruleId ${exact.ruleId}`);
  const own = f.metadata['b2a-domain']?.[0];
  if (own && DOMAIN_IDS.includes(own)) {
    const controls = f.metadata['b2a-controls']?.length ? f.metadata['b2a-controls'] : (org?.domainControls?.[own] ?? base.domainControls[own] ?? []);
    return { controls: [...controls], domain: own, via: 'metadata b2a-domain' };
  }
  const meta = base.rules.find((e) => e.metadata !== undefined && hit(e, f));
  if (meta) return result(meta, `metadata ${Object.entries(meta.metadata).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
  const cwe = base.rules.find((e) => e.cwe !== undefined && hit(e, f));
  return cwe ? result(cwe, `cwe ${cwe.cwe}`) : null;
}

// ---- diff hunks

/** A unified diff by file: [{ file, header: [lines], hunks: [{ start, end, lines: [lines] }] }] (new-side line ranges). */
export function parseDiff(text) {
  const files = [];
  let cur = null;
  let hunk = null;
  for (const line of String(text ?? '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = { file: null, header: [line], hunks: [] };
      files.push(cur);
      hunk = null;
      continue;
    }
    if (!cur) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      const start = Number(h[1]);
      const count = h[2] === undefined ? 1 : Number(h[2]);
      hunk = { start, end: start + count - 1, lines: [line] };
      cur.hunks.push(hunk);
      continue;
    }
    if (hunk) { hunk.lines.push(line); continue; }
    cur.header.push(line);
    if (line.startsWith('+++ ')) cur.file = line.startsWith('+++ b/') ? line.slice(6) : null;
  }
  for (const f of files) for (const h of f.hunks) while (h.lines.length > 1 && h.lines.at(-1) === '') h.lines.pop();
  return files.filter((f) => f.file);
}

const overlaps = (h, f) => h.end >= h.start && f.startLine <= h.end && f.endLine >= h.start;

/**
 * Only the hunks that hold a finding's lines, with their file headers: '' when no finding is in the diff. Marks each
 * finding with inDiff.
 */
export function cutHunks(diffText, findings) {
  const files = parseDiff(diffText);
  const out = [];
  for (const f of findings) f.inDiff = false;
  for (const file of files) {
    const mine = findings.filter((f) => f.file === file.file);
    const keep = file.hunks.filter((h) => {
      const hits = mine.filter((f) => overlaps(h, f));
      for (const f of hits) f.inDiff = true;
      return hits.length > 0;
    });
    if (keep.length) out.push(...file.header, ...keep.flatMap((h) => h.lines));
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

// ---- inputs on disk

/** SARIF logs and org rule files under the given folders (recursively): { sarif: [file], rules: [file], fetch }. */
export function scanInputs(dirs) {
  const sarif = [];
  const rules = [];
  let fetch = null;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.sarif(\.json)?$/i.test(e.name)) sarif.push(p);
      else if (/\.ya?ml$/i.test(e.name)) rules.push(p);
      else if (e.name === FETCH_FILE) fetch = JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  };
  for (const d of dirs) {
    if (!fs.existsSync(d)) throw new Error(`SARIF folder ${d} does not exist`);
    if (fs.statSync(d).isDirectory()) walk(d);
    else sarif.push(d);
  }
  return { sarif, rules, fetch };
}

/**
 * Org Semgrep rule metadata by rule id from rule files ({ rules: [{ id, metadata }] }): { metadata: Map, errors }.
 * YAML without a rules list is ignored; a file that does not parse is an error (its rules' metadata is missing).
 */
export function ruleMetadataFrom(files) {
  const out = new Map();
  const errors = [];
  for (const file of files) {
    let doc;
    try { doc = parseYamlSafe(fs.readFileSync(file, 'utf8'), file); } catch (err) { errors.push(`rule file ${err.message}`); continue; }
    for (const r of Array.isArray(doc?.rules) ? doc.rules : []) {
      if (r && typeof r.id === 'string' && r.metadata && typeof r.metadata === 'object') out.set(r.id, r.metadata);
    }
  }
  return { metadata: out, errors };
}

// ---- the report

const order = (a, b) => a.tool.localeCompare(b.tool) || a.file.localeCompare(b.file) || a.startLine - b.startLine || a.ruleId.localeCompare(b.ruleId);

/**
 * Map SARIF logs ([{ file, doc }]) to the findings report body: { tools, findings, unmapped, domains, failing, errors }.
 * `scfOf(controlId)` gives the SCF ids of a control (PR-04's lookup), or [] when SCF is not loaded.
 */
export function mapSarif(logs, { enabled = TOOLS, org = null, base = defaultRuleMap(), scfOf = () => [], ruleMetadata, repoRoot, failOn = DEFAULT_FAIL_ON } = {}) {
  const tools = new Map(enabled.map((t) => [t, { tool: t, version: null, ran: false }]));
  const findings = [];
  const seen = new Set();
  const unmapped = new Map();
  const errors = [];
  for (const { file, doc } of logs) {
    let parsed;
    try { parsed = parseSarif(doc, { repoRoot, ruleMetadata }); } catch (err) { errors.push(`${file}: ${err.message}`); continue; }
    for (const run of parsed.runs) {
      const t = tools.get(run.tool) ?? { tool: run.tool, version: null, ran: false };
      tools.set(run.tool, { ...t, ran: true, version: t.version ?? run.version });
      for (const r of run.results) {
        const key = [r.tool, r.ruleId, r.file, r.startLine, r.endLine].join('\0');
        if (seen.has(key)) continue;
        seen.add(key);
        const m = mapFinding(r, { org, base });
        if (!m) {
          const k = `${r.tool}\0${r.ruleId}`;
          unmapped.set(k, { tool: r.tool, ruleId: r.ruleId, count: (unmapped.get(k)?.count ?? 0) + 1 });
        }
        const controls = m?.controls ?? [];
        findings.push({
          tool: r.tool, ruleId: r.ruleId, cwe: r.cwe, severity: m?.severity ?? r.level, file: r.file, startLine: r.startLine, endLine: r.endLine,
          message: r.message, controls, scf: [...new Set(controls.flatMap((c) => scfOf(c) ?? []))].sort(), domain: m?.domain ?? 'appsec', mappedBy: m?.via ?? 'unmapped',
        });
      }
    }
  }
  findings.sort(order);
  const domains = {};
  for (const f of findings) domains[f.domain] = (domains[f.domain] ?? 0) + 1;
  return {
    tools: [...tools.values()].sort((a, b) => a.tool.localeCompare(b.tool)),
    findings,
    unmapped: [...unmapped.values()].sort((a, b) => a.tool.localeCompare(b.tool) || a.ruleId.localeCompare(b.ruleId)),
    domains: Object.fromEntries(Object.entries(domains).sort(([a], [b]) => DOMAIN_IDS.indexOf(a) - DOMAIN_IDS.indexOf(b))),
    failing: findings.filter((f) => failOn.includes(f.severity)).length,
    errors,
  };
}

/** SCF ids per control from the run's compliance-scope.json (applicable controls, overlay applied). */
export function scfFromScope(scope) {
  const byId = new Map((scope?.controls ?? []).filter((c) => c.applicable && Array.isArray(c.scf)).map((c) => [c.id, c.scf]));
  return (id) => byId.get(id) ?? [];
}

export const findingsFile = (runDir, phase, task) => path.join(runDir, 'artifacts', `phase-${phase}`, `scanner-findings-${task}.json`);
export const hunksFile = (runDir, phase, task) => path.join(runDir, 'artifacts', `phase-${phase}`, `scanner-hunks-${task}.diff`);

// ---- fetching the CI artifacts (read-only gh)

function runGh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, maxBuffer: 64 << 20 });
}

export const PR_KEY = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/;

/**
 * Download the `b2a-sarif-*` artifacts of the latest completed scan workflow run on a PR's head into `dir`: a REST GET
 * for the head, `gh run list` for the run and `gh run download` for the artifacts; nothing is written to GitHub.
 * Returns { pr, head, runId, dir, artifacts } or { pr, head, pending: true } while no run has completed.
 */
export function fetchSarif({ pr, dir, workflow = DEFAULT_WORKFLOW, gh = runGh, now = () => new Date() }) {
  const m = PR_KEY.exec(pr ?? '');
  if (!m) throw new Error(`--pr must look like owner/repo#123, got ${JSON.stringify(pr)}`);
  const [, repo, number] = m;
  const head = gh(['api', `repos/${repo}/pulls/${number}`, '--jq', '.head.sha']).trim();
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`cannot read the head of ${pr}: ${JSON.stringify(head)}`);
  const runs = JSON.parse(gh(['run', 'list', '--repo', repo, '--commit', head, '--workflow', workflow, '--json', 'databaseId,status,conclusion,createdAt', '--limit', '20']) || '[]');
  const done = runs.filter((r) => r.status === 'completed').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  if (!done.length) return { pr, head, pending: true, reason: runs.length ? `the ${workflow} run on ${head.slice(0, 7)} has not completed` : `no ${workflow} run on ${head.slice(0, 7)} yet` };
  const runId = done[0].databaseId;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  gh(['run', 'download', String(runId), '--repo', repo, '--pattern', `${ARTIFACT_PREFIX}*`, '--dir', dir]);
  const artifacts = fs.readdirSync(dir).filter((n) => n.startsWith(ARTIFACT_PREFIX)).sort();
  const meta = { pr, repo, number: Number(number), head, runId, workflow, conclusion: done[0].conclusion ?? null, fetchedAt: now().toISOString(), artifacts };
  fs.writeFileSync(path.join(dir, FETCH_FILE), `${JSON.stringify(meta, null, 2)}\n`);
  return { ...meta, dir };
}
