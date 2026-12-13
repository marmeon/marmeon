import { redactText } from '@marmeon/core';

/** The part of a route definition {@link routeLabel} reads. */
export interface LabeledRoute {
  readonly methods: readonly string[];
  readonly path: string;
  readonly routeName: string | undefined;
  readonly generatedFrom?: LabeledRoute | undefined;
}

/**
 * The route as the code declares it: methods, pattern with secrets masked, name. Never the request's path, query or
 * parameters: an error message reaches logs, reporters and exception handlers, and those can carry tokens.
 *
 * @internal
 */
export function routeLabel(route: LabeledRoute): string {
  const shown = route.generatedFrom ?? route;

  return `${shown.methods.join('|')} ${redactText(shown.path)}${shown.routeName ? ` (${shown.routeName})` : ''}`;
}
