import { Catalog } from '@marmeon/i18n/messages';
import type { RouteManifest } from '@marmeon/http/page';
import { TestRouter } from '@marmeon/react/testing';
import type { ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import app from '../../lang/en.ts';
import auth from './lang/en.ts';
import AccessTokens from './views/AccessTokens.tsx';

const View = AccessTokens as unknown as ComponentType<{ tokens: unknown[] }>;
const routes: RouteManifest = {
  'auth.tokens.destroy': { method: 'delete', path: '/settings/tokens/:token' },
  'auth.tokens.create': { method: 'get', path: '/settings/tokens/create' },
  'auth.password.confirm': { method: 'get', path: '/confirm-password' },
};
const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', app).add('en', 'auth', auth);

describe('the access token list on the server', () => {
  it('renders the list to a string without a browser', () => {
    const tokens = [{ id: 7, name: 'Backup script', abilities: ['users:read'], lastUsedAt: null, expiresAt: null }];
    const html = renderToStaticMarkup(
      <TestRouter page={{ url: '/settings/tokens', locale: 'en', props: { tokens } }} routes={routes} catalog={catalog}>
        <View tokens={tokens} />
      </TestRouter>,
    );

    expect(typeof window).toBe('undefined');
    expect(html).toContain('<strong>Backup script</strong>');
    expect(html).toContain('>Revoke</button>');
    expect(html).toContain('href="/settings/tokens/create"');
  });
});
