// The plugin file opencode loads (`brief2app opencode install` writes a one-line pointer to it into
// .opencode/plugins/). The behaviour lives in lib/runtime/opencode-plugin.mjs; see docs/OPENCODE.md.
import { fileURLToPath } from 'node:url';
import { definition } from '../lib/runtime/opencode-plugin.mjs';

export default definition({ root: fileURLToPath(new URL('..', import.meta.url)) });
