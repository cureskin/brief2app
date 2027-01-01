import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertValid } from '../../util/validate.mjs';
import { resolveConfig, loadRefText } from '../../core/config/resolve.mjs';
import * as ap from '../../core/run/approvals.mjs';
import { readJson, writeJson, atomicWrite } from '../../util/fsutil.mjs';
import { precheck, findSecrets } from '../../core/improve/redact.mjs';
import { resolveTarget } from '../../core/improve/improve-target.mjs';
import { detectCredentials, preflight } from '../../core/delivery/gh-auth.mjs';
import * as improve from '../../core/improve/improve.mjs';
import { UsageError } from '../shared/errors.mjs';
import { artifactPath, effectiveOf, runCtx } from '../shared/run-context.mjs';
import { out, projectRoot } from '../shared/io.mjs';

/** scope:org proposal: update the local org config file, or prepare a PR to the github: org config repo. */
function prepareOrg(dir, retro, p, eff, root) {
  const t = improve.orgTarget(eff?.sources, root);
  if (t.kind === 'none') {
    improve.saveLocal(retro);
    return out({ savedLocally: true, reason: t.reason });
  }
  let record;
  if (t.kind === 'local') {
    const before = fs.readFileSync(t.path, 'utf8');
    const { next, diff } = improve.applyOrgPatch(before, p.patch);
    atomicWrite(artifactPath(dir, `improve-${p.slug}.org.yaml`), next);
    record = { slug: p.slug, kind: 'org-local', file: t.path, beforeSha256: improve.digest(before), title: p.title, diff };
  } else {
    const repo = `${t.owner}/${t.repo}`;
    const creds = detectCredentials();
    const pf = preflight(repo, { creds });
    if (!pf.ok) {
      improve.saveLocal(retro);
      return out({ savedLocally: true, error: pf.error, login: pf.loginHint });
    }
    const prep = improve.prepareOrgPr({ target: t, proposal: p, creds });
    record = { slug: p.slug, kind: 'org-pr', target: repo, fork: pf.push ? null : pf.fork, branch: prep.branch, base: prep.base, workdir: prep.dir, title: p.title, body: improve.prBody(p, prep.checks), checks: prep.checks, diff: prep.diff };
  }
  const pre = precheck({ diff: record.diff, prTitle: p.title, prBody: record.body || p.rationale, config: eff?.config });
  const { diff, ...rest } = { ...record, precheck: pre, diffSha256: improve.digest(record.diff) };
  writeJson(artifactPath(dir, `improve-${p.slug}.json`), rest);
  atomicWrite(artifactPath(dir, `improve-${p.slug}.diff`), diff);
  out({ ...rest, diffFile: artifactPath(dir, `improve-${p.slug}.diff`) });
}

export const meta = {
  name: 'improve',
  usage: [
    'improve target|precheck|save-local|prepare|open-pr',
  ],
};

export const run = async ([action, ...rest]) => {
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    'marketplace-source': { type: 'string' }, proposal: { type: 'string' }, diff: { type: 'string' }, title: { type: 'string' }, body: { type: 'string' },
  } });
  const root = projectRoot();
  if (action === 'target') {
    const eff = await resolveConfig({ projectRoot: root });
    out(resolveTarget({ orgTarget: eff?.config?.selfImprove?.target, marketplaceSource: values['marketplace-source'] }));
    return;
  }
  if (action === 'precheck') {
    const diff = fs.readFileSync(values.diff, 'utf8');
    const eff = positionals[0] ? effectiveOf(runCtx(positionals[0]).dir) : null;
    const r = precheck({ diff, prTitle: values.title || '', prBody: values.body ? fs.readFileSync(values.body, 'utf8') : '', config: eff?.config });
    out(r);
    if (r.block) process.exitCode = 1;
    return;
  }
  const { dir } = runCtx(positionals[0]);
  const retroFile = artifactPath(dir, 'retro.json');
  const retro = assertValid('retro.schema.json', readJson(retroFile), 'retro.json');
  const eff = effectiveOf(dir);
  const mode = eff?.config?.selfImprove?.mode ?? 'on';
  if (action === 'save-local') {
    out({ saved: improve.saveLocal(retro), proposals: retro.proposals.length });
  } else if (action === 'prepare') {
    if (mode !== 'on') throw new Error(`selfImprove.mode is ${mode}; PRs are disabled`);
    const p = retro.proposals.find((x) => x.slug === values.proposal);
    if (!p) throw new UsageError(`--proposal must be one of: ${retro.proposals.map((x) => x.slug).join(', ')}`);
    if (p.scope === 'org') return prepareOrg(dir, retro, p, eff, root);
    const target = resolveTarget({ orgTarget: eff?.config?.selfImprove?.target, marketplaceSource: values['marketplace-source'] });
    if (!target.repo) throw new Error(target.warnings.join(' '));
    const creds = detectCredentials();
    const pf = preflight(target.repo, { creds });
    if (!pf.ok) {
      improve.saveLocal(retro);
      out({ savedLocally: true, error: pf.error, login: pf.loginHint });
      return;
    }
    writeJson(path.join(dir, 'improve.json'), { target: target.repo, fork: pf.push ? null : pf.fork });
    const prep = improve.prepare({ target: target.repo, proposal: p, creds });
    const changed = (prep.diff.match(/^[+-](?![+-])/gm) || []).length;
    if (changed > 300) throw new Error(`proposal ${p.slug} changes ${changed} lines; the limit is 300 per PR`);
    const body = improve.prBody(p, prep.checks);
    const pre = precheck({ diff: prep.diff, prTitle: p.title, prBody: body, config: eff?.config });
    const record = { slug: p.slug, target: target.repo, fork: pf.push ? null : pf.fork, branch: prep.branch, base: prep.base, workdir: prep.dir, title: p.title, body, checks: prep.checks, precheck: pre, changedLines: changed, diffSha256: improve.digest(prep.diff) };
    writeJson(artifactPath(dir, `improve-${p.slug}.json`), record);
    atomicWrite(artifactPath(dir, `improve-${p.slug}.diff`), prep.diff);
    out({ ...record, diffFile: artifactPath(dir, `improve-${p.slug}.diff`), warnings: target.warnings });
  } else if (action === 'open-pr') {
    if (mode !== 'on') throw new Error(`selfImprove.mode is ${mode}; PRs are disabled`);
    const recFile = artifactPath(dir, `improve-${values.proposal}.json`);
    const rec = readJson(recFile);
    const g5 = ap.explain(dir, 'G5');
    if (!g5.approved) throw new Error(`G5 developer review is not approved: ${g5.reason}`);
    const dropped = g5.record.data?.dropped || [];
    if (dropped.includes(rec.slug)) throw new Error(`proposal ${rec.slug} was dropped at G5`);
    if (rec.precheck.block) throw new Error('secrets detected in the proposed change; PR creation is blocked');
    // G5 binds to the exact prepared diff: its sha256 is recorded in the G5 decision data.
    const approvedSha = g5.record.data?.diffs?.[rec.slug];
    if (!approvedSha) throw new Error(`G5 approval does not name the reviewed diff of ${rec.slug}; record G5 with --data '{"diffs":{"${rec.slug}":"<diffSha256 from improve prepare>"}}'`);
    if (rec.kind === 'org-local') {
      // Local org config: written in place, only if it is still the file that was reviewed.
      const diff = fs.readFileSync(artifactPath(dir, `improve-${rec.slug}.diff`), 'utf8');
      if (improve.digest(diff) !== approvedSha) throw new Error('the change differs from what was approved at G5; re-run improve prepare and review again');
      if (improve.digest(fs.readFileSync(rec.file, 'utf8')) !== rec.beforeSha256) throw new Error(`${rec.file} changed since improve prepare; re-run prepare and review again`);
      const next = fs.readFileSync(artifactPath(dir, `improve-${rec.slug}.org.yaml`), 'utf8');
      if (findSecrets(next).length) throw new Error('secrets detected in the proposed org config; update is blocked');
      atomicWrite(rec.file, next);
      out({ updated: rec.file });
      return;
    }
    const current = improve.currentDiff(rec.workdir, rec.base, rec.commit);
    if (findSecrets(current).length) throw new Error('secrets detected in the working copy; PR creation is blocked');
    if (improve.digest(current) !== approvedSha) throw new Error('the change differs from what was approved at G5; re-run improve prepare and review again');
    const labels = rec.kind === 'org-pr' ? ['self-improvement', 'scope:org'] : undefined;
    const url = improve.openPr({ dir: rec.workdir, branch: rec.branch, target: rec.target, fork: rec.fork, title: rec.title, body: rec.body, creds: detectCredentials(), state: rec, save: (s) => writeJson(recFile, s), labels });
    out({ url, ...(rec.droppedLabels?.length ? { droppedLabels: rec.droppedLabels, warning: `the ${rec.droppedLabels.join(', ')} label(s) could not be applied; the brief2app label is on the PR` } : {}) });
  } else if (action === 'org-source') {
    // The top-level org config text, for the retro agent to write scope:org patches against.
    const t = improve.orgTarget(eff?.sources, root);
    if (t.kind === 'none') return out({ kind: 'none', reason: t.reason });
    const { text } = await loadRefText(t, { creds: detectCredentials() });
    const file = artifactPath(dir, 'org-config.current.yaml');
    atomicWrite(file, text);
    out({ kind: t.kind, ref: t.kind === 'local' ? t.path : t.raw, file });
  } else throw new UsageError('improve target|precheck|save-local|org-source|prepare|open-pr');
};
