#!/usr/bin/env node
// The brief2app CLI pinned to the opencode host: the skills rendered for opencode call this entry, so the host is a property
// of the command and no skill text carries an environment prefix. The same CLI as bin/brief2app.mjs.
process.env.B2A_RUNTIME = 'opencode';
const { main } = await import('../lib/cli/main.mjs');
await main(process.argv.slice(2));
