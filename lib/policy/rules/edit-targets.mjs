import path from 'node:path';
import { isInside } from '../../util/fsutil.mjs';
import { findSecrets } from '../../core/improve/redact.mjs';
import { editReason } from './lessons.mjs';
import { EDIT_TOOLS, editContent, editTargets, isSecretPath } from './secrets.mjs';

/**
 * File edits (Edit, Write, MultiEdit, NotebookEdit): lessons and agent profiles, then per target a secret file, the
 * append-only approvals log and, outside .brief2app/, the G2 gate; last, secrets in the written content. The checks
 * run target by target, so the first target that fails decides (a single rule keeps that order).
 */
export const editTargetsRule = {
  id: 'edit-targets',
  events: ['tool.before'],
  check(event, facts) {
    if (!facts.run?.dir || !EDIT_TOOLS.has(event.tool)) return null;
    const ti = event.toolInput || {};
    const cwd = path.resolve(event.cwd || event.projectRoot);
    const b2aDir = path.join(event.projectRoot, '.brief2app');
    const lessons = editReason(editTargets(ti), { root: event.projectRoot, cwd, agentType: event.agentType, env: facts.env });
    if (lessons) return { ruleId: 'lessons.edit', reason: lessons };
    for (const t of editTargets(ti)) {
      const abs = path.resolve(cwd, t);
      if (isSecretPath(abs)) return { ruleId: 'secrets.path', reason: `writing ${t} is blocked: it matches a secret file pattern. Use the secret manager.` };
      if (abs === path.join(facts.run.dir, 'approvals.jsonl') || path.basename(abs) === 'approvals.jsonl') return { ruleId: 'approvals-append-only', reason: 'approvals.jsonl is append-only; record decisions with the brief2app CLI' };
      if (isInside(b2aDir, abs)) continue;
      if (!facts.g2Approved) return { ruleId: 'pre-g2-writes.edit', reason: `editing ${t} outside .brief2app/ before the full plan is approved at G2 (no code before G2)` };
    }
    const secrets = findSecrets(editContent(ti));
    if (secrets.length) return { ruleId: 'secrets.content', reason: `content contains what looks like a secret (${secrets[0].id}); never write secrets to files` };
    return null;
  },
};
