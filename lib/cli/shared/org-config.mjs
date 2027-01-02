import path from 'node:path';
import { parseRef } from '../../core/config/resolve.mjs';
import * as orgMemory from '../../core/config/org-memory.mjs';
import * as st from '../../core/run/state.mjs';
import { readJsonIfExists } from '../../util/fsutil.mjs';
import { requiredCompanionsProblem } from '../../core/setup/companions.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import { runtime } from '../../hosts/index.mjs';

/**
 * Keep an org config the person gave with `--org-config` for the workspace's later commands in either CLI
 * (lib/core/config/org-memory.mjs), once it has loaded. Returns `{ ref, rememberedAt }` or null (no flag, or it did not load).
 */
export function rememberOrgFlag(root, flag, effective) {
  if (!flag?.trim() || !effective.sources.some((x) => x.layer === 'flag' && x.sha256)) return null;
  const entry = orgMemory.remember(root, parseRef(flag, root), { runtime: runtime().id });
  if (entry) st.ensureGitignore(root);
  return entry;
}

/** Refuse when the org config requires a companion plugin (companions.<name>: require) that is not detected as installed. */
export function assertRequiredCompanions(config, root, surface) {
  const problem = requiredCompanionsProblem(config, runtime(), process.env, root);
  if (problem) throw new Error(`${surface}: ${problem}`);
}

export const onboardEffective = (root, project) => readJsonIfExists(path.join(pp.onboardingDir(root, project), 'effective-config.json'));
