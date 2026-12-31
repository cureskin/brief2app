// Split and parse the YAML frontmatter of an agent profile (a Markdown file starting with a `---` block).
import { loadDep } from './deps.mjs';

/** `{ frontmatter, body, raw }`: the parsed block, the text after it and the block's own text (comments included). */
export function parseFrontmatter(text, label = 'profile') {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) throw new Error(`${label}: missing YAML frontmatter`);
  const YAML = loadDep('yaml');
  const doc = YAML.parseDocument(m[1], { schema: 'core', customTags: [] });
  if (doc.errors.length) throw new Error(`${label}: frontmatter YAML error: ${doc.errors[0].message}`);
  return { frontmatter: doc.toJS() || {}, body: m[2], raw: m[1] };
}
