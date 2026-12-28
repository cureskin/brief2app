// Neutral cost source (ADR-026): the ledger is the whole truth. Entries come from `brief2app budget record` (for
// example a headless launcher that reads the agent's own usage report), so there is nothing to collect and no env
// to tag. Every runtime has it; it is the fallback when another source is unsupported.
export const ID = 'ledger-only';

export const source = Object.freeze({
  id: ID,
  available: () => true,
  collect: () => [],
  tagEnv: () => ({}),
});
