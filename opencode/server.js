// The server entry of brief2app as an opencode package plugin: package.json `exports` "." and "./server" point here, so
// `opencode plugin add github:flashsprintsolutions/brief2app#main` (or a `plugins` entry in opencode.jsonc) loads it.
// The behaviour lives in lib/runtime/opencode-package.mjs; see docs/OPENCODE.md. opencode/plugin.mjs is the older pointer
// target of `brief2app opencode install`, which stays as the fallback.
import { fileURLToPath } from 'node:url';
import { packageDefinition } from '../lib/runtime/opencode-package.mjs';

export default packageDefinition({ root: fileURLToPath(new URL('..', import.meta.url)) });
