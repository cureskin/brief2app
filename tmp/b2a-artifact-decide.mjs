import { projectRootOf, activeRun, hookLog } from '../hooks/scripts/_hook.mjs';
import { discover } from '../lib/core/profiles/catalog.mjs';
import { fixRoundThreadErrors } from '../lib/core/delivery/pr-threads.mjs';
import { checkResult, extractResult, isDeveloperRole, openShellsAtStop } from '../lib/policy/rules/artifact-contract.mjs';

export function decide(input, { env = process.env } = {}) {
  const projectRoot = projectRootOf(input, env);
  const run = activeRun(projectRoot);
  if (!run?.dir) return { exitCode: 0, stdout: '' };
  const name = String(input.agent_type || '').split(':').pop();
  const { profiles } = discover({ projectRoot });
  const profile = profiles[name];
  if (!profile) return { exitCode: 0, stdout: '' }; // not a brief2app role
  const result = extractResult(input.last_assistant_message);
  const errors = checkResult(result, profile, { runDir: run.dir, projectRoot });
  if (result?.status === 'done' && isDeveloperRole(name)) errors.push(...fixRoundThreadErrors(run.dir, name, input.last_assistant_message));
  const shells = openShellsAtStop(input, run);
  if (shells.length) {
    errors.push(`background shells still running: ${shells.map((sh) => `${sh.id} (${sh.command || 'command unknown'})`).join('; ')}. `
      + 'Wait for each completion notification and read its output once, or stop it with TaskStop; never return while a shell runs.');
  }
  if (!errors.length) return { exitCode: 0, stdout: '' };
  hookLog(run, { role: 'artifact-check', agent: name, decision: 'block', errors });
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      decision: 'block',
      reason: `brief2app artifact check failed for ${name}:\n- ${errors.slice(0, 20).join('\n- ')}\nFix the outputs, then end with the JSON result block again.`,
    }),
  };
}
