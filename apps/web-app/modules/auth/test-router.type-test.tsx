/**
 * Type guarantees of `<TestRouter actions>` against this app's routes and controllers — checked by `tsc` (`pnpm typecheck`,
 * `marmeon build`), never run. Each `@ts-expect-error` is a mistake an app developer makes; the comment above it is the message
 * they get (read with the directive removed).
 */
import type { RouteManifest } from '@marmeon/http/page';
import { TestRouter } from '@marmeon/react/testing';

declare const routes: RouteManifest;

export function Answers() {
  return (
    <>
      <TestRouter
        routes={routes}
        actions={{
          'auth.tokens.destroy': { kind: 'data', data: { revoked: 1 } },
          'user-profile.links.destroy': { kind: 'redirect', redirect: '/users/1' },
          'user-profile.links.store': { kind: 'invalid', errors: { label: 'Taken.', url: ['Bad.', 'Worse.'] } },
        }}
      />
      {/* The controller answers `{ revoked: number }`: Type 'string' is not assignable to type 'number'. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'auth.tokens.destroy': { kind: 'data', data: { revoked: '1' } } }} />
      {/* This controller has no `conflict(…)`: there is no such answer for it. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'auth.tokens.destroy': { kind: 'conflict', current: {}, message: 'Changed.' } }} />
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'auth.tokens.destroy': { kind: 'redirect', redirect: '/' } }} />
      {/* This controller answers with data: Property 'data' is missing. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'auth.tokens.destroy': { kind: 'data' } }} />
      {/* A controller that only redirects has no data answer. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'user-profile.links.destroy': { kind: 'data', data: {} } }} />
      {/* The errors are the fields of the request schema: 'title' is not one of 'label' | 'url'. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'user-profile.links.store': { kind: 'invalid', errors: { title: 'x' } } }} />
      <TestRouter
        routes={routes}
        actions={{
          'lab.nested-errors': {
            kind: 'invalid',
            errors: { 'items.0.name': ['Taken.'], 'items.1.name': 'Short.', _: 'Check the list.' },
          },
        }}
      />
      {/* A path the body does not have: Object literal may only specify known properties, and ''items.0.nme'' does not exist in type 'Partial<Record<"_" | "items" | `items.${number}` | `items.${number}.name`, …>>'. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'lab.nested-errors': { kind: 'invalid', errors: { 'items.0.nme': 'x' } } }} />
      {/* Object literal may only specify known properties: 'auth.tokens.destory' is not a route name. */}
      {/* @ts-expect-error */}
      <TestRouter routes={routes} actions={{ 'auth.tokens.destory': { kind: 'data', data: {} } }} />
    </>
  );
}
