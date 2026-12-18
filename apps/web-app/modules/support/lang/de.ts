import type { Messages } from '@marmeon/i18n/messages';
import type en from './en.ts';

export default {
  title: 'Kontakt',
  write_to: 'Schreiben Sie an {email}.',
  all_pages: 'Alle Hilfeseiten',
  message: 'Ihre Nachricht',
  screenshots: 'Screenshots (bis zu fünf)',
  remove: 'Entfernen',
  send: 'Senden',
  sent: '{count, plural, =0 {Nachricht gesendet.} one {Nachricht mit einem Screenshot gesendet.} other {Nachricht mit # Screenshots gesendet.}}',
} satisfies Messages<typeof en>;
