import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertValid } from '../../util/validate.mjs';
import { resolveConfig } from '../../core/config/resolve.mjs';
import * as budget from '../../core/budget/budget.mjs';
import { readJsonIfExists, writeJson } from '../../util/fsutil.mjs';
import * as pp from '../../core/project/project-profile.mjs';
import * as engines from '../../infra/engines/index.mjs';
import * as engineInstall from '../../infra/engines/install.mjs';
import { ENGINE_ENV } from '../../infra/tools.mjs';
import { sharedDataDir } from '../../hosts/index.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, runCtx } from '../shared/run-context.mjs';
import { enginePlan, ensureEnginesFor } from '../shared/engines.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'engines',
  usage: [
    'engines install [--engine <id>] [--check]',
    'engines status [--repo <path>]',
    'engines outdated   (code-graph engines: install the pinned versions into the plugin data dir, integrity-checked; what runs; newer upstream releases for a pin bump)',
    'engines report <runId> | --project <name> | --file <f>   (per-engine report of added, confirmed and contradicted items, time and cost)',
  ],
};

export const run = async ([action, ...args]) => {
  const usage = 'engines install [--engine <id>] [--check] [--org-config <ref>] | engines status [--repo <path>] [--org-config <ref>] | engines outdated | '
    + 'engines report <runId> | engines report --project <name> | engines report --file <engine-report.json> [--ledger <ledger.jsonl>]';
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    repo: { type: 'string' }, 'org-config': { type: 'string' }, project: { type: 'string' }, file: { type: 'string' }, ledger: { type: 'string' },
    engine: { type: 'string' }, check: { type: 'boolean', default: false },
  } });
  const root = projectRoot();
  const enginesDir = engines.engineDataDir(sharedDataDir());
  if (action === 'install') {
    const pins = engineInstall.enginePins();
    if (values.engine && !pins[values.engine]) throw new UsageError(`--engine must be one of ${Object.keys(pins).join(', ')}`);
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] });
    const config = effective.config;
    // Without --engine: the engines the config does not turn off. With --engine: that one, whatever the config says.
    const keys = Object.keys(engines.ENGINE_KEYS).filter((k) => (values.engine ? engines.ENGINE_KEYS[k].includes(values.engine) : true));
    const chosen = values.engine ? [values.engine] : [...new Set(keys.filter((k) => engines.settingOf(config, k) !== 'off').map((k) => engines.engineIdOf(config, k)))];
    if (values.check) {
      const list = Object.values(pins).map((pin) => ({ ...engineInstall.checkInstall(enginesDir, pin), wanted: chosen.includes(pin.id) }));
      const ok = list.every((e) => !e.wanted || e.installed);
      out({ dataDir: enginesDir, ok, engines: list, ...(ok ? {} : { next: `brief2app engines install${values.engine ? ` --engine ${values.engine}` : ''}` }) });
      if (!ok) process.exitCode = 1;
      return;
    }
    const forced = values.engine ? Object.fromEntries(keys.map((k) => [k, values.engine])) : null;
    const r = await ensureEnginesFor(forced ? { ...config, engines: { ...(config.engines ?? {}), ...forced } } : config, 'engines install', { keys });
    out({ dataDir: enginesDir, engines: r.engines, warnings: r.warnings });
    return;
  }
  if (action === 'outdated') {
    const list = engineInstall.outdated(engineInstall.enginePins());
    out({ engines: list, outdated: list.filter((e) => e.status === 'outdated').map((e) => e.id),
      note: 'Versions change only by a pin bump in a plugin release: PINNED and PINNED_INSTALL in lib/infra/tools.mjs (sha256 or lockfile) in one PR (docs/ORG-SETUP.md section 10). unknown = the upstream check failed (offline or no gh); nothing was changed.' });
    return;
  }
  if (action === 'status') {
    const effective = await resolveConfig({ projectRoot: root, flag: values['org-config'] });
    const plan = enginePlan(effective.config);
    const repo = path.resolve(root, values.repo ?? '.');
    const pins = engineInstall.enginePins();
    const list = Object.keys(engines.ENGINE_KEYS).map((key) => {
      const { engine, entry } = engines.resolveEngine(plan, key, { repo });
      const have = pins[entry.id] ? engineInstall.installed(enginesDir, pins[entry.id]) : null;
      return { key: `engines.${key}`, setting: engines.settingOf(effective.config, key), id: entry.id, pinned: entry.version, status: engine ? 'ready' : entry.status,
        ...(entry.found ? { found: entry.found } : {}), ...(entry.reason ? { reason: entry.reason } : {}), installed: have ? have.dir : null, env: ENGINE_ENV[entry.id] ?? {} };
    });
    out({ repo, dataDir: plan.dir, engines: list, note: 'The engines are required and installed by brief2app at their pins into the data dir (engines install; onboarding, init-run --project, resume and impact analyze do it first). ready = the pinned version runs (the plugin copy first, then the repo node_modules/.bin, then PATH); off = turned off in the org config. The scripts stay the source of truth (docs/ORG-SETUP.md).' });
    return;
  }
  if (action !== 'report') throw new UsageError(usage);
  let file;
  let ledger = values.ledger ? path.resolve(root, values.ledger) : null;
  if (values.file) file = path.resolve(root, values.file);
  else if (values.project) file = path.join(pp.onboardingDir(root, pp.assertProjectName(values.project)), engines.REPORT_FILE);
  else if (positionals[0]) {
    const { dir } = runCtx(positionals[0]);
    file = artifactPath(dir, engines.REPORT_FILE);
    ledger ??= budget.ledgerPath(dir);
  } else throw new UsageError(usage);
  const report = readJsonIfExists(file);
  if (!report) throw new Error(`no engine report at ${file}: "onboard system-index" and "impact analyze" write it`);
  // Cost is joined again on every read: the agent that reads the merged output records its ledger entries later.
  engines.joinCost(report, engines.readLedger(ledger));
  writeJson(file, assertValid('engine-report.schema.json', report, engines.REPORT_FILE));
  out({ file, ...report });
};
