import type { RouteManifest } from '@marmeon/http/page';
import { Catalog } from '@marmeon/i18n/messages';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { usePage } from './app.tsx';
import { useTranslation } from './i18n.tsx';
import { Link } from './link.tsx';
import { useRoute } from './routes.ts';
import { TestRouter } from './testing.tsx';
import { useAction } from './use-action.ts';

const routes: RouteManifest = {
  'users.show': { method: 'get', path: '/users/:user' },
  'links.store': { method: 'post', path: '/links' },
};
const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', { hello: 'Hello {name}' });

function Everything() {
  const info = usePage<{ name: string }>();
  const route = useRoute();
  const store = useAction('links.store');
  const t = useTranslation('app' as never) as unknown as (key: string, params: object) => string;

  return (
    <main>
      <p>{t('hello', { name: info.props.name })}</p>
      <p>{route('users.show', { user: 7 })}</p>
      <p>{String(store.pending)}</p>
      <Link route="users.show" params={{ user: 7 }}>
        Ada
      </Link>
    </main>
  );
}

describe('TestRouter without a browser', () => {
  it('renders useAction, usePage, useRoute, <Link route> and useTranslation to a string', () => {
    expect(typeof window).toBe('undefined');
    const html = renderToStaticMarkup(
      <TestRouter page={{ url: '/', locale: 'en', props: { name: 'Ada' } }} routes={routes} catalog={catalog}>
        <Everything />
      </TestRouter>,
    );

    expect(html).toContain('<p>Hello Ada</p>');
    expect(html).toContain('<p>/users/7</p>');
    expect(html).toContain('<p>false</p>');
    expect(html).toContain('<a href="/users/7"');
  });

  it('submit() while rendering on the server is R7', async () => {
    let submit!: () => Promise<unknown>;

    function Sends() {
      const store = useAction('links.store');

      submit = () => store.submit({ data: {} });

      return null;
    }

    renderToStaticMarkup(
      <TestRouter routes={routes}>
        <Sends />
      </TestRouter>,
    );
    await expect(submit()).rejects.toThrow(/\[marmeon:R7\]/);
  });
});
