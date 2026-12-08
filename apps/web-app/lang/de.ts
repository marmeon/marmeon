import type { Messages } from '@marmeon/i18n/messages';
import type en from './en.ts';

export default {
  name: 'Marmeon',
  main: 'Hauptmenü',
  people: 'Personen',
  notifications: 'Benachrichtigungen',
  bell: '{count, plural, =0 {Benachrichtigungen} one {Benachrichtigungen, # ungelesen} other {Benachrichtigungen, # ungelesen}}',
  dashboard: 'Übersicht',
  account: 'Konto',
  profile: 'Dein Profil',
  settings: 'Einstellungen',
  sign_out: 'Abmelden',
  about: 'Über',
  sign_in: 'Anmelden',
  register: 'Konto anlegen',
  close: 'Schließen',
  language: 'Sprache',
  action_failed:
    '{reason, select, signed_out {Du bist abgemeldet — lade die Seite neu, um dich wieder anzumelden.} expired {Deine Sitzung ist abgelaufen — lade die Seite neu.} offline {Der Server ist nicht erreichbar — versuch es noch einmal.} forbidden {Das darfst du nicht.} other {Das hat nicht geklappt — versuch es noch einmal.}}',
  unsaved: 'Du hast ungespeicherte Änderungen. Diese Seite trotzdem verlassen?',
  new_version: 'Eine neue Version dieser App ist verfügbar.',
  new_version_reload: 'Jetzt neu laden',
  confirm: {
    ok: 'OK',
    cancel: 'Abbrechen',
    leave: 'Verlassen',
    stay: 'Bleiben',
    prompt: 'Gib „{text}“ ein, um zu bestätigen',
    // Ein anderer Tab hat an- oder abgemeldet oder die Sprache gewechselt (Tab-Sync), während dieser ungespeicherte Änderungen hat.
    session:
      'Du hast dich in einem anderen Tab an- oder abgemeldet oder die Sprache gewechselt. Diese Seite neu laden? Deine ungespeicherten Änderungen gehen verloren.',
    reload: 'Neu laden',
  },
  pagination: {
    navigation: 'Seitennavigation',
    previous: '‹ Zurück',
    next: 'Weiter ›',
    page: 'Seite {page}',
  },
  locale: {
    changed: 'Sprache geändert.',
    unsupported: 'Diese Sprache gibt es nicht.',
  },
  talk: {
    welcome: 'Willkommen bei „{title}“.',
    question_required: 'Schreib zuerst deine Frage.',
  },
} satisfies Messages<typeof en>;
