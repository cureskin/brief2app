// Resolve where self-improvement PRs go. First match wins:
// org selfImprove.target (unless auto) -> plugin.json repository -> marketplace install source.
import fs from 'node:fs';
import path from 'node:path';
import { PLUGIN_ROOT } from '../setup/deps.mjs';

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Normalize github:owner/repo, https://github.com/owner/repo(.git), git@github.com:owner/repo.git, owner/repo. */
export function parseRepo(value) {
  if (!value || typeof value !== 'string') return null;
  const v = value.trim()
    .replace(/^github:/, '')
    .replace(/^https:\/\/github\.com\//, '')
    .replace(/^git@github\.com:/, '')
    .replace(/\.git$/, '')
    .replace(/\/$/, '');
  return REPO_RE.test(v) ? v : null;
}

export function readManifest(root = PLUGIN_ROOT) {
  return JSON.parse(fs.readFileSync(path.join(root, '.claude-plugin', 'plugin.json'), 'utf8'));
}

/**
 * @returns {{repo: string|null, via: string, warnings: string[]}}
 */
export function resolveTarget({ orgTarget, manifest = readManifest(), marketplaceSource } = {}) {
  const warnings = [];
  const installed = parseRepo(marketplaceSource);
  if (orgTarget && orgTarget !== 'auto') {
    const repo = parseRepo(orgTarget);
    if (!repo) throw new Error(`selfImprove.target "${orgTarget}" is not github:owner/repo`);
    return { repo, via: 'org-config', warnings };
  }
  const fromManifest = parseRepo(manifest.repository);
  if (fromManifest) {
    if (installed && installed.toLowerCase() !== fromManifest.toLowerCase()) {
      warnings.push(
        `plugin.json repository (${fromManifest}) differs from the marketplace it was installed from (${installed}). ` +
          `If this is a fork, update "repository" in .claude-plugin/plugin.json.`,
      );
    }
    return { repo: fromManifest, via: 'plugin.json', warnings };
  }
  if (installed) return { repo: installed, via: 'marketplace', warnings };
  return { repo: null, via: 'none', warnings: ['No self-improvement target could be resolved; proposals will be saved locally.'] };
}

/** CI check: in a fork, plugin.json repository must point at the fork. */
export function checkForkRepository({ manifest = readManifest(), currentRepo }) {
  const declared = parseRepo(manifest.repository);
  const current = parseRepo(currentRepo);
  if (!current) return { ok: true, message: 'GITHUB_REPOSITORY not set; skipping fork check' };
  if (!declared) return { ok: false, message: 'plugin.json "repository" is missing or not a GitHub repo URL' };
  if (declared.toLowerCase() !== current.toLowerCase()) {
    return { ok: false, message: `plugin.json repository is ${declared} but this repo is ${current}. Forks must point "repository" at the fork.` };
  }
  return { ok: true, message: `repository matches ${current}` };
}
