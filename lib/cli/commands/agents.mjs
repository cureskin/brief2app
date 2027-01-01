import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fetchProfileDir } from '../../core/profiles/catalog.mjs';
import * as impact from '../../core/impact/impact.mjs';
import { runtime } from '../../hosts/index.mjs';
import * as registry from '../../core/delivery/agents-registry.mjs';
import * as agentSync from '../../core/profiles/agent-sync.mjs';
import * as setup from '../../core/setup/setup-migrate.mjs';
import * as lane from '../../core/profiles/agent-lane.mjs';
import { UsageError } from '../shared/errors.mjs';
import { effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

const AGENTS_USAGE = 'agents start <runId> <taskId> --agent-id <id> --role <role> [--lane <l>] [--phase <p>] [--worktree <dir>] | agents stop <runId> --agent-id <id> | agents list <runId>'
  + ' | agents status [<runId>] [--global] | agents refresh [<runId>] [--dry-run] [--force] [--prune] [--global] | agents write-developer <runId> --repo <repo> --description <text> --preamble-file <file> [--kind developer|migration] [--force]';

/** `agents status|refresh|write-developer`: generated agents and skills against the plugin and the run (ADR-034). */
async function agentsSync(action, positionals, values) {
  const root = projectRoot();
  const run = positionals[0] ?? null;
  const dir = run ? runCtx(run).dir : null;
  const config = dir ? effectiveOf(dir)?.config ?? null : await agentSync.loadConfig({ root });
  if (action === 'write-developer') {
    if (!run || !values.repo || !values.description || !values['preamble-file']) throw new UsageError(AGENTS_USAGE);
    const kind = values.kind ?? 'developer';
    if (!Object.hasOwn(lane.LANES, kind)) throw new UsageError(`--kind must be developer or migration; ${AGENTS_USAGE}`);
    const role = kind === 'migration' ? impact.migrationRole(values.repo) : impact.developerRole(values.repo);
    const collision = impact.roleCollisions([values.repo])[0];
    if (collision) throw new Error(collision);
    const r = agentSync.writeLaneDeveloper({
      root, run, role, description: values.description, preamble: fs.readFileSync(path.resolve(root, values['preamble-file']), 'utf8'), config, rt: runtime(), force: values.force, laneId: kind, repo: values.repo,
    });
    out({ ...r, role, next: r.errors ? undefined : 'run "profiles validate"; if the session does not list the new agent type, ask the human to reload agents (/agents) once' });
    if (r.errors) process.exitCode = 1;
    return;
  }
  const opts = { root, run, config, global: values.global };
  if (action === 'status') { out(agentSync.status(opts)); return; }
  const extensionDir = config?.extensions?.agentProfiles ? await fetchProfileDir(config.extensions.agentProfiles, { projectRoot: root }).catch(() => undefined) : undefined;
  const r = agentSync.refresh({ ...opts, extensionDir, dryRun: values['dry-run'], force: values.force, prune: values.prune });
  out({ ...r, summary: agentSync.summary(r) });
  if (r.errors.length) process.exitCode = 1;
}

export const meta = {
  name: 'agents',
  usage: [
    'agents start <runId> <taskId> --agent-id <id> --role <r> [--lane --phase --worktree] | agents stop <runId> --agent-id <id> | agents list <runId>   (registry of running agents, agents-running.json)',
    'agents status [<runId>] [--global]',
    'agents refresh [<runId>] [--dry-run] [--force] [--prune] [--global]   (generated agents, skills and commands against the plugin: up-to-date, stale, update-required (no plugin version), hand-edited, orphaned; refresh regenerates the stale and update-required ones, a .new beside a hand-edited one; ADR-034, ADR-036)',
    'agents write-developer <runId> --repo <repo> --description <text> --preamble-file <file> [--kind developer|migration] [--force]   (the <repo>-developer or <repo>-migration-developer of the continuous flow, with its provenance)',
  ],
};

export const run = async ([action, ...rest]) => {
  if (!['start', 'stop', 'list', 'status', 'refresh', 'write-developer'].includes(action)) throw new UsageError(AGENTS_USAGE);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'agent-id': { type: 'string' }, role: { type: 'string' }, lane: { type: 'string' }, phase: { type: 'string' }, worktree: { type: 'string' },
    global: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }, force: { type: 'boolean', default: false }, prune: { type: 'boolean', default: false },
    repo: { type: 'string' }, description: { type: 'string' }, 'preamble-file': { type: 'string' }, kind: { type: 'string' },
  } });
  if (['status', 'refresh', 'write-developer'].includes(action)) return agentsSync(action, positionals, values);
  const { dir } = runCtx(positionals[0]);
  const file = registry.registryFile(dir);
  if (action === 'list') {
    out(registry.readRegistry(file));
    return;
  }
  if (!values['agent-id']) throw new UsageError(AGENTS_USAGE);
  if (action === 'stop') {
    out({ agentId: values['agent-id'], stopped: await registry.stopAgent(file, values['agent-id']) });
    return;
  }
  const taskId = positionals[1];
  if (!taskId || !values.role || positionals.length > 2) throw new UsageError(AGENTS_USAGE);
  const gate = await setup.gate({ root: projectRoot(), config: effectiveOf(dir)?.config ?? null });
  if (gate.why) throw new Error(`no new agent: ${gate.why}`);
  const entry = await registry.startAgent(file, { agentId: values['agent-id'], taskId, role: values.role, lane: values.lane, phase: values.phase, worktree: values.worktree });
  out({ agentId: values['agent-id'], ...entry });
};
