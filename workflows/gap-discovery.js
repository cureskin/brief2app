export const meta = {
  name: 'gap-discovery',
  description: 'brief2app discovery: 3 client personas in parallel, then researcher, then skeptic; writes gap-report.json',
  whenToUse: 'Called by /brief2app:build during the Discovery stage. Args: {runDir, checklists: string[]}',
  phases: [
    { title: 'Personas', detail: 'SMB, mid-market and enterprise personas answer the questionnaire' },
    { title: 'Research', detail: 'competitor scan + NFR checklist sweep' },
    { title: 'Verify', detail: 'skeptic tries to refute every gap item' },
  ],
}

// Artifacts on disk are the only handoff. Agents receive paths, never contents.
const runDir = args && args.runDir
if (!runDir) throw new Error('gap-discovery needs args.runDir')
const checklists = (args.checklists || []).join(', ')
const brief = `${runDir}/artifacts/brief.json`
const effective = `${runDir}/effective-config.json`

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

phase('Personas')
const personas = await parallel(['smb', 'midmarket', 'enterprise'].map((p) => () =>
  agent(
    `Run directory: ${runDir}\nBrief: ${brief}\nWrite ${runDir}/artifacts/persona-feedback-${p}.json per your contract.`,
    { agentType: `brief2app:customers:client-${p}`, label: `persona:${p}`, phase: 'Personas', schema: RESULT },
  )))
const okPersonas = personas.filter((r) => r && r.status === 'done')
log(`${okPersonas.length}/3 personas answered`)

phase('Research')
const research = await agent(
  `Run directory: ${runDir}\nBrief: ${brief}\nEffective config: ${effective}\n` +
  `Persona feedback: ${okPersonas.flatMap((r) => r.outputs).join(', ') || 'none'}\n` +
  `Checklists to walk: ${checklists}\nWrite ${runDir}/artifacts/gap-report.json per your contract.`,
  { agentType: 'brief2app:research:researcher', label: 'researcher', phase: 'Research', schema: RESULT },
)
if (!research || research.status !== 'done') return { status: research ? research.status : 'failed', stage: 'research', research, personas }

phase('Verify')
const skeptic = await agent(
  `Run directory: ${runDir}\nBrief: ${brief}\nGap report to verify in place: ${runDir}/artifacts/gap-report.json`,
  { agentType: 'brief2app:research:skeptic', label: 'skeptic', phase: 'Verify', schema: RESULT },
)
return { status: skeptic ? skeptic.status : 'failed', personas, research, skeptic }
