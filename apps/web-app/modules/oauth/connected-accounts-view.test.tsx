import { Catalog } from '@marmeon/i18n/messages';
import type { IslandProps, RouteManifest } from '@marmeon/http/page';
import { TestRouter } from '@marmeon/react/testing';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import app from '../../lang/en.ts';
import type { ShowConnectedAccountsController } from './controllers/ShowConnectedAccountsController.ts';
import oauth from './lang/en.ts';
import ConnectedAccounts from './views/ConnectedAccounts.tsx';

type Props = IslandProps<ShowConnectedAccountsController>;

const routes: RouteManifest = {
  'oauth.confirm-password': { method: 'post', path: '/oauth/confirm-password' },
};
const catalog = new Catalog({ fallback: 'en' }).add('en', 'app', app).add('en', 'oauth', oauth);
const closed: Props = { accounts: [], providers: [], confirmed: false, hasPassword: true, hasPasskey: false };
const render = (props: Props) =>
  renderToStaticMarkup(
    <TestRouter page={{ url: '/users/me', locale: 'en', props: {} }} routes={routes} catalog={catalog}>
      <ConnectedAccounts {...props} />
    </TestRouter>,
  );

describe('the way from the panel to the confirmation page', () => {
  it.each([
    ['a password', closed],
    ['a passkey and no password', { ...closed, hasPassword: false, hasPasskey: true }],
  ])('sends a form to the route that leads to the confirmation and back, for an account with %s', (_what, props) => {
    const html = render(props);
    const forms = html.match(/<form[\s\S]*?<\/form>/g) ?? [];
    expect(forms).toHaveLength(1);
    expect(forms[0]).toContain('action="/oauth/confirm-password"');
    expect(forms[0]).toContain('method="post"');
    expect(forms[0]).toContain('<button type="submit"');
    expect(forms[0]).toContain(oauth.accounts.confirm_with_password);
    expect(html).not.toContain('<a');
  });

  it('offers no such form to an account without a password and a passkey, nor inside an open window', () => {
    const none = render({ ...closed, hasPassword: false });
    expect(none).toContain('You have no password, and none of your accounts can confirm it is you.');
    expect(none).not.toContain('/oauth/confirm-password');
    const open = render({ ...closed, confirmed: true });
    expect(open).toContain(oauth.accounts.confirmed);
    expect(open).not.toContain('/oauth/confirm-password');
  });
});
