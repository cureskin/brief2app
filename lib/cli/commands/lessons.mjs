import { parseArgs } from 'node:util';
import * as st from '../../core/run/state.mjs';
import * as lessons from '../../core/delivery/lessons.mjs';
import { UsageError } from '../shared/errors.mjs';
import { out, projectRoot } from '../shared/io.mjs';

export const meta = {
  name: 'lessons',
  usage: [
    'lessons add <role> --lesson <rule> --evidence <url|finding:id|run:id> | lessons list [<role>] [--retired] | lessons show <role> | lessons remove <role> <id> | lessons ack <role>   (what developer agents learned from reviews, ADR-035; the only writer; ack is for a person who has read an edited file)',
  ],
};

export const run = async ([action, ...rest]) => {
  const usage = 'lessons add <role> --lesson "<one rule>" --evidence <PR thread URL | finding:<id> | run:<run-id>> [--evidence ...] | lessons list [<role>] [--retired] | lessons show <role> | lessons remove <role> <lessonId> [--reason <text>] | lessons ack <role>   (a person accepts a lessons file that was edited outside this command)';
  if (!['ack', 'add', 'list', 'show', 'remove'].includes(action)) throw new UsageError(usage);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    lesson: { type: 'string' }, evidence: { type: 'string', multiple: true }, reason: { type: 'string' }, retired: { type: 'boolean', default: false },
  } });
  const root = projectRoot();
  const [role, id] = positionals;
  if (action === 'list') {
    if (positionals.length > 1) throw new UsageError(usage);
    out({ lessons: lessons.list(root, role ?? null).map((d) => (values.retired ? d : { ...d, retired: d.retired.length })) });
    return;
  }
  if (!role) throw new UsageError(usage);
  if (action === 'show') {
    if (id) throw new UsageError(usage);
    process.stdout.write(lessons.render(root, role));
    return;
  }
  if (action === 'ack') {
    if (id) throw new UsageError(usage);
    out({ role, ...await lessons.acknowledge(root, role) });
    return;
  }
  if (action === 'remove') {
    if (!id || positionals.length > 2) throw new UsageError(usage);
    out(await lessons.remove(root, role, id, { reason: values.reason }));
    return;
  }
  if (positionals.length > 1 || !values.lesson) throw new UsageError(usage);
  try {
    const added = await lessons.add(root, role, { lesson: values.lesson, evidence: values.evidence ?? [] });
    st.ensureGitignore(root);
    out({ role, ...added });
  } catch (err) {
    if (!(err instanceof lessons.LessonRejected)) throw err;
    out({ role, action: 'rejected', errors: err.errors, next: 'reword the lesson as one concise rule of coding practice with evidence, or leave it out' });
    process.exitCode = 1;
  }
};
