import { withCode } from '@marmeon/core/internal';
import { parseRange } from './addresses.ts';
import { FetchSetupError } from './errors.ts';

/** The ranges `FETCH_ALLOWED_ADDRESSES` names; an entry that is not a range is a `FetchSetupError` (S9) that names its position, never its text. */
export function allowedRanges(entries: readonly string[]): readonly string[] {
  for (const [index, entry] of entries.entries()) {
    try {
      parseRange(entry);
    } catch {
      throw new FetchSetupError(
        withCode(
          'S9',
          `FETCH_ALLOWED_ADDRESSES: entry ${index + 1} is not an address range. Write an IP address, a slash and a prefix length, for example "10.0.0.0/8" or "2001:db8::/32".`,
        ),
      );
    }
  }

  return entries;
}
