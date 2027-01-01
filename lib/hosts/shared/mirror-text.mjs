// What the two directions of the runtime mirror (lib/hosts/claude-code/mirror.mjs, opencode-mirror.mjs) share: splitting a
// Markdown document with optional frontmatter, the body constructs a command cannot carry across, and writing one
// back. Every converter answers `{ text, dropped }` or `{ refuse }` (a reason): a file that cannot be converted
// without widening what it may do or changing what it means is not mirrored (ADR-036). Neutral: no runtime folders here.
import { loadDep } from '../../core/setup/deps.mjs';
import { parseFrontmatter } from '../../util/frontmatter.mjs';

export const refuse = (reason) => ({ refuse: reason });

/** `{ fm, body }` of a document; `fm` is `{}` without frontmatter. Throws a short message for invalid YAML. */
export function splitDoc(text) {
  if (!text.startsWith('---\n') && !text.startsWith('---\r\n')) return { fm: {}, body: text };
  const { frontmatter, body } = parseFrontmatter(text);
  return { fm: frontmatter, body };
}

/** The first line of a body as a description (what both CLIs show when a command has none), without Markdown heading marks. */
export const describe = (body) => (body.split(/\r?\n/).map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '').slice(0, 120);

/** Frontmatter and body back to text; `comments` are the leading YAML comment lines. */
export function docText(fm, body, comments = []) {
  const yaml = Object.keys(fm).length ? loadDep('yaml').stringify(fm, { lineWidth: 0 }) : '';
  return `---\n${comments.length ? `${comments.join('\n')}\n` : ''}${yaml}---\n${body}`;
}

/** Why a command body cannot be carried over, or null: a `!` shell block (run under a different permission model) or an `@file` reference (expanded by only one CLI). */
export function bodyProblem(body) {
  if (/!`[^`\n]+`/.test(body)) return 'it runs a shell block (!`...`), which the other CLI runs under a different permission model';
  if (/(^|\s)@[\w~.-]*[\w.-]\/?[\w./-]*\.[A-Za-z0-9]+\b/.test(body)) return 'it references a file with @path, which only one of the two CLIs expands';
  return null;
}

/**
 * A command converted between formats: `keep` is the frontmatter keys carried as they are, `drop` the keys that only
 * tune the host (listed in `dropped`), any other key is a reason to refuse.
 */
export function convertCommand(text, { keep = ['description'], drop = [] } = {}) {
  let doc;
  try { doc = splitDoc(text); } catch (err) { return refuse(err.message); }
  const unsupported = Object.keys(doc.fm).filter((k) => !keep.includes(k) && !drop.includes(k));
  if (unsupported.length) return refuse(`the frontmatter key "${unsupported[0]}" has no equivalent in the other CLI`);
  const problem = bodyProblem(doc.body);
  if (problem) return refuse(problem);
  const fm = { description: typeof doc.fm.description === 'string' && doc.fm.description ? doc.fm.description : describe(doc.body) };
  if (!fm.description) delete fm.description;
  return { text: docText(fm, doc.body), dropped: Object.keys(doc.fm).filter((k) => drop.includes(k)) };
}
