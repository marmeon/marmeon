import type { Messages } from '@marmeon/i18n/messages';
import type en from './en.ts';

export default {
  title: 'Dienststatus',
  intro: 'Jeder Dienst, den die Tafel beobachtet, in einem eigenen Dokument.',
  back: 'Zurück zur App',
  attention: 'Braucht Aufmerksamkeit:',
  notice: { subject: '{service} braucht Aufmerksamkeit', body: 'Die Tafel meldet ein Problem mit {service}.' },
} satisfies Messages<typeof en>;
