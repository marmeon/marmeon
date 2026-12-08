import {
  FEATURES,
  MARMEON_FEATURES,
  type Comparison,
  type FeatureClaim,
  type FeatureKey,
  type FeatureStatus,
} from './comparisons.ts';

const built = { status: 'built-in', source: 'https://example.com/docs' } as const;
const all = {
  routing: built,
  pages: built,
  validation: built,
  authentication: built,
  authorization: built,
  database: built,
  queues: built,
  scheduling: built,
  mail: built,
  realtime: built,
  storage: built,
  testing: built,
} satisfies Comparison['features'];
const { mail: _mail, ...withoutMail } = all;
const { testing: _testing, ...withoutTesting } = MARMEON_FEATURES;
const BASE = {
  slug: 'x',
  name: 'X',
  kind: 'k',
  summary: 's',
  description: 'd',
  asOf: { month: 'December 2026', version: '1' },
} as const;

// One valid entry compiles.
export const valid: Comparison = { ...BASE, group: 'React frameworks', features: all };

// @ts-expect-error — a features record without `mail` is incomplete
export const missing: Comparison = { ...BASE, group: 'React frameworks', features: withoutMail };

// @ts-expect-error — `deployment` is no feature key
export const extra: Comparison = { ...BASE, group: 'React frameworks', features: { ...all, deployment: built } };

// @ts-expect-error — a partial claim needs a note
export const noNote: FeatureClaim = { status: 'partly', source: 'https://example.com/docs' };

// @ts-expect-error — 'missing' is no status
export const badStatus: FeatureClaim = { status: 'missing', source: 'https://example.com/docs', note: 'n' };

// @ts-expect-error — 'Other' is no group
export const badGroup: Comparison = { ...BASE, group: 'Other', features: all };

// @ts-expect-error — only bring-your-own may rest on the scope rule
export const scopeHosted: FeatureClaim = { status: 'hosted', scope: true, note: 'Not covered by the docs' };

// @ts-expect-error — a claim rests on a source or on the scope rule, not both
export const both: FeatureClaim = {
  status: 'bring-your-own',
  scope: true,
  source: 'https://example.com/docs',
  note: 'Not covered by the docs',
};

// Marmeon's own statuses name every key.
export const marmeonComplete: Record<FeatureKey, FeatureStatus> = MARMEON_FEATURES;

// @ts-expect-error — Marmeon's own statuses must name every key, `testing` included
export const marmeonMissing: Record<FeatureKey, FeatureStatus> = withoutTesting;

// @ts-expect-error — bring-your-own rests on a source or on the scope rule
export const neither: FeatureClaim = { status: 'bring-your-own', note: 'Bring your own' };

// @ts-expect-error — a scope claim needs its note
export const scopeNoNote: FeatureClaim = { status: 'bring-your-own', scope: true };

// @ts-expect-error — `plural` is `true` or absent
export const pluralFalse: Comparison = { ...BASE, group: 'React frameworks', features: all, plural: false };

// @ts-expect-error — a label is a string
export const badLabel: Comparison = { ...BASE, group: 'React frameworks', features: all, label: 3 };

const keys: readonly FeatureKey[] = FEATURES.map(({ key }) => key);
export { keys };
