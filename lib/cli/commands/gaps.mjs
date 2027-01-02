import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertValid } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import { normalize, applyDecisions } from '../../core/plan/gaps.mjs';
import { readJson, readJsonIfExists, writeJson, sha256File } from '../../util/fsutil.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out } from '../shared/io.mjs';

export const meta = {
  name: 'gaps',
  usage: [
    'gaps normalize|list <runId>',
    'gaps apply <runId> --accept GAP-001,.. --reject GAP-002,..',
  ],
};

export const run = async ([action, runId, ...rest]) => {
  const { dir } = runCtx(runId);
  const file = artifactPath(dir, 'gap-report.json');
  const report = assertValid('gap-report.schema.json', readJson(file), 'gap-report.json');
  if (action === 'normalize') {
    const max = effectiveOf(dir)?.config?.discovery?.maxItems ?? Infinity;
    const { dropped, ...norm } = normalize(report, { maxItems: max });
    writeJson(file, assertValid('gap-report.schema.json', norm));
    st.recordArtifact(dir, 'gap-report', 'artifacts/gap-report.json', { dependsOn: ['brief'] });
    out({ items: norm.items.length, dropped, unverified: norm.items.filter((i) => i.verification !== 'verified').length });
  } else if (action === 'apply') {
    const { values } = parseArgs({ args: rest, options: { accept: { type: 'string', default: '' }, reject: { type: 'string', default: '' } } });
    const split = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
    const reqFile = artifactPath(dir, 'requirements.json');
    const r = applyDecisions(report, readJson(reqFile), { accepted: split(values.accept), rejected: split(values.reject) });
    writeJson(file, assertValid('gap-report.schema.json', r.report));
    writeJson(reqFile, assertValid('requirements.schema.json', r.requirements));
    st.recordArtifact(dir, 'gap-report', 'artifacts/gap-report.json', { dependsOn: ['brief'] });
    st.recordArtifact(dir, 'requirements', 'artifacts/requirements.json', { dependsOn: ['gap-report'] });
    // The human's own G1 scope decisions edit requirements.json; keep the presented G1 digest in step.
    const pendingFile = path.join(dir, 'pending-gate.json');
    const pending = readJsonIfExists(pendingFile);
    if (pending?.gate === 'G1') writeJson(pendingFile, { ...pending, sha256: sha256File(reqFile) });
    out({ accepted: split(values.accept), rejected: split(values.reject), requirements: r.requirements.requirements.length });
  } else if (action === 'list') {
    out(report.items.map(({ id, title, source, confidence, skepticVerdict, verification, recommendedPriority, humanDecision }) => ({ id, title, source, confidence, skepticVerdict, verification, recommendedPriority, humanDecision })));
  } else throw new UsageError('gaps normalize|apply|list <runId>');
};
