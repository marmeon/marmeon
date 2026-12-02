import { COMPARE_URL } from './links.ts';

/** A tool the website compares Marmeon with: the data behind `content/compare/<slug>.md`. Client-safe: no server imports. */
export interface Comparison {
  /** URL segment and file name: `/compare/<slug>`, `content/compare/<slug>.md`. Lower-case words with dashes. */
  readonly slug: string;
  /** The other tool's name as its makers write it, used in the title `Marmeon vs <name>`. */
  readonly name: string;
  /** What kind of tool it is, one short phrase for the overview: 'React framework', 'Backend as a service'. */
  readonly kind: string;
  /** One sentence for the overview card. */
  readonly summary: string;
  /** The meta description, 50 to 160 characters. */
  readonly description: string;
  /** When the facts about the other tool were checked, and against which version: `{ month: 'December 2026', version: 'Example 1.0' }`. */
  readonly asOf: { readonly month: string; readonly version: string };
}

/** The comparisons in the order the overview lists them. */
export const COMPARISONS: readonly Comparison[] = [
  {
    slug: 'supabase',
    name: 'Supabase',
    kind: 'Backend as a service',
    summary: 'A hosted Postgres with sign-in, files and an API, next to a backend you write in TypeScript.',
    description:
      'Marmeon and Supabase compared: a backend you write and run in TypeScript, or a hosted Postgres with auth, storage and an API. When each fits.',
    asOf: { month: 'December 2026', version: 'the hosted platform and Supabase CLI 3.5' },
  },
  {
    slug: 'nextjs',
    name: 'Next.js',
    kind: 'React framework',
    summary: "A React framework for rendering and routing, next to a framework that also brings the server's pieces.",
    description: 'Marmeon and Next.js compared: routing, rendering, data, sign-in and deployment, and when Next.js is the better choice for your app.',
    asOf: { month: 'December 2026', version: 'Next.js 16.4.6' },
  },
];

export const comparisonPath = (slug: string) => `${COMPARE_URL}/${slug}`;
