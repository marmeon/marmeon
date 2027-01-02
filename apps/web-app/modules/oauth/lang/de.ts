import type { Messages } from '@marmeon/i18n/messages';
import type en from './en.ts';

export default {
  continue_with: 'Weiter mit {provider}',
  messages: {
    unavailable: 'Dieser Anbieter ist gerade nicht erreichbar. Versuche es gleich noch einmal oder melde dich anders an.',
    cancelled: 'Die Anmeldung wurde abgebrochen. Es hat sich nichts geändert.',
    failed: 'Die Anmeldung hat nicht geklappt. Versuche es noch einmal oder melde dich anders an.',
    account_exists:
      'Zu dieser Adresse gibt es schon ein Konto. Melde dich wie gewohnt an und verbinde den Anbieter danach in den Kontoeinstellungen.',
    registration_closed:
      'Neue Konten lassen sich hier nicht über einen Anbieter anlegen. Melde dich mit einem Konto an, das du hast.',
    email_required: 'Der Anbieter hat keine E-Mail-Adresse mitgeteilt, die diese App braucht. Melde dich anders an.',
    email_unverified:
      'Der Anbieter hat deine E-Mail-Adresse nicht bestätigt. Bestätige sie dort und versuche es erneut oder melde dich wie gewohnt an.',
    signed_in: 'Du bist bereits angemeldet.',
    session_ended: 'Du wurdest inzwischen abgemeldet. Melde dich an und versuche es erneut.',
    flow_failed: 'Das hat nicht geklappt. Versuche es noch einmal.',
    flow_cancelled: 'Beim Anbieter abgebrochen. Es hat sich nichts geändert.',
    link_unavailable: 'Dieser Anbieter ist gerade nicht erreichbar. Versuche es gleich noch einmal.',
    confirm_unavailable: 'Dieser Anbieter ist gerade nicht erreichbar. Versuche es gleich noch einmal oder bestätige anders.',
    linked: 'Das Konto ist verbunden.',
    link_confirm_first: 'Bestätige zuerst, dass du es bist, und verbinde das Konto dann erneut.',
    link_taken: 'Dieses Konto ist hier mit einem anderen Benutzer verbunden.',
    link_provider_linked:
      'Du hast bei diesem Anbieter schon ein Konto verbunden. Entferne es zuerst, um ein anderes zu verbinden.',
    link_email_unconfirmed: 'Bestätige zuerst deine E-Mail-Adresse und verbinde das Konto dann.',
    link_invalid: 'Dieses Konto lässt sich nicht verbinden. Versuche ein anderes.',
    unlinked: 'Das Konto ist entfernt.',
    unlink_confirm_first: 'Bestätige zuerst, dass du es bist, und entferne das Konto dann.',
    unlink_not_found: 'Es gibt kein solches Konto zu entfernen.',
    last_method: 'Das ist deine einzige Möglichkeit, dich anzumelden. Lege zuerst ein Passwort fest oder füge eine andere hinzu.',
    confirmed: 'Bestätigt.',
    confirm_not_fresh: 'Der Anbieter hat keine frische Anmeldung bestätigt. Versuche es erneut oder bestätige anders.',
    confirm_not_linked: 'Das ist kein Konto, das mit dir verbunden ist. Bestätige mit einem, das es ist, oder anders.',
    confirm_expired: 'Die Bestätigung ließ sich nicht verwenden. Versuche es erneut oder bestätige anders.',
    confirm_unsupported: 'Dieser Anbieter kann nicht bestätigen, dass du es bist. Bestätige anders.',
  },
  accounts: {
    title: 'Verbundene Konten',
    intro:
      'Die Konten, mit denen du dich anmelden kannst. Zum Verbinden oder Entfernen musst du zuerst bestätigen, dass du es bist.',
    none: 'Noch kein Konto ist verbunden.',
    connect: '{provider} verbinden',
    remove: 'Entfernen',
    removing: '{provider} entfernen?',
    connected_since: 'Verbunden {date}',
    confirm_title: 'Bestätige, dass du es bist',
    confirmed: 'Du hast eben bestätigt, dass du es bist. Konten verbinden und entfernen geht jetzt.',
    confirm_needed: 'Bestätige, dass du es bist, um ein Konto zu verbinden oder zu entfernen.',
    confirm_with: 'Mit {provider} bestätigen',
    confirm_with_password: 'Auf der Bestätigungsseite bestätigen',
    no_confirmation:
      'Du hast kein Passwort, und keins deiner Konten kann bestätigen, dass du es bist. Melde dich ab und lege über „Passwort vergessen?“ auf der Anmeldeseite eines fest. Hat dein Konto einen zweiten Faktor, halte vorher deine Authenticator-App oder einen Wiederherstellungscode bereit: Die nächste Anmeldung fragt danach.',
  },
  confirm: {
    title: 'Oder mit einem verbundenen Konto bestätigen',
  },
  mail: {
    exists: {
      subject: 'Jemand hat deine Adresse zur Anmeldung benutzt',
      preview: 'Eine Anmeldung mit {provider} hat deine Adresse benutzt',
      hello: 'Hallo,',
      intro:
        'jemand hat sich bei {app} mit einem {provider}-Konto angemeldet, das deine E-Mail-Adresse hat. {provider} hatte die Adresse nicht bestätigt, deshalb wurde nichts verknüpft und niemand angemeldet.',
      button: 'Anmelden',
      outro:
        'Warst du das, melde dich wie gewohnt an und verbinde {provider} in den Kontoeinstellungen. Warst du es nicht, ignoriere diese Mail: Es hat sich nichts geändert.',
    },
    linked: {
      subject: 'Ein Konto wurde mit deinem Konto verbunden',
      preview: 'Ein {provider}-Konto wurde mit deinem Konto bei {app} verbunden',
      hello: 'Hallo,',
      intro: 'ein {provider}-Konto{who} wurde am {time} mit deinem Konto bei {app} verbunden.',
      who: ' ({account})',
      outro:
        'Warst du das, ist nichts weiter zu tun. Warst du es nicht, melde dich an, entferne das Konto bei deinen verbundenen Konten und ändere dein Passwort: Jemand anderes hat Zugriff auf dein Konto.',
    },
  },
} satisfies Messages<typeof en>;
