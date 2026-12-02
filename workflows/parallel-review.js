export const meta = {
  name: 'parallel-review',
  description: 'brief2app phase review: QA first (it may commit tests), then code, security and observability review of that revision in parallel',
  whenToUse: 'Called by /brief2app:build after integration. Args: {runDir, phase, base, branch}',
  phases: [{ title: 'QA', detail: 'tests, coverage, scans; commits added tests' }, { title: 'Review', detail: 'code, security and observability reviewers' }],
}

const { runDir, phase: ph, base, branch } = args || {}
if (!runDir || !ph || !branch) throw new Error('parallel-review needs args.runDir, args.phase, args.branch')
const RESULT = {
  type: 'object',
  required: ['status', 'outputs', 'summary'],
  properties: {
    status: { enum: ['done', 'blocked', 'failed'] },
    outputs: { type: 'array', items: { type: 'string' } },
    summary: { type: 'string' },
    questions: { type: 'array', items: { type: 'object' } },
  },
}
const ctx = `Run directory: ${runDir}\nPhase: ${ph}\nPhase branch: ${branch}\nBase: ${base || 'main'}\n` +
  `Plan: ${runDir}/artifacts/plan.json\nArchitecture: ${runDir}/artifacts/architecture.json\n` +
  `Requirements: ${runDir}/artifacts/requirements.json\nEffective config: ${runDir}/effective-config.json\n`

// QA runs first so the reviewers see its committed test edits (reviews then cover the final revision).
phase('QA')
const qa = await agent(`${ctx}Verify the phase. Commit any tests you add to ${branch}. Write ${runDir}/artifacts/phase-${ph}/qa-report.json.`, { agentType: 'brief2app:delivery:qa', label: 'qa', phase: 'QA', schema: RESULT })
phase('Review')
const [code, security, observability] = await parallel([
  () => agent(`${ctx}Review the diff. Write ${runDir}/artifacts/phase-${ph}/review-findings-code-reviewer.json.`, { agentType: 'brief2app:review:code-reviewer', label: 'code-review', phase: 'Review', schema: RESULT }),
  () => agent(`${ctx}Mode: phase review. Write ${runDir}/artifacts/phase-${ph}/review-findings-security-reviewer.json.`, { agentType: 'brief2app:review:security-reviewer', label: 'security-review', phase: 'Review', schema: RESULT }),
  () => agent(`${ctx}Mode: review. Observability spec: ${runDir}/artifacts/observability-spec.md. Write ${runDir}/artifacts/phase-${ph}/review-findings-observability.json.`, { agentType: 'brief2app:delivery:observability', label: 'observability-review', phase: 'Review', schema: RESULT }),
])
return { qa, code, security, observability }
