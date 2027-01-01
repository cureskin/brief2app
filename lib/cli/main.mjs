import { ConfigError } from '../core/config/resolve.mjs';
import { commands } from './registry.mjs';
import { UsageError } from './shared/errors.mjs';

async function dispatch(args) {
  const [cmd = 'help', ...argv] = args;
  const fn = commands[cmd];
  if (!fn) throw new UsageError(`unknown command "${cmd}". Run: node bin/brief2app.mjs help`);
  await fn(argv);
}

export function main(args) {
  return dispatch(args).catch((err) => {
    const prefix = err instanceof UsageError ? 'usage: ' : err instanceof ConfigError ? 'config error: ' : 'error: ';
    process.stderr.write(`${prefix}${err.message}\n`);
    if (process.env.B2A_DEBUG) process.stderr.write(`${err.stack}\n`);
    process.exitCode = err instanceof UsageError ? 64 : 1;
  });
}
