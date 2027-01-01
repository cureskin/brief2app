// Path patterns of project profiles and impact reports: a glob (*, **, ?) or a plain path that also covers
// everything under it when it names a folder.

const cache = new Map();

/** RegExp for a glob: `**` crosses folders, `*` and `?` stay inside one segment. */
export function globToRegExp(glob) {
  if (cache.has(glob)) return cache.get(glob);
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const out = new RegExp(`^${re}$`);
  cache.set(glob, out);
  return out;
}

const clean = (p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');

/** True when `file` matches `pattern`: a glob, or a plain path equal to the file or a folder above it. */
export function matchPath(pattern, file) {
  const p = clean(pattern);
  const f = clean(file);
  if (p === '' || p === '.' || p === '**') return true;
  if (/[*?]/.test(p)) return globToRegExp(p).test(f);
  return f === p || f.startsWith(`${p}/`);
}

/** Specificity of a pattern: the length of its part before the first wildcard (longer wins). */
export function specificity(pattern) {
  const p = clean(pattern);
  const i = p.search(/[*?]/);
  return i === -1 ? p.length + 1 : i;
}

/** The literal folder part of a pattern before its first wildcard ('' for `**`). */
export function staticPrefix(pattern) {
  const p = clean(pattern);
  const i = p.search(/[*?]/);
  return i === -1 ? p : p.slice(0, i).replace(/\/?[^/]*$/, '');
}

const under = (x, y) => y === '' || x === y || x.startsWith(`${y}/`);

/**
 * True when two paths or patterns can name a common file: either matches the other, or one pattern's literal
 * folder lies within the other's (src/** and src/lib/*.ts overlap; src/a and src/b do not).
 */
export function pathsOverlap(a, b) {
  if (matchPath(a, b) || matchPath(b, a)) return true;
  const wa = /[*?]/.test(a);
  const wb = /[*?]/.test(b);
  if (!wa && !wb) return false;
  const pa = staticPrefix(a);
  const pb = staticPrefix(b);
  return (wa && under(clean(b), pa)) || (wb && under(clean(a), pb)) || (wa && wb && (under(pa, pb) || under(pb, pa)));
}
