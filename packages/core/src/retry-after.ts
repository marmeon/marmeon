const MAX_RETRY_AFTER = 3600;
const HTTP_DATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * The seconds a `Retry-After` header asks for: delta seconds (decimals rounded up) or an HTTP date minus now, clamped to 1 to 3600;
 * `undefined` for a header that is absent or is neither. `now` is milliseconds since the epoch (`Clock.now()`).
 * @internal
 */
export function retryAfterSeconds(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const text = header.trim();
  let seconds: number;

  if (/^\d+(?:\.\d+)?$/.test(text)) seconds = Number(text);
  else if (HTTP_DATE.test(text)) seconds = (Date.parse(text) - now) / 1000;
  else return undefined;
  if (Number.isNaN(seconds)) return undefined;

  return Math.min(MAX_RETRY_AFTER, Math.max(1, Math.ceil(seconds)));
}
