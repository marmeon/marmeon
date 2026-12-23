/**
 * The development error page — loaded by the kernel with `import()` only when it is in debug mode
 * (`ServerConfig.debug`, `NODE_ENV=development`): a production server never loads this code.
 */
import { neverStore } from '@marmeon/router/internal';
import { ERROR_PAGE_CSP, renderErrorPage } from './html.ts';
import { buildReport, type ReportInput } from './report.ts';

export { reportMarkdown } from './markdown.ts';
export { ERROR_PAGE_CSP, renderErrorPage } from './html.ts';
export { buildReport, editorLink, parseStack, withSnippets } from './report.ts';
export type { ErrorReport, ReportInput, StackFrame } from './report.ts';
export { codeFrame, overlayError, overlayScript } from './overlay.ts';
export { createRequestRecorder } from './recorder.ts';
export type { OverlayError } from './overlay.ts';

/** The error page as the response to a page request — never cached, never indexed. */
export async function errorPageResponse(input: ReportInput, headers: Readonly<Record<string, string>> = {}): Promise<Response> {
  const html = renderErrorPage(await buildReport(input));
  // Set on a `Headers`: spread into an object, the error's own header in another casing would be joined to the page's.
  const sent = new Headers(headers);

  sent.set('content-type', 'text/html; charset=utf-8');
  sent.set('x-robots-tag', 'noindex');
  sent.set('content-security-policy', ERROR_PAGE_CSP);
  neverStore(sent);

  return new Response(html, { status: input.status, headers: sent });
}
