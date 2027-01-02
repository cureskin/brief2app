import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Whether the module at `metaUrl` (import.meta.url) is the script node was started with; compares file paths, so encoded characters match. */
export const isMain = (metaUrl) => process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
