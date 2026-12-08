import type { PageProps } from '@marmeon/http';
import { Head, Link, useAction, useRouter, useTranslation } from '@marmeon/react';
import { ActionFailure } from '../../../layouts/ActionFailure.tsx';
import { AppLayout } from '../../../layouts/AppLayout.tsx';
import type { ShowAccessTokensController } from '../controllers/ShowAccessTokensController.ts';
import { SettingsLayout } from '../layouts/SettingsLayout.tsx';

type Props = PageProps<ShowAccessTokensController>;

export default function AccessTokens({ tokens }: Props) {
  const t = useTranslation('auth');
  // In UTC: the server and the browser render the same text (no time zone of either side).
  const at = (iso: string) => t.format.date(iso, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  const router = useRouter<ShowAccessTokensController>();
  // Revoking is an action: the token leaves the list at once — a snapshot patch of `tokens`, rolled back if the server
  // says no (someone else's id: 404; the password confirmation ran out: 423). It succeeded: the patch is the list now.
  const revoke = useAction('auth.tokens.destroy');
  // Type-to-confirm: the token's name, typed exactly — a wrong text sends nothing. "Token revoked." comes as a toast.
  const revokeToken = (id: number | string, name: string) =>
    void revoke.submit({
      params: { token: id },
      confirm: {
        title: t('tokens.revoke_title', { name }),
        message: t('tokens.revoke_confirm'),
        prompt: name,
        confirmLabel: t('tokens.revoke'),
        destructive: true,
      },
      optimistic: router.optimistic((props) => ({ tokens: props.tokens.filter((token) => token.id !== id) })),
    });
  const failure = revoke.exception;

  return (
    <main>
      <Head title={t('tokens.title')} />
      <h1>{t('tokens.title')}</h1>
      {/* A layer over this list: the form, then — replacing it — the new token's plain text, shown once. */}
      <p>
        <Link route="auth.tokens.create" layer>
          {t('tokens.create')}
        </Link>
      </p>

      <h2>{t('tokens.yours')}</h2>
      {/* Sudo mode ran out (423): confirm the password again — nothing is retried by itself. */}
      {failure?.type === 'server' && failure.status === 423 ? (
        <p role="alert">
          <Link route="auth.password.confirm">{t('tokens.confirm_again')}</Link>
        </p>
      ) : (
        <ActionFailure exception={failure} />
      )}
      {tokens.length === 0 ? (
        <p>{t('tokens.none')}</p>
      ) : (
        // A scrolling list of its own: Back and Forward restore its position, like the window's.
        <ul scroll-region="" className="scroll-list">
          {tokens.map((token) => (
            <li key={token.id}>
              <strong>{token.name}</strong> — {token.abilities.join(', ')} ·{' '}
              {token.lastUsedAt ? t('tokens.last_used', { at: `${at(token.lastUsedAt)} UTC` }) : t('tokens.never_used')}
              {token.expiresAt &&
                ` · ${t('tokens.expires', { at: t.format.date(token.expiresAt, { dateStyle: 'medium', timeZone: 'UTC' }) })}`}{' '}
              <button type="button" onClick={() => revokeToken(token.id, token.name)}>
                {t('tokens.revoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

AccessTokens.layout = [AppLayout, SettingsLayout];
