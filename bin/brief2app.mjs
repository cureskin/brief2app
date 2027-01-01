#!/usr/bin/env node
// brief2app CLI. Deterministic operations used by the skills (and by humans in headless mode).
// Every command prints JSON to stdout on success and a readable error to stderr (exit 1) on failure.
import { main } from '../lib/cli/main.mjs';

await main(process.argv.slice(2));
