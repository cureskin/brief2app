import * as initRun from './commands/init-run.mjs';
import * as onboard from './commands/onboard.mjs';
import * as requestSize from './commands/request-size.mjs';
import * as impact from './commands/impact.mjs';
import * as humanPrs from './commands/human-prs.mjs';
import * as engines from './commands/engines.mjs';
import * as adr from './commands/adr.mjs';
import * as resume from './commands/resume.mjs';
import * as next from './commands/next.mjs';
import * as status from './commands/status.mjs';
import * as finish from './commands/finish.mjs';
import * as step from './commands/step.mjs';
import * as recordArtifact from './commands/record-artifact.mjs';
import * as validate from './commands/validate.mjs';
import * as gaps from './commands/gaps.mjs';
import * as plan from './commands/plan.mjs';
import * as gate from './commands/gate.mjs';
import * as approve from './commands/approve.mjs';
import * as budget from './commands/budget.mjs';
import * as affected from './commands/affected.mjs';
import * as retro from './commands/retro.mjs';
import * as cost from './commands/cost.mjs';
import * as telemetry from './commands/telemetry.mjs';
import * as models from './commands/models.mjs';
import * as parallelism from './commands/parallelism.mjs';
import * as reviewScope from './commands/review-scope.mjs';
import * as compliance from './commands/compliance.mjs';
import * as port from './commands/port.mjs';
import * as watchPrs from './commands/watch-prs.mjs';
import * as prDigest from './commands/pr-digest.mjs';
import * as proof from './commands/proof.mjs';
import * as prThreads from './commands/pr-threads.mjs';
import * as resolveThread from './commands/resolve-thread.mjs';
import * as sarif from './commands/sarif.mjs';
import * as agentsHealth from './commands/agents-health.mjs';
import * as agents from './commands/agents.mjs';
import * as lessons from './commands/lessons.mjs';
import * as setup from './commands/setup.mjs';
import * as runtimes from './commands/runtimes.mjs';
import * as config from './commands/config.mjs';
import * as profiles from './commands/profiles.mjs';
import * as opencode from './commands/opencode.mjs';
import * as improve from './commands/improve.mjs';
import * as gh from './commands/gh.mjs';
import * as ci from './commands/internal/ci.mjs';
import * as version from './commands/version.mjs';
import { renderHelp } from './help.mjs';

export const modules = Object.freeze({
  'init-run': initRun,
  onboard: onboard,
  'request-size': requestSize,
  impact: impact,
  'human-prs': humanPrs,
  engines: engines,
  adr: adr,
  resume: resume,
  next: next,
  status: status,
  finish: finish,
  step: step,
  'record-artifact': recordArtifact,
  validate: validate,
  gaps: gaps,
  plan: plan,
  gate: gate,
  approve: approve,
  budget: budget,
  affected: affected,
  retro: retro,
  cost: cost,
  telemetry: telemetry,
  models: models,
  parallelism: parallelism,
  'review-scope': reviewScope,
  compliance: compliance,
  port: port,
  'watch-prs': watchPrs,
  'pr-digest': prDigest,
  proof: proof,
  'pr-threads': prThreads,
  'resolve-thread': resolveThread,
  sarif: sarif,
  'agents-health': agentsHealth,
  agents: agents,
  lessons: lessons,
  setup: setup,
  runtimes: runtimes,
  config: config,
  profiles: profiles,
  opencode: opencode,
  improve: improve,
  gh: gh,
  ci: ci,
  version: version,
});

export const commands = {
  'init-run': initRun.run,
  onboard: onboard.run,
  'request-size': requestSize.run,
  impact: impact.run,
  'human-prs': humanPrs.run,
  engines: engines.run,
  adr: adr.run,
  resume: resume.run,
  next: next.run,
  status: status.run,
  finish: finish.run,
  step: step.run,
  'record-artifact': recordArtifact.run,
  validate: validate.run,
  gaps: gaps.run,
  plan: plan.run,
  gate: gate.run,
  approve: approve.run,
  budget: budget.run,
  affected: affected.run,
  retro: retro.run,
  cost: cost.run,
  telemetry: telemetry.run,
  models: models.run,
  parallelism: parallelism.run,
  'review-scope': reviewScope.run,
  compliance: compliance.run,
  port: port.run,
  'watch-prs': watchPrs.run,
  'pr-digest': prDigest.run,
  proof: proof.run,
  'pr-threads': prThreads.run,
  'resolve-thread': resolveThread.run,
  sarif: sarif.run,
  'agents-health': agentsHealth.run,
  agents: agents.run,
  lessons: lessons.run,
  setup: setup.run,
  runtimes: runtimes.run,
  config: config.run,
  profiles: profiles.run,
  opencode: opencode.run,
  improve: improve.run,
  gh: gh.run,
  ci: ci.run,
  version: version.run,
  help: async () => { process.stdout.write(renderHelp(Object.values(modules).map((m) => m.meta))); },
};
