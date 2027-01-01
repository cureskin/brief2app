import { preflight } from '../../core/delivery/gh-auth.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'gh',
  usage: [
    'gh preflight <owner/repo>',
  ],
};

export const run = async ([action, repo]) => {
  if (action !== 'preflight') throw new UsageError('gh preflight <owner/repo>');
  out(preflight(repo));
};
