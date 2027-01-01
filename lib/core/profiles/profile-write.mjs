// Write one generated agent profile to every CLI folder of the project (ADR-036): a project used from Claude Code and
// opencode must hold the same profile in both formats, whichever runtime generates it. Each folder gets its runtime's
// format (the adapter's `exportProfile`) and the same provenance record (lib/core/profiles/agent-provenance.mjs), so both copies are
// refreshed together and `agents status` sees one profile. Neutral: the folders and formats come from the adapters.
import fs from 'node:fs';
import path from 'node:path';
import * as prov from './agent-provenance.mjs';
import { atomicWrite } from '../../util/fsutil.mjs';
import { checkProfile } from './catalog.mjs';
import { writeTargets } from '../../runtime/index.mjs';

/**
 * `{ written, kept, errors }` (file lists). `text` is the profile in the plugin's source format, `record` the provenance
 * `{ kind, role, ref, sources }` and `canon` how its kind hashes a file (see `stamp`). `keep(existingText)` true leaves a
 * file in a folder alone (a hand-written profile of that name). `active` is the running runtime's id.
 */
export function writeProfile({ root, env = process.env, active, role, text, models, tiers, record, canon, keep = () => false }) {
  const out = { written: [], kept: [], errors: [] };
  for (const target of writeTargets(root, env, active)) {
    const file = path.join(target.dir, `${role}.md`);
    if (fs.existsSync(file) && keep(fs.readFileSync(file, 'utf8'))) { out.kept.push(file); continue; }
    const exported = target.exportProfile(text, { models, tiers });
    const { errors } = checkProfile(exported, file, { plugin: false });
    if (errors.length) { out.errors.push(...errors); continue; }
    atomicWrite(file, prov.stamp(exported, record, canon ? { canon } : {}));
    out.written.push(file);
  }
  return out;
}
