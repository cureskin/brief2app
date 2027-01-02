import { pluginVersion } from '../core/setup/deps.mjs';

/** The help text, generated from the `meta` each command module exports; a `hidden` command is callable but not listed. */
export function renderHelp(metas) {
  const lines = metas.filter((m) => !m.hidden).flatMap((m) => m.usage.map((u) => `  ${u}`));
  return `brief2app ${pluginVersion()}\nUsage: node bin/brief2app.mjs <command> [...]\n${lines.join('\n')}\n`;
}
