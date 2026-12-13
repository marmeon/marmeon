import { REDACTED } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { routeLabel } from './route-label.ts';

describe('routeLabel', () => {
  it('names a route by its method, pattern and name', () => {
    expect(routeLabel({ methods: ['POST'], path: '/act/:action', routeName: 'act' })).toBe('POST /act/:action (act)');
  });

  it('joins the methods of an unnamed route and leaves out the name', () => {
    expect(routeLabel({ methods: ['GET', 'HEAD'], path: '/x', routeName: undefined })).toBe('GET|HEAD /x');
  });

  it('shows the route a generated route stems from', () => {
    const source = { methods: ['GET'], path: '/docs', routeName: 'docs' };

    expect(routeLabel({ methods: ['GET'], path: '/de/docs', routeName: undefined, generatedFrom: source })).toBe(
      'GET /docs (docs)',
    );
  });

  it('masks a segment of the pattern that has the shape of a token', () => {
    const token = 'ab'.repeat(20);

    expect(routeLabel({ methods: ['POST'], path: `/hooks/${token}/run`, routeName: undefined })).toBe(
      `POST /hooks/${REDACTED}/run`,
    );
  });
});
