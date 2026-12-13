/** The request field that names the form a request was sent from: `<Form formName="newsletter">` of a write route renders it as a hidden field. */
export const FORM_NAME_FIELD = '_form';
/** The longest form name the framework keeps, in UTF-16 units. */
export const MAX_FORM_NAME_LENGTH = 128;

/**
 * The name of a form as the framework keeps it: a string of 1 to {@link MAX_FORM_NAME_LENGTH} UTF-16 units, anything else is none.
 * It only tells a page which of its forms the errors were sent back to — it is no access check and never an object key.
 * See `docs/session.md#flash-data`.
 */
export function formNameOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length >= 1 && value.length <= MAX_FORM_NAME_LENGTH ? value : undefined;
}
