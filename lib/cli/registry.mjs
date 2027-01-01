import { run as initRun } from './commands/init-run.mjs';
import { run as resume } from './commands/resume.mjs';
import { run as next } from './commands/next.mjs';
import { run as step } from './commands/step.mjs';
import { run as recordArtifact } from './commands/record-artifact.mjs';
import { run as validate } from './commands/validate.mjs';
import { run as gaps } from './commands/gaps.mjs';
import { run as plan } from './commands/plan.mjs';
import { run as gate } from './commands/gate.mjs';
import { run as approve } from './commands/approve.mjs';
import { run as parallelism } from './commands/parallelism.mjs';
import { run as reviewScope } from './commands/review-scope.mjs';
import { run as requestSize } from './commands/request-size.mjs';
import { run as impact } from './commands/impact.mjs';
import { run as humanPrs } from './commands/human-prs.mjs';
import { run as affected } from './commands/affected.mjs';
import { run as onboard } from './commands/onboard.mjs';
import { run as adr } from './commands/adr.mjs';
import { run as compliance } from './commands/compliance.mjs';
import { run as sarif } from './commands/sarif.mjs';
import { run as port } from './commands/port.mjs';
import { run as agentsHealth } from './commands/agents-health.mjs';
import { run as lessons } from './commands/lessons.mjs';
import { run as agents } from './commands/agents.mjs';
import { run as setup } from './commands/setup.mjs';
import { run as runtimes } from './commands/runtimes.mjs';
import { run as watchPrs } from './commands/watch-prs.mjs';
import { run as prDigest } from './commands/pr-digest.mjs';
import { run as prThreads } from './commands/pr-threads.mjs';
import { run as resolveThread } from './commands/resolve-thread.mjs';
import { run as proof } from './commands/proof.mjs';
import { run as budget } from './commands/budget.mjs';
import { run as cost } from './commands/cost.mjs';
import { run as telemetry } from './commands/telemetry.mjs';
import { run as models } from './commands/models.mjs';
import { run as status } from './commands/status.mjs';
import { run as finish } from './commands/finish.mjs';
import { run as config } from './commands/config.mjs';
import { run as profiles } from './commands/profiles.mjs';
import { run as opencode } from './commands/opencode.mjs';
import { run as improve } from './commands/improve.mjs';
import { run as gh } from './commands/gh.mjs';
import { run as ci } from './commands/ci.mjs';
import { run as retro } from './commands/retro.mjs';
import { run as engines } from './commands/engines.mjs';
import { run as version } from './commands/version.mjs';
import { run as help } from './commands/help.mjs';

export const commands = {
  'init-run': initRun,
  resume: resume,
  next: next,
  step: step,
  'record-artifact': recordArtifact,
  validate: validate,
  gaps: gaps,
  plan: plan,
  gate: gate,
  approve: approve,
  parallelism: parallelism,
  'review-scope': reviewScope,
  'request-size': requestSize,
  impact: impact,
  'human-prs': humanPrs,
  affected: affected,
  onboard: onboard,
  adr: adr,
  compliance: compliance,
  sarif: sarif,
  port: port,
  'agents-health': agentsHealth,
  lessons: lessons,
  agents: agents,
  setup: setup,
  runtimes: runtimes,
  'watch-prs': watchPrs,
  'pr-digest': prDigest,
  'pr-threads': prThreads,
  'resolve-thread': resolveThread,
  proof: proof,
  budget: budget,
  cost: cost,
  telemetry: telemetry,
  models: models,
  status: status,
  finish: finish,
  config: config,
  profiles: profiles,
  opencode: opencode,
  improve: improve,
  gh: gh,
  ci: ci,
  retro: retro,
  engines: engines,
  version: version,
  help: help,
};
