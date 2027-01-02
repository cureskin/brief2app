import fs from 'node:fs';
import path from 'node:path';
import { parseRepo } from '../../../core/improve/improve-target.mjs';

export const insideDir = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

export const realOr = (p, fallback) => { try { return fs.realpathSync(p); } catch { return fallback; } };

// Only GitHub URLs identify a repo; a bare owner/repo as a URL is a local path.
export const githubRepo = (url) => (/^(https:\/\/github\.com\/|git@github\.com:)/.test(url) ? parseRepo(url)?.toLowerCase() : null);
