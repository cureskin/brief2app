import { artifactContract } from './rules/artifact-contract.mjs';
import { budgetSpawn } from './rules/budget-spawn.mjs';
import { budgetStop } from './rules/budget-stop.mjs';
import { editTargetsRule } from './rules/edit-targets.mjs';
import { foreground } from './rules/foreground.mjs';
import { gitCommand } from './rules/git/command.mjs';
import { lessonsBash } from './rules/lessons.mjs';
import { packages } from './rules/packages.mjs';
import { approvalsAppendOnly, preG2Shell } from './rules/pre-g2-writes.mjs';
import { runHalt } from './rules/run-halt.mjs';

/**
 * The rule sets, one per guard. A host runs each set on its events, in this order, and the first guard that denies
 * wins; the guard name is what the run's hooks.jsonl records. `failClosed` is the host's choice on a crash: a crash
 * in a guard that can deny blocks the call, a crash in the budget check only warns.
 */
export const GUARDS = Object.freeze({
  'policy-guard': { failClosed: true, rules: Object.freeze([runHalt, budgetSpawn, editTargetsRule, foreground, lessonsBash, packages, approvalsAppendOnly, preG2Shell]) },
  'git-guard': { failClosed: true, rules: Object.freeze([gitCommand]) },
  'artifact-check': { failClosed: true, rules: Object.freeze([artifactContract]) },
  'budget-check': { failClosed: false, rules: Object.freeze([budgetStop]) },
});
