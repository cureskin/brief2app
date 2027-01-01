import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFileSync } from 'node:child_process';
import { PLUGIN_ROOT } from '../../../core/setup/deps.mjs';
import { validate, schemaNames } from '../../../util/validate.mjs';
import { parseYamlSafe, validateLayer } from '../../../core/config/resolve.mjs';
import { checkProfile } from '../../../core/profiles/catalog.mjs';
import { readJson } from '../../../util/fsutil.mjs';
import { findSecrets, diffPaths, SENSITIVE_PATHS } from '../../../core/improve/redact.mjs';
import { checkForkRepository, readManifest } from '../../../core/improve/improve-target.mjs';
import { DEFAULT_TIERS, MODEL_TIERS } from '../../../core/budget/models.mjs';
import { UsageError } from '../../shared/errors.mjs';
import { out } from '../../shared/io.mjs';

/** A plugin profile names its model tier, and its Claude `model` is the built-in model of that tier (one default). */
function tierErrors(profile, file) {
  const tier = profile.x.modelTier;
  if (!tier) return [`${file}: x-brief2app.modelTier is required for plugin profiles (${MODEL_TIERS.join('|')})`];
  const want = DEFAULT_TIERS[tier];
  return profile.frontmatter.model === want ? [] : [`${file}: model "${profile.frontmatter.model}" must be "${want}", the built-in model of modelTier ${tier}`];
}

function gitDiff(base) {
  return execFileSync('git', ['diff', `${base}...HEAD`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export const meta = {
  name: 'ci',
  hidden: true,
  usage: [
    'ci validate-profiles|validate-examples|protected-paths|secrets-scan|check-repository|release-check|pr-text --pr <json>',
  ],
};

export const run = async ([action, ...rest]) => {
  const { values } = parseArgs({ args: rest, options: { base: { type: 'string', default: 'origin/main' }, pr: { type: 'string' } } });
  if (action === 'validate-profiles') {
    const errors = [];
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.md')) files.push(p); } };
    walk(path.join(PLUGIN_ROOT, 'agents'));
    const names = new Set();
    for (const f of files) {
      const r = checkProfile(fs.readFileSync(f, 'utf8'), path.relative(PLUGIN_ROOT, f));
      errors.push(...r.errors);
      if (r.profile) {
        if (names.has(r.profile.name)) errors.push(`duplicate role ${r.profile.name}`);
        names.add(r.profile.name);
        for (const io of [...r.profile.x.inputs, ...r.profile.x.outputs]) if (io.schema && !schemaNames().includes(io.schema)) errors.push(`${f}: unknown schema ${io.schema}`);
        errors.push(...tierErrors(r.profile, path.relative(PLUGIN_ROOT, f)));
      }
    }
    const total = files.reduce((a, f) => a + (checkProfile(fs.readFileSync(f, 'utf8'), f).profile?.frontmatter.description.length || 0), 0);
    if (total > 6000) errors.push(`combined agent descriptions are ${total} chars; keep under 6000`);
    out({ valid: !errors.length, profiles: files.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'validate-examples') {
    const errors = [];
    const tmpl = path.join(PLUGIN_ROOT, 'templates', 'org-config.example.yaml');
    try { validateLayer(parseYamlSafe(fs.readFileSync(tmpl, 'utf8'), tmpl), tmpl); } catch (e) { errors.push(e.message); }
    const dflt = path.join(PLUGIN_ROOT, 'defaults', 'org-config.default.yaml');
    try { validateLayer(parseYamlSafe(fs.readFileSync(dflt, 'utf8'), dflt), dflt); } catch (e) { errors.push(e.message); }
    const exDir = path.join(PLUGIN_ROOT, 'test', 'fixtures', 'valid');
    for (const f of fs.existsSync(exDir) ? fs.readdirSync(exDir) : []) {
      const schema = f.replace(/\..*$/, '') + '.schema.json';
      const r = validate(schema, readJson(path.join(exDir, f)));
      if (!r.valid) errors.push(`${f}: ${r.errors.join('; ')}`);
    }
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'protected-paths') {
    const diff = gitDiff(values.base);
    const sensitive = diffPaths(diff).filter((p) => SENSITIVE_PATHS.some((re) => re.test(p)));
    out({ sensitive, note: sensitive.length ? 'Protected paths changed: a security CODEOWNER must approve.' : 'No protected paths changed.' });
    if (sensitive.length && process.env.B2A_SELF_IMPROVEMENT_PR === '1') {
      process.stderr.write('Self-improvement PRs may not change protected paths.\n');
      process.exitCode = 1;
    }
  } else if (action === 'secrets-scan') {
    const diff = gitDiff(values.base);
    const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
    const hits = findSecrets(added).filter((h) => !/REDACTED|EXAMPLE|example/.test(h.match));
    out({ secrets: hits.map((h) => ({ id: h.id })) });
    if (hits.length) process.exitCode = 1;
  } else if (action === 'pr-text') {
    // PR metadata only (title, description, comments). Text comes from env/file, never argv.
    if (!values.pr) throw new UsageError('ci pr-text --pr <file with {title, body, comments[]}>');
    const { title = '', body = '', comments = [] } = JSON.parse(fs.readFileSync(values.pr, 'utf8'));
    const errors = [];
    if (!/^(feat|fix|docs|refactor|test|chore|perf|ci|build|style|revert)(\([\w./-]+\))?!?: \S/.test(title)) errors.push(`PR title is not a Conventional Commit ("type(scope): summary"); the squash merge becomes the release-please commit: ${JSON.stringify(title)}`);
    const texts = [['title', title], ['description', body], ...comments.map((c, i) => [`comment ${i + 1}`, c])];
    for (const [where, text] of texts) {
      for (const h of findSecrets(text || '').filter((x) => !/REDACTED|EXAMPLE|example/.test(x.match))) errors.push(`possible secret (${h.id}) in PR ${where}`);
    }
    if (process.env.B2A_SELF_IMPROVEMENT_PR === '1') {
      for (const section of ['## Problem', '## How it was tested']) if (!body.includes(section)) errors.push(`self-improvement PR description is missing "${section}"`);
    }
    out({ valid: !errors.length, errors });
    if (errors.length) process.exitCode = 1;
  } else if (action === 'check-repository') {
    const r = checkForkRepository({ currentRepo: process.env.GITHUB_REPOSITORY });
    out(r);
    if (!r.ok) process.exitCode = 1;
  } else if (action === 'release-check') {
    const manifest = readManifest();
    const market = readJson(path.join(PLUGIN_ROOT, '.claude-plugin', 'marketplace.json'));
    const errors = [];
    for (const p of market.plugins) if ('version' in p) errors.push(`marketplace entry ${p.name} must not set version (plugin.json wins)`);
    if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(manifest.version)) errors.push(`plugin.json version ${manifest.version} is not semver`);
    out({ valid: !errors.length, version: manifest.version, errors });
    if (errors.length) process.exitCode = 1;
  } else throw new UsageError('ci validate-profiles|validate-examples|protected-paths|secrets-scan|check-repository|release-check|pr-text');
};
