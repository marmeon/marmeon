import type { SearchKey } from './driver.ts';

/** A key as it is compared and stored: `42` and `"42"` are two keys. */
export const keyId = (key: SearchKey): string => JSON.stringify(key);
