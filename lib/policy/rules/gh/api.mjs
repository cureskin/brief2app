/** gh's repo placeholders, filled from the current directory's repo in a `gh api` endpoint and in -F values. */
export const GH_PLACEHOLDER = /\{(owner|repo|branch)\}/;

/** A `gh api` field or input flag in any form (-f k=v, -fk=v, -if k=v, --field=k=v, --input f): gh then sends a POST. */
export const GH_API_FIELD = /^(--field|--raw-field|--input)(=|$)|^-[a-zA-Z]*[fF]/;

/** Explicit HTTP method of a `gh api` call in any form (-X POST, -XPOST, -iXPOST, --method POST, --method=POST), uppercase, else undefined. */
export function ghApiMethod(seg) {
  const args = seg.slice(seg.indexOf('api') + 1);
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--method') return String(args[i + 1] ?? '').toUpperCase();
    if (a.startsWith('--method=')) return a.slice('--method='.length).toUpperCase();
    const m = /^-[a-zA-Z]*X(.*)$/.exec(a);
    if (m) return String(m[1] ? m[1].replace(/^=/, '') : args[i + 1] ?? '').toUpperCase();
  }
  return undefined;
}

/** True when a `gh api` call writes: a method other than GET, or any field/input flag. */
export const ghApiWrites = (seg) => (ghApiMethod(seg) ?? 'GET') !== 'GET' || seg.slice(seg.indexOf('api') + 1).some((a) => GH_API_FIELD.test(a));
