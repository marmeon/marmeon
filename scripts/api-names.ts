/**
 * The exceptions to "one exported name, one declaration" that `pnpm api:check` enforces (`scripts/api.ts`; the rule:
 * CONTRIBUTING.md, "The API snapshot").
 */

/**
 * Names that two entry points export as different declarations on purpose, because both are a view of the same value. Each entry
 * says why; nothing else belongs here.
 */
export const SAME_VALUE: Readonly<Record<string, string>> = {
  RevalidateOnBack: 'the typed form of the same option in react',
  Translator: 'the same token; i18n extends the contract of core',
};

/** Two entry points of one package that offer the same names on purpose: each entry's own version of one thing. */
export interface ParallelEntries {
  readonly package: string;
  /** The two subpaths of its `exports`. */
  readonly entries: readonly [string, string];
  /** The names both export, each with its reason. */
  readonly names: Readonly<Record<string, string>>;
}

/**
 * The only names that may stand for two declarations of different values. A name is let through when it has exactly two declarations, one
 * exported by the first entry alone and one by the second alone; nothing else belongs here.
 */
export const PARALLEL_ENTRIES: readonly ParallelEntries[] = [
  {
    package: '@marmeon/database',
    entries: ['.', './query'],
    names: {
      Database: 'the default connection, each with the query builder of its entry point',
      Repository: 'the base of a repository, each with the query builder of its entry point',
      SelectQuery: 'a query that reads, each of the query builder of its entry point',
      cursorPaginate: 'a page by cursor, each for a query of its entry point',
      paginate: 'a page by number, each for a query of its entry point',
    },
  },
];
