export const meta = {
  name: 'parallel-review',
  description: 'brief2app phase review: QA first (it may commit tests), then code, security, observability and (for UI changes) UX review of that revision in parallel',
  whenToUse: 'Called by /brief2app:build after integration. Args: {runDir, phase, base, branch, changedFiles?, stage?: qa|review}',
  phases: [{ title: 'QA', detail: 'tests, coverage, scans; commits added tests' }, { title: 'Review', detail: 'code, security, observability and UX reviewers' }],
}

const { runDir, phase: ph, base, branch, changedFiles, stage } = args || {}
if (!runDir || !ph || !branch) throw new Error('parallel-review needs args.runDir, args.phase, args.branch')
if (stage !== undefined && stage !== 'qa' && stage !== 'review') throw new Error('parallel-review args.stage is qa or review')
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
// Screens, components, styles, routes and templates (same pattern as lib/ui-files.mjs). Without a file list the
// reviewer checks the diff itself. A skipped round still has an empty findings file: `review-scope` writes it.
const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|ejs|hbs|handlebars|mustache|njk|nunjucks|pug|jade|liquid|twig|erb|haml|slim|jinja2?|j2|cshtml|razor)$|(^|\/)(ui|components|pages|views|screens|layouts|partials|templates|routes|prototype)\//i
const uiChanged = !Array.isArray(changedFiles) || changedFiles.some((f) => UI_FILE.test(f))
const ctx = `Run directory: ${runDir}\nPhase: ${ph}\nPhase branch: ${branch}\nBase: ${base || 'main'}\n` +
  `Plan: ${runDir}/artifacts/plan.json\nArchitecture: ${runDir}/artifacts/architecture.json\n` +
  `Requirements: ${runDir}/artifacts/requirements.json\nEffective config: ${runDir}/effective-config.json\n`

// QA runs first so the reviewers see its committed test edits (reviews then cover the final revision).
// stage 'qa' stops after QA and stage 'review' starts at the reviewers, so the caller can run `review-scope`
// between them and pass changedFiles that include QA's commits.
let qa = null
if (stage !== 'review') {
  phase('QA')
  qa = await agent(`${ctx}Verify the phase. Commit any tests you add to ${branch}. Write ${runDir}/artifacts/phase-${ph}/qa-report.json.`, { agentType: 'brief2app:delivery:qa', label: 'qa', phase: 'QA', schema: RESULT })
  if (stage === 'qa') return { qa }
}
phase('Review')
const [code, security, observability, ux] = await parallel([
  () => agent(`${ctx}Review the diff. Write ${runDir}/artifacts/phase-${ph}/review-findings-code-reviewer.json.`, { agentType: 'brief2app:review:code-reviewer', label: 'code-review', phase: 'Review', schema: RESULT }),
  () => agent(`${ctx}Mode: phase review. Write ${runDir}/artifacts/phase-${ph}/review-findings-security-reviewer.json.`, { agentType: 'brief2app:review:security-reviewer', label: 'security-review', phase: 'Review', schema: RESULT }),
  () => agent(`${ctx}Mode: review. Observability spec: ${runDir}/artifacts/observability-spec.md. Write ${runDir}/artifacts/phase-${ph}/review-findings-observability.json.`, { agentType: 'brief2app:delivery:observability', label: 'observability-review', phase: 'Review', schema: RESULT }),
  ...(uiChanged ? [() => agent(`${ctx}Mode: phase review. UX spec: ${runDir}/artifacts/ux-spec.md. Write ${runDir}/artifacts/phase-${ph}/review-findings-ux-reviewer.json.`, { agentType: 'brief2app:review:ux-reviewer', label: 'ux-review', phase: 'Review', schema: RESULT })] : []),
])
return { qa, code, security, observability, ux: ux || { status: 'skipped', outputs: [], summary: 'no UI files changed' } }
