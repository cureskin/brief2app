import path from 'node:path';
import { parseArgs } from 'node:util';
import { assertValid } from '../../util/validate.mjs';
import * as st from '../../core/run/state.mjs';
import { readJson } from '../../util/fsutil.mjs';
import { out } from '../shared/io.mjs';
import { runCtx } from '../shared/run-context.mjs';

export const meta = {
  name: 'record-artifact',
  usage: [
    'record-artifact <runId> <name> <relPath> [--depends-on a,b] [--schema x.schema.json]',
  ],
};

export const run = async ([runId, name, rel, ...rest]) => {
  const { dir } = runCtx(runId);
  const { values } = parseArgs({ args: rest, options: { 'depends-on': { type: 'string' }, schema: { type: 'string' } } });
  if (values.schema) assertValid(values.schema, readJson(path.join(dir, rel)), rel);
  const s = st.recordArtifact(dir, name, rel, { dependsOn: values['depends-on'] ? values['depends-on'].split(',') : [] });
  out({ runId, artifact: name, ...s.artifacts[name] });
};
