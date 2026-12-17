import {
  defineModule,
  EventDispatcher,
  EventRegistry,
  type Application,
  type ApplicationDefinition,
  type Container,
  type Key,
  type ServiceProvider,
  type ServiceProviderClass,
} from '@marmeon/core';
import { ChatNotifier, ChatServiceProvider } from '@marmeon/chat-notifications';
import { ChatFake } from '@marmeon/chat-notifications/testing';
import { DatabaseServiceProvider } from '@marmeon/database';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { FetchServiceProvider, HttpClient } from '@marmeon/fetch';
import { HttpClientFake } from '@marmeon/fetch/testing';
import { EventFake } from '@marmeon/core/testing';
import { channels } from '@marmeon/core/diagnostics';
import { fromHtml, html, Mailer, MailServiceProvider, type Mailable } from '@marmeon/mail';
import { MailFake } from '@marmeon/mail/testing';
import { NotificationChannels, Notifications, NotificationServiceProvider } from '@marmeon/notifications';
import { NotificationFake } from '@marmeon/notifications/testing';
import { Queue, QueueServiceProvider } from '@marmeon/queue';
import { QueueFake } from '@marmeon/queue/testing';
import { SearchDriver, SearchServiceProvider } from '@marmeon/search';
import { SearchFake } from '@marmeon/search/testing';
import { Storage, StorageServiceProvider } from '@marmeon/storage';
import { StorageFake } from '@marmeon/storage/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { createTestApp, type TestApp } from './index.ts';

// The loaders of the optional peers: every call recorded, a package that is "not installed" or "broken" on demand.
const state = vi.hoisted(() => ({
  loads: [] as string[],
  absent: new Set<string>(),
  broken: new Set<string>(),
}));

vi.mock('./optional-peer.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('./optional-peer.ts')>();

  return {
    ...original,
    importOptional: (name: string, ...rest: [never, never?]) => {
      state.loads.push(name);
      if (state.absent.has(name)) return Promise.resolve(undefined);
      if (state.broken.has(name)) return Promise.reject(new Error(`${name} is broken`));

      return original.importOptional(
        name,
        ...(rest as Parameters<typeof original.importOptional> extends [string, ...infer R] ? R : never),
      );
    },
  };
});

beforeEach(() => {
  state.loads = [];
  state.absent.clear();
  state.broken.clear();
  probe.registered = 0;
  probe.booted = 0;
  probe.shutdowns = 0;
  probe.bootSaw = {};
  early.bootSaw = {};
});

const probe = { registered: 0, booted: 0, shutdowns: 0, bootSaw: {} as Record<string, boolean> };
const early = { bootSaw: {} as Record<string, boolean> };

/** Per option: whether the container already hands out the fake while the providers boot. */
function sawFakes(app: Application): Record<string, boolean> {
  return Object.fromEntries(cases.map((row) => [row.name, app.container.make(row.key) instanceof row.fakeClass]));
}

/** Boots before SearchServiceProvider, so a boot that stops there has still been seen by it. */
class Early implements ServiceProvider {
  boot(app: Application): void {
    early.bootSaw = sawFakes(app);
  }
}

class Probe implements ServiceProvider {
  register(): void {
    probe.registered++;
  }

  boot(app: Application): void {
    probe.booted++;
    probe.bootSaw = sawFakes(app);
  }

  shutdown(): void {
    probe.shutdowns++;
  }
}

/** A driver a provider brings, so SEARCH_DRIVER=configured has a name that is not `database`. */
const configured: SearchDriver = {
  writes: 'after-commit',
  upsert: async () => undefined,
  delete: async () => undefined,
  query: async () => ({ ok: true, value: { hits: [], total: 0 } }),
  flush: async () => undefined,
};

const ConfiguredDriverProvider: ServiceProviderClass = class ConfiguredDriverProvider {
  static searchDrivers = { configured: () => configured };
};

const all: ApplicationDefinition = {
  root: tempDir('marmeon-testing-fakes-'),
  discover: false,
  providers: [
    DatabaseServiceProvider,
    FetchServiceProvider,
    EncryptionServiceProvider,
    MailServiceProvider,
    QueueServiceProvider,
    NotificationServiceProvider,
    ChatServiceProvider,
    StorageServiceProvider,
    Early,
    SearchServiceProvider,
    ConfiguredDriverProvider,
    Probe,
  ],
  modules: [defineModule({ name: 'fakes-all' })],
};

const none: ApplicationDefinition = {
  root: tempDir('marmeon-testing-fakes-none-'),
  discover: false,
  modules: [defineModule({ name: 'fakes-none' })],
};

// CHAT_WEBHOOKS holds a made-up address of the shape the Slack guard accepts: nothing is posted, and none looks like a token.
const env = {
  DB_MANAGED: 'false',
  DB_DRIVER: 'sqlite',
  DB_DATABASE: ':memory:',
  APP_KEY: generateKey(),
  MAIL_FROM_ADDRESS: 'team@example.com',
  CHAT_DRIVER: 'slack',
  CHAT_WEBHOOKS: 'ops=https://hooks.slack.com/services/test-ops',
  QUEUE_DRIVER: 'sync',
  QUEUE_FAILED_DRIVER: 'null',
  SEARCH_DRIVER: 'configured',
};

const needs = (getter: string, pkg: string, option: string) =>
  `app.${getter} needs ${pkg} in the app (and not createTestApp(…, { ${option}: 'real' })).`;

/** A stand-in the test binds itself: only its identity counts. */
const stand = <T extends object>(key: Key<T>, own: T) => ({
  own,
  bindOwn: (container: Container) => container.instance(key, own),
});

interface FakeCase {
  keyName: string;
  name: 'mail' | 'http' | 'chat' | 'search' | 'queue' | 'notifications' | 'storage';
  pkg: string;
  key: Key;
  fakeClass: abstract new (...args: never[]) => object;
  get: (app: TestApp) => unknown;
  /** The getter's message without the package, without the provider and under 'real'. */
  packageMissing: string;
  providerMissing: string;
  real: string;
  own: object;
  bindOwn: (container: Container) => unknown;
}

const searchMessages = {
  packageMissing: 'app.search needs @marmeon/search, which the app does not have: install it with marmeon add search.',
  providerMissing:
    'app.search needs the provider of @marmeon/search, which the app does not register: marmeon add search (or add SearchServiceProvider to its providers).',
  real: "app.search has no fake: the test chose createTestApp(…, { search: 'real' }), so the configured search driver is used.",
};

const cases: FakeCase[] = [
  {
    name: 'mail',
    keyName: 'Mailer',
    pkg: '@marmeon/mail',
    key: Mailer,
    fakeClass: MailFake,
    get: (app) => app.mail,
    packageMissing: needs('mail', '@marmeon/mail', 'mail'),
    providerMissing: needs('mail', '@marmeon/mail', 'mail'),
    real: needs('mail', '@marmeon/mail', 'mail'),
    ...stand(Mailer, Object.create(null)),
  },
  {
    name: 'http',
    keyName: 'HttpClient',
    pkg: '@marmeon/fetch',
    key: HttpClient,
    fakeClass: HttpClientFake,
    get: (app) => app.http,
    packageMissing: needs('http', '@marmeon/fetch', 'http'),
    providerMissing: needs('http', '@marmeon/fetch', 'http'),
    real: needs('http', '@marmeon/fetch', 'http'),
    ...stand(HttpClient, Object.create(null)),
  },
  {
    name: 'chat',
    keyName: 'ChatNotifier',
    pkg: '@marmeon/chat-notifications',
    key: ChatNotifier,
    fakeClass: ChatFake,
    get: (app) => app.chat,
    packageMissing: needs('chat', '@marmeon/chat-notifications', 'chat'),
    providerMissing: needs('chat', '@marmeon/chat-notifications', 'chat'),
    real: needs('chat', '@marmeon/chat-notifications', 'chat'),
    ...stand(ChatNotifier, Object.create(null)),
  },
  {
    name: 'search',
    keyName: 'SearchDriver',
    pkg: '@marmeon/search',
    key: SearchDriver,
    fakeClass: SearchFake,
    get: (app) => app.search,
    ...searchMessages,
    ...stand(SearchDriver, configured),
  },
  {
    name: 'queue',
    keyName: 'Queue',
    pkg: '@marmeon/queue',
    key: Queue,
    fakeClass: QueueFake,
    get: (app) => app.queue,
    packageMissing: needs('queue', '@marmeon/queue', 'queue'),
    providerMissing: needs('queue', '@marmeon/queue', 'queue'),
    real: needs('queue', '@marmeon/queue', 'queue'),
    ...stand(Queue, Object.create(null)),
  },
  {
    name: 'notifications',
    keyName: 'Notifications',
    pkg: '@marmeon/notifications',
    key: Notifications,
    fakeClass: NotificationFake,
    get: (app) => app.notifications,
    packageMissing: needs('notifications', '@marmeon/notifications', 'notifications'),
    providerMissing: needs('notifications', '@marmeon/notifications', 'notifications'),
    real: needs('notifications', '@marmeon/notifications', 'notifications'),
    ...stand(Notifications, Object.create(null)),
  },
  {
    name: 'storage',
    keyName: 'Storage',
    pkg: '@marmeon/storage',
    key: Storage,
    fakeClass: StorageFake,
    get: (app) => app.storage,
    packageMissing: needs('storage', '@marmeon/storage', 'storage'),
    providerMissing: needs('storage', '@marmeon/storage', 'storage'),
    real: needs('storage', '@marmeon/storage', 'storage'),
    ...stand(Storage, Object.create(null)),
  },
];

describe('the optional fakes of createTestApp', () => {
  it.each(cases)('$name: is the fake of the container by default', async (row) => {
    await using app = await createTestApp(all, { env });
    const fake = row.get(app);

    expect(fake).toBeInstanceOf(row.fakeClass);
    expect(app.make(row.key)).toBe(fake);
  });

  it.each(cases)('$name: leaves the real service in place when $pkg is not installed, and the getter says so', async (row) => {
    await using reference = await createTestApp(all, { env, [row.name]: 'real' });
    state.absent.add(row.pkg);
    await using app = await createTestApp(all, { env });
    expect(app.make(row.key)).not.toBeInstanceOf(row.fakeClass);
    expect(Object.getPrototypeOf(app.make(row.key))).toBe(Object.getPrototypeOf(reference.make(row.key)));
    expect(() => row.get(app)).toThrow(new Error(row.packageMissing));
    for (const other of cases.filter((candidate) => candidate !== row))
      expect(other.get(app), other.name).toBeInstanceOf(other.fakeClass);
  });

  it.each(cases)('$name: binds nothing in an app without the provider, which still starts', async (row) => {
    await using app = await createTestApp(none, { env: { NODE_ENV: 'test' } });
    expect(app.container.has(row.key)).toBe(false);
    expect(() => row.get(app)).toThrow(new Error(row.providerMissing));
  });

  it.each(cases)("$name: 'real' never loads $pkg and keeps the real service", async (row) => {
    await using app = await createTestApp(all, { env, [row.name]: 'real' });
    expect(state.loads).not.toContain(row.pkg);
    expect(app.make(row.key)).not.toBeInstanceOf(row.fakeClass);
    expect(() => row.get(app)).toThrow(new Error(row.real));
    for (const other of cases.filter((candidate) => candidate !== row))
      expect(other.get(app), other.name).toBeInstanceOf(other.fakeClass);
  });

  it('composes mail from MAIL_FROM_ADDRESS and reports it on the mail.send channel of the app', async () => {
    class Hello implements Mailable {
      envelope() {
        return { to: 'ada@example.com', subject: 'Hello' };
      }

      content() {
        return fromHtml(html`<p>Hello</p>`);
      }
    }

    const seen: { from?: unknown; mailable?: unknown }[] = [];
    const subscriber = {
      start: () => undefined,
      end: () => undefined,
      asyncStart: () => undefined,
      asyncEnd: (message: { from?: unknown; mailable?: unknown }) => void seen.push(message),
      error: () => undefined,
    };
    const channel = channels.tracing('mail.send');

    await using app = await createTestApp(all, { env });
    channel.subscribe(subscriber);
    try {
      await app.mail.send(new Hello());
    } finally {
      channel.unsubscribe(subscriber);
    }

    app.mail.assertSent(Hello, (_mail, message) => message.from.address === 'team@example.com');
    expect(seen.map((message) => [message.mailable, message.from])).toEqual([['Hello', 'team@example.com']]);
  });

  it('checks the search option before it loads @marmeon/search', async () => {
    state.absent.add('@marmeon/search');
    await expect(createTestApp(all, { env, search: 'bogus' as never })).rejects.toThrow(
      new Error(`createTestApp(…, { search }) takes 'fake' or 'real', not "bogus".`),
    );
    expect(state.loads).not.toContain('@marmeon/search');
  });

  it('has every fake in place when the providers boot', async () => {
    await using _app = await createTestApp(all, { env });
    expect(probe.bootSaw).toEqual(Object.fromEntries(cases.map((row) => [row.name, true])));
  });

  it.each(cases)('$name: yields to a binding the override makes', async (row) => {
    await using app = await createTestApp(all, { env, override: row.bindOwn });
    expect(app.make(row.key)).toBe(row.own);
  });

  it.each(cases)('$name: a broken $pkg rejects createTestApp before anything boots', async (row) => {
    state.broken.add(row.pkg);
    await expect(createTestApp(all, { env })).rejects.toThrow(new Error(`${row.pkg} is broken`));
    expect(probe.registered).toBe(0);
    expect(probe.booted).toBe(0);
  });

  it('loads the optional packages in a fixed order', async () => {
    await using _app = await createTestApp(all, { env });
    const first = [...new Set(state.loads)];

    expect(first).toEqual([
      '@marmeon/session',
      '@marmeon/database',
      '@marmeon/mail',
      '@marmeon/fetch',
      '@marmeon/chat-notifications',
      '@marmeon/search',
      '@marmeon/queue',
      '@marmeon/notifications',
      '@marmeon/storage',
      '@marmeon/live',
      '@marmeon/auth',
      '@marmeon/scheduler',
    ]);
  });

  it('stops at the first broken package in that order', async () => {
    state.broken.add('@marmeon/mail').add('@marmeon/storage');
    await expect(createTestApp(all, { env })).rejects.toThrow(new Error('@marmeon/mail is broken'));
    expect(state.loads).not.toContain('@marmeon/storage');
  });

  it('shuts the providers down once through close(), with every fake in place', async () => {
    const app = await createTestApp(all, { env });

    for (const row of cases) expect(row.get(app)).toBeInstanceOf(row.fakeClass);
    expect(probe.shutdowns).toBe(0);
    await app.close();
    expect(probe.shutdowns).toBe(1);
    await app.close();
    expect(probe.shutdowns).toBe(1);
  });

  it('rejects with the boot error after the fakes were installed, and runs no shutdown of providers that never booted', async () => {
    await expect(createTestApp(all, { env: { ...env, SEARCH_DRIVER: 'nobody' } })).rejects.toThrow(
      'SEARCH_DRIVER=nobody is not a search driver.',
    );
    expect(probe.registered).toBe(1);
    expect(early.bootSaw).toEqual(Object.fromEntries(cases.map((row) => [row.name, true])));
    expect(probe.booted).toBe(0);
    expect(probe.shutdowns).toBe(0);
  });
});

describe('a fake whose binding the test replaced', () => {
  const refused = (row: FakeCase) => new Error(`app.${row.name} has no fake: the test bound its own ${row.keyName}.`);

  it.each(cases)('$name: the getter throws when the override binds its own $keyName', async (row) => {
    await using app = await createTestApp(all, { env, override: row.bindOwn });
    expect(app.make(row.key)).toBe(row.own);
    expect(() => row.get(app)).toThrow(refused(row));
  });

  it.each(cases)('$name: the getter throws when the test binds its own $keyName after the app started', async (row) => {
    await using app = await createTestApp(all, { env });
    expect(row.get(app)).toBeInstanceOf(row.fakeClass);
    row.bindOwn(app.container);
    expect(() => row.get(app)).toThrow(refused(row));
  });

  it.each(cases)('$name: the getter does not build a factory the override binds to $keyName', async (row) => {
    let calls = 0;
    // A transient binding builds on every make. The providers of some packages make their service while they boot, and
    // Probe and Early make every key: the baseline is taken after the start.

    await using app = await createTestApp(all, {
      env,
      override: (container) =>
        container.bind(row.key, () => {
          calls++;

          return row.own;
        }),
    });
    const afterStart = calls;

    expect(() => row.get(app)).toThrow(refused(row));
    expect(calls).toBe(afterStart);
  });

  it.each(cases)("$name: 'real' with an own binding keeps the message of a fake that was never installed", async (row) => {
    await using app = await createTestApp(all, { env, [row.name]: 'real', override: row.bindOwn });
    expect(() => row.get(app)).toThrow(new Error(row.real));
  });

  it.each(cases)('$name: without an override the getter answers with the fake every time', async (row) => {
    await using app = await createTestApp(all, { env });
    const first = row.get(app);

    expect(first).toBeInstanceOf(row.fakeClass);
    expect(row.get(app)).toBe(first);
  });

  it('events: the getter throws when the override binds its own EventDispatcher', async () => {
    await using app = await createTestApp(all, {
      env,
      override: (container) => container.instance(EventDispatcher, Object.create(null)),
    });
    expect(() => app.events).toThrow(new Error('app.events records nothing: the test bound its own EventDispatcher.'));
  });

  it('events: the getter throws when the test binds its own EventFake after the app started', async () => {
    await using app = await createTestApp(all, { env });
    expect(app.events).toBeInstanceOf(EventFake);
    app.container.instance(EventFake, new EventFake(app.container.make(EventRegistry)));
    expect(() => app.events).toThrow(new Error('app.events records nothing: the test bound its own EventFake.'));
  });

  it('events: without an override the getter answers with the fake every time', async () => {
    await using app = await createTestApp(all, { env });
    const first = app.events;

    expect(first).toBeInstanceOf(EventFake);
    expect(app.events).toBe(first);
  });

  it('events: the getter throws when the override binds its own EventFake', async () => {
    await using app = await createTestApp(all, {
      env,
      override: (container) => container.instance(EventFake, new EventFake(container.make(EventRegistry))),
    });
    expect(() => app.events).toThrow(new Error('app.events records nothing: the test bound its own EventFake.'));
  });
});

describe('a fake whose binding the test removed', () => {
  // Without the providers that read every key while they boot: they would fail on the key the test removed.
  const quiet: ApplicationDefinition = { ...all, providers: all.providers?.filter((p) => p !== Probe && p !== Early) };
  const gone = (row: FakeCase) =>
    new Error(`app.${row.name} has no fake: ${row.keyName} is no longer bound (the test unbound it).`);

  // The providers of these packages make their service while they boot: the app refuses to start without it.
  const needsItToStart = new Set(['http', 'search', 'storage']);

  it.each(cases)('$name: the app starts without $keyName, and the getter says it is no longer bound', async (row) => {
    const starting = createTestApp(quiet, { env, override: (container) => container.unbind(row.key) });

    if (needsItToStart.has(row.name)) {
      await expect(starting).rejects.toMatchObject({ reason: 'unbound', key: row.keyName });

      return;
    }

    await using app = await starting;
    expect(app.container.has(row.key)).toBe(false);
    expect(() => row.get(app)).toThrow(gone(row));
  });

  it.each(cases)('$name: the getter says so when the test unbinds $keyName after the app started', async (row) => {
    await using app = await createTestApp(quiet, { env });
    expect(row.get(app)).toBeInstanceOf(row.fakeClass);
    app.container.unbind(row.key);
    expect(() => row.get(app)).toThrow(gone(row));
  });

  it.each(cases.filter((row) => !needsItToStart.has(row.name)))(
    "$name: 'real' with the binding removed keeps the message of a fake that was never installed",
    async (row) => {
      await using app = await createTestApp(quiet, {
        env,
        [row.name]: 'real',
        override: (container) => container.unbind(row.key),
      });
      expect(() => row.get(app)).toThrow(new Error(row.real));
    },
  );

  it('starts an app without a Mailer: the notifications have no mail channel', async () => {
    await using app = await createTestApp(quiet, { env, override: (container) => container.unbind(Mailer) });
    expect(app.container.has(Mailer)).toBe(false);
    expect(app.make(NotificationChannels).has('mail')).toBe(false);
    expect(() => app.mail).toThrow(new Error('app.mail has no fake: Mailer is no longer bound (the test unbound it).'));
  });

  it('events: the getter says EventFake is no longer bound', async () => {
    await using app = await createTestApp(quiet, { env, override: (container) => container.unbind(EventFake) });
    expect(() => app.events).toThrow(
      new Error('app.events records nothing: EventFake is no longer bound (the test unbound it).'),
    );
  });
});
