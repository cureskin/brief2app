// Model routing by role (ADR-026): neutral tiers in each profile's `x-brief2app.modelTier`, mapped to a model by the
// org's `agents.tiers`. The runtime adapter's modelFor() calls resolveModel(); the Claude adapter accepts only model
// names Claude Code knows, so a tier map written for another runtime falls through to the profile's `model`.

/** Tiers a profile can name, with what each is for. */
export const MODEL_TIERS = Object.freeze(['planning', 'build', 'review', 'status']);

/** Built-in tier map, the same as `agents.tiers` in defaults/org-config.default.yaml (a test keeps them equal). */
export const DEFAULT_TIERS = Object.freeze({ planning: 'opus', build: 'sonnet', review: 'opus', status: 'haiku' });

export const FALLBACK_MODEL = 'sonnet';

/**
 * Model of a role and where it came from: `agents.models[role]`, then `agents.tiers[modelTier]` (over the built-in
 * map), then the profile's frontmatter `model`, then sonnet. `accept(model)` filters candidates (a runtime may only
 * accept its own model names). `defaults` is the host's own built-in tier map (`host.defaultTiers()`). Returns `{ role, modelTier, model, source }`, source one of
 * `agents.models`, `agents.tiers`, `profile`, `fallback`.
 */
export function resolveModel(role, { profiles = {}, models = {}, tiers = {}, defaults = DEFAULT_TIERS, accept = () => true } = {}) {
  const profile = profiles[role];
  const modelTier = profile?.x?.modelTier ?? profile?.frontmatter?.['x-brief2app']?.modelTier ?? null;
  const tierMap = { ...defaults, ...tiers };
  const candidates = [
    ['agents.models', models[role]],
    ['agents.tiers', modelTier ? tierMap[modelTier] : undefined],
    ['profile', profile?.frontmatter?.model],
  ];
  for (const [source, model] of candidates) {
    if (typeof model === 'string' && model && accept(model)) return { role, modelTier, model, source };
  }
  return { role, modelTier, model: FALLBACK_MODEL, source: 'fallback' };
}

/** One resolved row per role in the profile catalog and in `agents.models`, sorted by role. */
export function modelTable({ profiles = {}, models = {}, tiers = {}, modelFor }) {
  const roles = [...new Set([...Object.keys(profiles), ...Object.keys(models)])].sort();
  return roles.map((role) => modelFor(role, { profiles, models, tiers, detail: true }));
}
