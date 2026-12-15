/**
 * The framework's own entry points, for its packages' tests: not API, can change in any release.
 * @internal
 */
export { StoreCache } from './cache.ts';
export { holdLock, type LockLease } from './lease.ts';
export { CACHE_MIGRATION } from './commands/make-cache-table.ts';
export { MemoryStore } from './stores/memory.ts';
export { limitsOf } from './rate-limiter.ts';
export { throttleFor } from './rate-limiter.ts';
