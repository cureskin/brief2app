/** Everything stops while the run is halted (.brief2app/STOP) or its marker or state cannot be trusted. */
export const runHalt = {
  id: 'run-halt',
  events: ['tool.before'],
  check(_event, facts) {
    const run = facts.run;
    if (!run) return null;
    if (facts.stopFile) return '.brief2app/STOP exists; the run is halted. Remove the file to continue.';
    if (run.corrupt) return `.brief2app/active-run contains an invalid run id "${run.runId}"`;
    if (!facts.state) return `run state for ${run.runId} is missing or unreadable`;
    return null;
  },
};
