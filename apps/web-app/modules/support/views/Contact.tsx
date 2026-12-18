import type { PageProps } from '@marmeon/http';
import { FileInput, Head, Link, usePage, useForm, useTranslation } from '@marmeon/react';
import type { ShowContactController } from '../controllers/ShowContactController.ts';

/** How to reach the support — and, for a confirmed account, a message with screenshots. */
export default function Contact({ email }: PageProps<ShowContactController>) {
  const t = useTranslation('support');
  // The route that takes the message is for confirmed accounts (`verified()`): nobody else gets the form.
  const confirmed = usePage().props.auth?.user?.verified === true;
  return (
    <main>
      <Head title={t('title')} />
      <h1>{t('title')}</h1>
      <p>{t('write_to', { email })}</p>
      {confirmed && <MessageForm />}
      <p>
        <Link route="help.page">{t('all_pages')}</Link>
      </p>
    </main>
  );
}

/**
 * Several files in one field: `screenshots` starts as a list, so each file chosen is added as an upload of its own — with its
 * progress, its preview and its `cancel()`, which takes it out again. The form sends the list of tokens.
 */
function MessageForm() {
  const t = useTranslation('support');
  const form = useForm('support.contact.send', { message: '', screenshots: [] });
  const { screenshots } = form.data;
  const busy = screenshots.some((screenshot) => screenshot?.status !== 'uploaded');
  return (
    <form
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void form.submit({ onSuccess: () => form.reset() });
      }}
    >
      <p>
        <label htmlFor="support-message">{t('message')}</label>
        <textarea
          id="support-message"
          value={form.data.message}
          onChange={(event) => form.set('message', event.target.value)}
          aria-invalid={!!form.errors.message}
        />
        {form.errors.message && <small role="alert">{form.errors.message}</small>}
      </p>
      <p>
        <label htmlFor="support-screenshots">{t('screenshots')}</label>{' '}
        <FileInput id="support-screenshots" field={form.field('screenshots')} multiple accept="image/png,image/jpeg,image/webp" />
        {form.errors.screenshots && <small role="alert">{form.errors.screenshots}</small>}
      </p>
      <ul aria-live="polite">
        {screenshots.map(
          (screenshot, index) =>
            screenshot && (
              <li key={index}>
                {screenshot.preview && <img src={screenshot.preview} alt="" width={48} height={48} />} {screenshot.name}{' '}
                {screenshot.uploading && <progress value={screenshot.progress} max={1} />}
                {(form.errors[`screenshots.${index}`] ?? screenshot.error) && (
                  <small role="alert">{form.errors[`screenshots.${index}`] ?? screenshot.error}</small>
                )}{' '}
                <button type="button" onClick={() => screenshot.cancel()}>
                  {t('remove')}
                </button>
              </li>
            ),
        )}
      </ul>
      <button type="submit" disabled={busy || form.processing}>
        {t('send')}
      </button>
    </form>
  );
}
