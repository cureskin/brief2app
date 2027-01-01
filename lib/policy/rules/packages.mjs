import { segments, stripPrefix } from '../shell/parse.mjs';

const INSTALL_RES = [
  { mgr: 'npm', re: /^(npm|pnpm|yarn|bun)$/, sub: new Set(['install', 'i', 'add', 'in', 'isntall']) },
  { mgr: 'pip', re: /^(pip|pip3|uv|poetry)$/, sub: new Set(['install', 'add']) },
  { mgr: 'cargo', re: /^cargo$/, sub: new Set(['add', 'install']) },
  { mgr: 'go', re: /^go$/, sub: new Set(['get', 'install']) },
];

function pkgName(spec) {
  // @scope/name@1.2.3 -> @scope/name ; name==1.0 -> name ; name@latest -> name
  if (spec.startsWith('@')) return spec.split('@').slice(0, 2).join('@');
  return spec.split(/[@=<>~![]/)[0];
}

/** Packages named in install commands. */
export function installedPackages(command) {
  const out = [];
  for (const raw of segments(command)) {
    const seg = stripPrefix(raw);
    for (const { mgr, re, sub } of INSTALL_RES) {
      if (!re.test(seg[0] || '')) continue;
      if (!sub.has(seg[1])) continue;
      for (const a of seg.slice(2)) {
        if (a.startsWith('-')) continue;
        if (a.startsWith('.') || a.startsWith('/') || (a.includes('/') && !a.startsWith('@'))) continue; // local paths
        out.push({ mgr, name: pkgName(a) });
      }
    }
  }
  return out;
}

export function checkPackages(command, ctx) {
  const pkgs = installedPackages(command);
  if (!pkgs.length) return null;
  const config = ctx.effective?.config || {};
  const deny = new Set((config.licensing?.denylist || []).map((l) => l.toLowerCase()));
  const deps = ctx.architecture?.dependencies || [];
  const byName = new Map(deps.map((d) => [d.name.toLowerCase(), d]));
  const frameworksLocked = (config.locked || []).some((k) => k === 'frameworks' || k.startsWith('frameworks.'));
  for (const p of pkgs) {
    const d = byName.get(p.name.toLowerCase());
    if (d && deny.has(String(d.license).toLowerCase())) {
      return `package ${p.name} has licence ${d.license}, which is on licensing.denylist`;
    }
    if (frameworksLocked && !d) {
      return `package ${p.name} is not in the approved dependency set (architecture.json) and frameworks are locked by org config`;
    }
  }
  return null;
}

/** Install commands whose package has a denylisted licence, or is unapproved while the org config locks the frameworks. */
export const packages = {
  id: 'packages',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || event.tool !== 'Bash') return null;
    return checkPackages(String(event.toolInput?.command || ''), { effective: facts.effective, architecture: facts.architecture });
  },
};
