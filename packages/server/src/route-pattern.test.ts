import { createApplication, defineModule } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { Router } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { createHttpKernel } from './kernel.ts';
import { openRoutes } from './test-helpers/open-routes.ts';

describe('a constraint with alternatives in the HTTP kernel', () => {
  const build = async (routes: ReturnType<typeof openRoutes>) => {
    const app = await createApplication(
      {
        root: import.meta.dirname,
        discover: false,
        providers: [EncryptionServiceProvider, HttpServiceProvider],
        modules: [defineModule({ name: 'alternatives', routes })],
      },
      { env: { APP_KEY: generateKey(), LOG_LEVEL: 'silent' } },
    );

    return { kernel: createHttpKernel(app), router: app.container.make(Router) };
  };

  it('answers the whole alternative and keeps the path as written', async () => {
    const { kernel, router } = await build(
      openRoutes((Route) => {
        Route.get('/b/:id{new|edit}', (ctx: { params: { id: string } }) => `id=${ctx.params.id}`);
        // A second constraint at the same position is more than the RegExpRouter takes, so the TrieRouter answers.
        Route.get('/b/:id{[0-9]+}', (ctx: { params: { id: string } }) => `number=${ctx.params.id}`);
        Route.get('/c/:page{.+}', () => 'rest');
      }),
    );

    expect(await (await kernel.request('/b/7')).text()).toBe('number=7');
    expect(await (await kernel.request('/b/new')).text()).toBe('id=new');
    expect(await (await kernel.request('/b/edit')).text()).toBe('id=edit');
    for (const url of ['/b/newevil', '/b/xedit', '/b/new/x']) expect((await kernel.request(url)).status).toBe(404);
    expect(await (await kernel.request('/c/a/b')).text()).toBe('rest');
    expect(router.routes.map((route) => route.path)).toContain('/b/:id{new|edit}');
  });
});
