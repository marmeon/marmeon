import { HttpError, Router, defineRequest, defineRoutes, everyone } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { rules as r } from './index.ts';

const dispatch = async (request: unknown, search: string) => {
  class Taking {
    static request = request;
    handle(ctx: { query: unknown }) {
      return ctx.query;
    }
  }
  const router = new Router().load(
    defineRoutes((Root) => void (Root.authorize(everyone).get as (path: string, action: unknown) => void)('/t', Taking)),
  );

  return router
    .dispatch(router.routes[0]!, { request: new Request(`http://app.test/t${search}`), params: {} })
    .catch((caught: unknown) => caught);
};

describe("queryOptions: { onInvalid: 'reject' } with rules", () => {
  it('lets an empty value through, because r.query takes it as absent', async () => {
    const request = defineRequest({
      query: r.query({ page: r.integer().min(1).default(1) }),
      queryOptions: { onInvalid: 'reject' },
    });
    const response = (await dispatch(request, '?page=')) as Response;

    expect(response).toBeInstanceOf(Response);
    expect(((await dispatch(request, '?page=x')) as HttpError).message).toBe('Invalid query parameters: "page".');
  });

  it('refuses an invalid expires of a field without a default, and takes a valid one', async () => {
    const request = defineRequest({
      query: r.query({ expires: r.in(['day', 'week']).optional() }),
      queryOptions: { onInvalid: 'reject' },
    });

    expect(((await dispatch(request, '?expires=garbage')) as HttpError).message).toBe('Invalid query parameters: "expires".');
    expect(await dispatch(request, '?expires=day')).toBeInstanceOf(Response);
  });
});
