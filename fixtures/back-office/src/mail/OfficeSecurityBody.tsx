import type { Translator } from '@marmeon/i18n';
import { MjmlText } from '@marmeon/react/mail';
import type { OfficeSecurityNotice } from '../OfficeSecurityMail.ts';

/**
 * The body of the mail about an editor's sign-ins and factors: three paragraphs the app's frame (`MailLayout`) puts in its own
 * layout. React escapes the editor's name, which whoever invited them chose.
 */
export function OfficeSecurityBody({ t, name, notice }: { t: Translator; name: string; notice: OfficeSecurityNotice }) {
  const body =
    notice.kind === 'signedIn' ? t.get('office.mail.signedIn.body', { at: notice.at }) : t.get(`office.mail.${notice.kind}.body`);

  return (
    <>
      <MjmlText>{t.get('office.mail.hello', { name })}</MjmlText>
      <MjmlText>{body}</MjmlText>
      <MjmlText>{t.get('office.mail.ignore')}</MjmlText>
    </>
  );
}
