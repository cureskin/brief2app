// Migration 002 (ADR-036): a generated profile with no plugin version (no provenance line: written by a plugin older than
// ADR-034) needs an update, so it is regenerated from the current plugin and stamped with the plugin version and hashes.
// Only the plugin's part is rewritten, as a fresh `agents write-developer` would write it from the file's own name, description
// and "Your repo" section: that section stays byte for byte, the goals that name the lane's repo and the description are
// kept, and the other CLI's copy is written too. When the plugin's part cannot be located (the heading is missing or twice, a section was added after it),
// nothing is replaced: the current version goes beside the file as `.new` with a WARN. A profile that cannot be regenerated
// from the file alone (onboard, or a compliance profile whose run is gone) is reported with the command that does.
// Deterministic: the profiles are rendered by the same code `brief2app agents refresh` uses.
import fs from 'node:fs';
import path from 'node:path';
import { context, plannedAdoptions } from '../lib/core/profiles/agent-sync.mjs';
import { sha256 } from '../lib/util/fsutil.mjs';
import { hosts } from '../lib/runtime/index.mjs';

const sha = (file) => (fs.existsSync(file) ? sha256(fs.readFileSync(file)) : null);

function plan({ root, env, config, pluginVersion }) {
  const owned = new Map(hosts(env).flatMap((h) => [...h.managedFiles(root)]));
  const found = plannedAdoptions({ ctx: context({ root, env, config, version: pluginVersion }), replace: (file) => owned.has(file) });
  const rel = (f) => path.relative(root, f).split(path.sep).join('/');
  const steps = found.adopt.map((a) => ({
    op: 'write', file: a.file, text: a.text, guard: a.replaces ? owned.get(a.file) : sha(a.file),
    reason: a.old === undefined ? `${a.role} is generated for the other CLI too (${a.runtime})` : `${a.role} recorded no plugin version: regenerated and stamped`,
  }));
  const taken = steps.filter((x) => owned.has(x.file)).map((x) => x.file);
  const manifest = hosts(env).map((h) => h.dropFromInstall(root, taken)).filter(Boolean);
  const warnings = [];
  for (const f of found.flagged) {
    steps.push({ op: 'write', file: `${f.file}.new`, text: f.text, guard: sha(`${f.file}.new`), reason: `${f.role}: ${f.reason}` });
    warnings.push(`${rel(f.file)} recorded no plugin version but its plugin part cannot be located (${f.reason}), so it stays: the current version is ${rel(f.file)}.new, merge it by hand`);
  }
  for (const a of found.adopt.filter((x) => x.note)) warnings.push(`${rel(a.file)}: ${a.note}`);
  for (const m of found.manual) warnings.push(`${rel(m.file)} recorded no plugin version and cannot be regenerated from the file (${m.reasons.at(-1)})`);
  const adopted = new Set(found.adopt.filter((a) => a.old !== undefined).map((a) => a.role));
  return { steps: [...steps, ...manifest], warnings, ...(adopted.size ? { detail: `adopted ${adopted.size} legacy profile${adopted.size === 1 ? '' : 's'} (plugin v${pluginVersion})` } : {}) };
}

export default {
  id: 2,
  name: 'adopt-legacy-profiles',
  description: 'regenerate and stamp the generated agent profiles that recorded no plugin version, keeping their repo section',
  check: (ctx) => {
    const p = plan(ctx);
    return { needed: p.steps.length > 0 || p.warnings.length > 0, reasons: [...p.steps.map((s) => s.reason), ...p.warnings] };
  },
  plan: (ctx) => plan(ctx),
  apply: (ctx, p) => {
    ctx.applySteps(p.steps);
    ctx.warnings.push(...p.warnings);
  },
};
