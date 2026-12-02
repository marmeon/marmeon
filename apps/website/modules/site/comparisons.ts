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
export const COMPARISONS: readonly Comparison[] = [];

export const comparisonPath = (slug: string) => `${COMPARE_URL}/${slug}`;
