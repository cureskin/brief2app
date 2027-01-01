import { resolveConfig } from '../../core/config/resolve.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out, projectRoot } from '../shared/io.mjs';
import { profileCatalog } from '../shared/run-context.mjs';

export const meta = {
  name: 'profiles',
  usage: [
    'profiles list|validate',
  ],
};

export const run = async ([action]) => {
  const root = projectRoot();
  const r = await profileCatalog(await resolveConfig({ projectRoot: root }));
  if (action === 'list') out({ profiles: Object.values(r.profiles).map((p) => ({ name: p.name, origin: p.origin, tier: p.x.tier, model: p.frontmatter.model })), warnings: r.warnings, errors: r.errors });
  else if (action === 'validate') {
    out({ valid: !r.errors.length, errors: r.errors, warnings: r.warnings });
    if (r.errors.length) process.exitCode = 1;
  } else throw new UsageError('profiles list|validate');
};
