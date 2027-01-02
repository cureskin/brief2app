// Secret + org-data scanning. Used for logs/artifacts (mask) and self-improvement PRs (block/warn).

// Subset of gitleaks default rules, high-signal formats only.
export const SECRET_PATTERNS = [
  { id: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g },
  { id: 'github-fine-grained', re: /\bgithub_pat_[A-Za-z0-9_]{60,}\b/g },
  { id: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}\b/g },
  { id: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'stripe-key', re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    id: 'generic-assignment',
    re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?(?!\$\{|<|process\.env)[A-Za-z0-9/+_=-]{12,}["']?/gi,
    // A JWT header alone (base64 of {"alg":...}) is public, not a secret: test fixtures use it as a fake token prefix.
    ignore: (match) => isJwtHeaderOnly(match.replace(/^[^:=]*[:=]\s*["']?/, '').replace(/["']$/, '')),
  },
];

const JWT_HEADER_KEYS = new Set(['alg', 'typ', 'kid', 'cty']);

/** True when value is only a base64url JWT header, such as eyJhbGciOiJIUzI1NiJ9 = {"alg":"HS256"}. */
export function isJwtHeaderOnly(value) {
  if (!/^eyJ[A-Za-z0-9_-]+=*$/.test(value)) return false;
  try {
    const json = JSON.parse(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return json !== null && typeof json === 'object' && !Array.isArray(json) && Object.keys(json).length > 0 && Object.keys(json).every((k) => JWT_HEADER_KEYS.has(k));
  } catch {
    return false;
  }
}

export function findSecrets(text) {
  const hits = [];
  for (const { id, re, ignore } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      if (ignore && ignore(m[0])) continue;
      hits.push({ id, index: m.index, match: m[0] });
    }
  }
  return hits;
}

export function looksLikeSecret(value) {
  return typeof value === 'string' && findSecrets(value).length > 0;
}

export function redact(text) {
  let out = text;
  for (const { re, ignore } of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, (m) => (ignore && ignore(m) ? m : `${m.slice(0, 4)}***REDACTED***`));
  }
  return out;
}

const IGNORED_TERMS = new Set(['true', 'false', 'on', 'off', 'local', 'auto', 'none', 'github', 'https', 'node', 'main']);

/** Collect org-identifying strings from an effective config. */
export function orgTerms(config = {}) {
  const terms = new Set();
  if (config.org) terms.add(config.org);
  const walk = (v) => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(/https?:\/\/([^/\s:]+)/g)) terms.add(m[1]);
      for (const m of v.matchAll(/github:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/g)) {
        terms.add(m[1]);
        terms.add(`${m[1]}/${m[2]}`);
      }
      for (const m of v.matchAll(/[\w.+-]+@[\w-]+\.[\w.-]+/g)) terms.add(m[0]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(config);
  return [...terms].filter((t) => t.length >= 3 && !IGNORED_TERMS.has(t.toLowerCase()));
}

const ORG_DATA_PATTERNS = [
  { id: 'email', re: /[\w.+-]+@(?!example\.(?:com|org)|users\.noreply\.github\.com|anthropic\.com)[\w-]+\.[\w.-]+/g },
  { id: 'internal-host', re: /\b[\w-]+\.(?:internal|corp|local|lan|intranet)\b/g },
  { id: 'private-ip', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g },
];

/** Org-data scan: warnings, not blocks. */
export function findOrgData(text, terms = []) {
  const hits = [];
  for (const { id, re } of ORG_DATA_PATTERNS) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) hits.push({ id, index: m.index, match: m[0] });
  }
  const lower = text.toLowerCase();
  for (const t of terms) {
    let i = lower.indexOf(t.toLowerCase());
    while (i !== -1) {
      hits.push({ id: 'org-term', index: i, match: text.slice(i, i + t.length) });
      i = lower.indexOf(t.toLowerCase(), i + t.length);
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

// The guards are the policy: the hook scripts are shims now, so the rules (lib/policy/), the host shims that turn a tool event into a
// decision and back, and the opencode plugin entries are protected with them.
export const SENSITIVE_PATHS = [
  /^hooks\//, /^\.github\//, /^CODEOWNERS$/, /^schemas\/org-config/,
  /^lib\/policy\//, /^lib\/hosts\/claude-code\/hook-shim\.mjs$/, /^lib\/hosts\/opencode\/(?:plugin|package)\.mjs$/, /^opencode\//,
];

/** Changed paths in a unified diff, including renames/copies and mode changes (no ---/+++ lines). */
export function diffPaths(diff) {
  const paths = new Set();
  for (const m of diff.matchAll(/^\+\+\+ b\/(.+)$/gm)) paths.add(m[1]);
  for (const m of diff.matchAll(/^--- a\/(.+)$/gm)) paths.add(m[1]);
  for (const m of diff.matchAll(/^(?:rename|copy) (?:from|to) (.+)$/gm)) paths.add(m[1]);
  for (const m of diff.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) paths.add(m[1]).add(m[2]); // mode-only changes
  return [...paths];
}

/** Lines added to profile frontmatter that change tools/permissions. */
function profilePermissionChanges(diff) {
  const flagged = [];
  let file = null;
  for (const line of diff.split('\n')) {
    const m = line.match(/^\+\+\+ b\/(.+)$/);
    if (m) { file = m[1]; continue; }
    if (file && /^agents\/.+\.md$/.test(file) && /^\+\s*(tools|disallowedTools|permissionMode)\s*:/.test(line)) {
      flagged.push(`${file}: ${line.slice(1).trim()}`);
    }
  }
  return flagged;
}

/**
 * Pre-checks shown at G5.
 * @returns {{block: boolean, secrets: object[], orgData: object[], sensitive: string[]}}
 */
export function precheck({ diff, prBody = '', prTitle = '', config = {} }) {
  const all = `${prTitle}\n${prBody}\n${diff}`;
  const secrets = findSecrets(all);
  const addedOnly = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  const orgData = findOrgData(`${prTitle}\n${prBody}\n${addedOnly}`, orgTerms(config));
  const sensitive = [
    ...diffPaths(diff).filter((p) => SENSITIVE_PATHS.some((re) => re.test(p))),
    ...profilePermissionChanges(diff),
  ];
  return { block: secrets.length > 0, secrets: secrets.map(({ id, index }) => ({ id, index })), orgData, sensitive };
}
