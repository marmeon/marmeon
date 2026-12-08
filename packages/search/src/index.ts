export { defineSearch, SearchConfig } from './config.ts';
export type { SearchDefinition, SearchOptions } from './config.ts';
export { SearchDriver } from './driver.ts';
export type {
  DriverHit,
  DriverPage,
  DriverQuery,
  SearchDriverContext,
  SearchDriverFactory,
  SearchFailure,
  SearchInspectContext,
  SearchKey,
  SearchProblem,
  StoredDocument,
} from './driver.ts';
export { SearchSetupError } from './errors.ts';
export { SearchServiceProvider } from './provider.ts';
export { SearchIndexes } from './registry.ts';
export type { IndexInfo } from './registry.ts';
export { Search } from './search.ts';
export type { IndexInput, SearchHit, SearchRequest } from './search.ts';
export { SearchIndex } from './search-index.ts';
export type {
  FilterNamesOf,
  FiltersOf,
  FilterValue,
  IndexRowOf,
  KeyOf,
  SearchDocument,
  SearchIndexClass,
  SearchIndexStatics,
  SearchWeight,
} from './search-index.ts';
export type { ExcerptSegment } from './terms.ts';
