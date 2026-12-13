/** The request field that names the form a request was sent from: `<Form formName="newsletter">` of a write route renders it as a hidden field. */
export const FORM_NAME_FIELD = '_form';
/** The longest form name the framework keeps, in UTF-16 units. */
export const MAX_FORM_NAME_LENGTH = 128;

/** Whether the units of `value` survive a form encoding unchanged: no NUL, no CR or LF, every surrogate paired. A loop, not `isWellFormed`, which older browsers lack. */
function survivesEncoding(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);

    if (unit === 0 || unit === 10 || unit === 13) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);

      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }

  return true;
}

/**
 * The name of a form as the framework keeps it: a string of 1 to {@link MAX_FORM_NAME_LENGTH} UTF-16 units without NUL, CR, LF or an
 * unpaired surrogate — a form encoding or the HTML parser would change those, and the name sent back would no longer be the one
 * rendered. Anything else is none. It only tells a page which of its forms the errors were sent back to — it is no access check
 * and never an object key. See `docs/session.md#flash-data`.
 */
export function formNameOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_FORM_NAME_LENGTH && survivesEncoding(value)
    ? value
    : undefined;
}
