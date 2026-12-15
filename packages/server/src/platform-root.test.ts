import { expect, it } from 'vitest';

// Made before the router's module is first loaded: the class `isResponse` compares with must be the platform's own.
const early = new Response('early');

it('a Response made before a class replaced the global is one, for a router module loaded after it', async () => {
  const platform = globalThis.Response;

  class Wrapped extends platform {}

  globalThis.Response = Wrapped as typeof Response;

  try {
    const { isResponse } = await import('@marmeon/router/internal');

    expect(isResponse(early)).toBe(true);
    expect(isResponse(new Wrapped('subclass'))).toBe(true);
    expect(isResponse(new Response('later'))).toBe(true);
    expect(isResponse({ status: 200 })).toBe(false);
  } finally {
    globalThis.Response = platform;
  }
});
