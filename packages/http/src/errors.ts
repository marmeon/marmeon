import { token, type Translator } from '@marmeon/core';
import { addVary, expectsJson, EXPECTS_JSON_VARY, HttpError, ownResponse, statusText, ValidationError } from '@marmeon/router';
import { ERROR_PAGE, type ErrorPageProps } from './page-support.ts';
import { PAGE_HEADER } from './protocol.ts';
import { isVisit } from './protocol-request.ts';
import { RedirectResult } from './redirect.ts';
import { isResponseStatus, view } from './view.ts';

// HttpError and abort() live in the router (the request parser throws them too); re-exported for apps.
export { abort, HttpError } from '@marmeon/router';

/**
 * Decides how an error looks to the client. Bound as a token, so apps replace it by binding their own class. Reporting an
 * error is not its business: reporters come with providers (`static errorReporters`, docs/errors.md#reporting).
 */
export interface ExceptionHandler {
  /**
   * Turns the error into a result: a view for pages and navigations, JSON for APIs — in the request's language when
   * a `translator` is given (the kernel passes the request's, when @marmeon/i18n binds one).
   */
  render(error: unknown, request: Request, options: ExceptionRenderOptions): unknown;
}

/**
 * What the kernel hands an {@link ExceptionHandler} besides the error: `debug` (show details) and the request's
 * `translator`.
 */
export interface ExceptionRenderOptions {
  debug: boolean;
  /** The request's translator (`Translator` of @marmeon/core); without one, texts stay in English. */
  translator?: Translator;
}
export const ExceptionHandler = token<ExceptionHandler>('ExceptionHandler');

/**
 * Renders pages and JSON for errors; extend it and call `super.render()` to change what it shows. For 204, 205 and 304
 * (`abort(304)`) `super.render()` returns a `Response` without a body.
 */
export class DefaultExceptionHandler implements ExceptionHandler {
  render(error: unknown, request: Request, { debug, translator }: ExceptionRenderOptions): unknown {
    if (error instanceof ValidationError) return renderInvalid(translator ? error.translate(translator) : error, request);
    // An abort() with a status no response can carry (0, 404.5, 600) is a server error: answered and reported as a 500.
    const http = error instanceof HttpError && isResponseStatus(error.status);
    const status = http ? error.status : 500;
    // Framework texts by key (`marmeon.status.404`), English without a translator.
    const title = translator ? translator.text(`marmeon.status.${status}`, {}, statusText(status)) : statusText(status);
    const exposed = http || debug;
    const translation = http ? error.translation : undefined;
    // An error's own message may be a key too: `abort(403, 'auth.verify.wrong_account')`, `deny('…')` of a policy.
    const raw = asError(error).message;
    const message = !exposed
      ? title
      : translator && translation
        ? translator.text(translation.key, translation.params, raw)
        : translator?.has(raw)
          ? translator.text(raw)
          : raw;
    // A deliberate abort(4xx) is not a bug: no stack trace, not even in debug mode.
    const exception = debug && status >= 500 ? asError(error) : null;
    // Page or JSON depends on the request's headers: a shared cache must not hand one variant to a client wanting the other.
    const headers = addVary(http ? error.headers : {}, ['Accept', PAGE_HEADER]);

    // These statuses carry no body: a page or JSON answer would be refused (view()) or malformed, so the status goes out alone.
    if (status === 204 || status === 205 || status === 304) return ownResponse(new Response(null, { status, headers }));
    if (wantsPage(request)) {
      const props: ErrorPageProps = { status, title, message, exception };

      return view(ERROR_PAGE, { ...props }, { status, headers });
    }

    return Response.json(exception ? { message, exception } : { message }, { status, headers });
  }
}

/**
 * Invalid input: clients that expect JSON get 422 with the field errors; everyone
 * else goes back to the form's page — its `_back` field, else the `Referer`, else `/` —
 * with the errors and the old input in the session; the form shows them next to the fields.
 */
function renderInvalid(error: ValidationError, request: Request): unknown {
  // The 422 and the redirect back are chosen by `expectsJson`, so both name what it reads.
  const headers = addVary(undefined, EXPECTS_JSON_VARY);

  if (expectsJson(request)) return Response.json({ message: error.message, errors: error.errors }, { status: 422, headers });

  return new RedirectResult().backFrom(error.input).withErrors(error.errors).withInput(error.input).header('vary', headers.vary);
}

/** Page loads and client-side navigations get an error page; everything else JSON. */
function wantsPage(request: Request): boolean {
  return isVisit(request.headers) || (request.headers.get('accept') ?? '').includes('text/html');
}

function asError(error: unknown): { name: string; message: string; stack: string } {
  return error instanceof Error
    ? { name: error.name, message: error.message, stack: error.stack ?? '' }
    : { name: 'Error', message: String(error), stack: '' };
}
