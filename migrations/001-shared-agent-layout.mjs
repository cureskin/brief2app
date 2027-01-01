// Migration 001 (ADR-036): from one profile copy per runtime to the shared layout. Before it, a generated agent profile
// (`<repo>-developer`, `compliance-<domain>`) lived only in the folder of the runtime that generated it, and the opencode
// install copied Claude Code's project profiles into its own folder as install files. Now each generated profile is written
// in both CLIs' formats with the same provenance. This writes the missing copy of every generated profile and takes over
// the install's copy of one (a copy nobody edited; an edited one stays and the new version goes beside it as `.new`).
// Deterministic: the copies are rendered from the same sources `brief2app agents refresh` uses.
import { context, plannedSiblings } from '../lib/core/profiles/agent-sync.mjs';
import { hosts } from '../lib/runtime/index.mjs';

function steps({ root, env, config }) {
  const owned = new Map(hosts(env).flatMap((h) => [...h.managedFiles(root)]));
  const notes = [];
  const out = [];
  for (const s of plannedSiblings({ ctx: context({ root, env, config }), replace: (file) => owned.has(file) })) {
    let text;
    try { text = s.build(); } catch (err) { notes.push(`${s.role}: cannot be written for ${s.runtime}: ${err.message}`); continue; }
    out.push({ op: 'write', file: s.file, text, guard: s.replaces ? owned.get(s.file) : null, reason: `${s.role} is generated for the other CLI too (${s.runtime})` });
  }
  const taken = out.filter((x) => owned.has(x.file)).map((x) => x.file);
  const manifest = hosts(env).map((h) => h.dropFromInstall(root, taken)).filter(Boolean);
  return { steps: [...out, ...manifest], notes };
}

export default {
  id: 1,
  name: 'shared-agent-layout',
  description: 'write every generated agent profile in both CLIs\' folders, taking over the opencode install\'s copies of them',
  check: (ctx) => {
    const plan = steps(ctx);
    return { needed: plan.steps.length > 0, reasons: plan.steps.map((s) => s.reason) };
  },
  plan: (ctx) => steps(ctx),
  apply: (ctx, plan) => ctx.applySteps(plan.steps),
};
