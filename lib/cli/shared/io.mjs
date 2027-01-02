import { runtime } from '../../hosts/index.mjs';

export const out = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`);

// The runtime adapter reads B2A_PROJECT_DIR first (set by the run's R/bin/b2a wrapper), so the CLI finds the run from any working directory.
export const projectRoot = () => runtime().projectRoot();

/** Session that identifies the caller, or undefined when it did not say (then ownership is not checked). */
export const callerSession = (explicit) => runtime().sessionId(explicit);
