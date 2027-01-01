#!/usr/bin/env node
import { runClaudeHook } from '../../lib/hosts/claude-code/hook-shim.mjs';

await runClaudeHook('artifact-check');
