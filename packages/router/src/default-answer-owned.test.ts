import * as v from 'valibot';
import { describe, expect, it } from 'vitest';
import { defineRequest } from './request-definition.ts';
import { claimResponse } from './response.ts';
import { Router, defaultToResponse } from './router.ts';
import { openRoutes } from './test-helpers/open-routes.ts';
import { VALIDATE_HEADER } from './live-validation.ts';

describe('defaultToResponse', () => {
  it('answers nothing as a 204 of one request, so a kept one is not handed to the next', () => {
    const response = defaultToResponse(undefined, {} as never) as Response;

    claimResponse(response, { first: true });
    expect(response.status).toBe(204);
    expect(() => claimResponse(response, { second: true })).toThrow(TypeError);
  });
});

describe('a live validation', () => {
  class SignUp {
    static request = defineRequest({ schema: v.object({ name: v.string() }) });
    handle() {
      return 'signed up';
    }
  }

  it('answers 204 as the response of the request that got it from the router, so a kept one is not handed on', async () => {
    const router = new Router().load(openRoutes((Route) => void Route.post('/sign-up', SignUp)));
    const response = await router.dispatch(router.routes[0]!, {
      request: new Request('http://app.test/sign-up', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', [VALIDATE_HEADER]: 'name' },
        body: JSON.stringify({ name: 'Ada' }),
      }),
      params: {},
    });

    expect(response.status).toBe(204);
    expect(() => claimResponse(response, {})).toThrow(TypeError);
  });
});
