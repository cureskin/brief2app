#!/usr/bin/env node
// SessionStart: installed plugins do not ship node_modules. Install pinned runtime
// dependencies into ${CLAUDE_PLUGIN_DATA} when package-lock.json changes, then bring the project's generated agents
// up to date with the plugin: pending setup migrations first, then the agent refresh and the runtime mirror (lib/core/setup/session-start.mjs,
// ADR-034 and ADR-036; after the install, since it needs the dependencies).
import { fileURLToPath } from 'node:url';
import { ensureDeps } from '../../lib/infra/deps-install.mjs';
import { dataDirs } from '../../lib/hosts/index.mjs';
import { projectRootOf, readInput } from '../../lib/hosts/claude-code/hook-shim.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const say = (systemMessage) => process.stdout.write(JSON.stringify({ systemMessage }));

try {
  ensureDeps({ root, data: process.env.CLAUDE_PLUGIN_DATA, also: dataDirs() });
} catch (err) {
  say(`brief2app: could not install dependencies into plugin data dir: ${String(err.stderr || err.message).slice(0, 300)}. Run: cd "$CLAUDE_PLUGIN_DATA" && npm ci --omit=dev`);
  process.exit(0);
}

try {
  const { context, loadConfig } = await import('../../lib/core/profiles/agent-sync.mjs');
  const { sessionStart } = await import('../../lib/core/setup/session-start.mjs');
  const project = projectRootOf(readInput());
  const { warnings } = await sessionStart({ ctx: context({ root: project, config: await loadConfig({ root: project }) }) });
  if (warnings.length) say(warnings.join('\n'));
} catch (err) {
  say(`brief2app: could not check the generated agents: ${err.message}`);
}
