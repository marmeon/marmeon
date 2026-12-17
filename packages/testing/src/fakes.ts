import { Application, type Container } from '@marmeon/core';
import type { ChatFake } from '@marmeon/chat-notifications/testing';
import type { HttpClientFake } from '@marmeon/fetch/testing';
import type { MailFake } from '@marmeon/mail/testing';
import type { NotificationFake } from '@marmeon/notifications/testing';
import type { QueueFake } from '@marmeon/queue/testing';
import type { SearchFake } from '@marmeon/search/testing';
import type { StorageFake } from '@marmeon/storage/testing';
import { importChat } from './import-chat.ts';
import { importSearch } from './import-search.ts';
import { importOptional } from './optional-peer.ts';
import type { TestAppOptions } from './test-app.ts';

/** The optional fakes of `createTestApp()`, by the name of their option and of their getter on the test app. @internal */
export interface Fakes {
  mail: MailFake;
  http: HttpClientFake;
  chat: ChatFake;
  search: SearchFake;
  queue: QueueFake;
  notifications: NotificationFake;
  storage: StorageFake;
}

/** @internal */
export type FakeName = keyof Fakes;

/** What `app.<name>` answers with: the fake, or the message of the getter. @internal */
export type FakeSlot<F> =
  | { readonly fake: F; readonly absent?: undefined }
  | { readonly fake?: undefined; readonly absent: string };

/** One fake of one `createTestApp()` call: bound while the container is built, read once the app is booted. */
interface FakeRun<F> {
  install(container: Container): void;
  settle(container: Container): FakeSlot<F>;
}

/** The loading and install rules of one fake. An adapter never starts or closes anything. */
interface FakeAdapter<F> {
  load(options: Pick<TestAppOptions, FakeName>): Promise<FakeRun<F>>;
}

/** @internal */
export type FakeRuns = { readonly [K in FakeName]: FakeRun<Fakes[K]> };

/** @internal */
export type FakeSlots = { readonly [K in FakeName]: FakeSlot<Fakes[K]> };

/** The names of the fakes, for the code that visits each of them. @internal */
export const FAKE_NAMES = [
  'mail',
  'http',
  'chat',
  'search',
  'queue',
  'notifications',
  'storage',
] as const satisfies readonly FakeName[];

/** @marmeon/mail is an optional peer: `undefined` only when it is not installed, any other load failure throws. */
async function importMail(): Promise<(typeof import('@marmeon/mail') & typeof import('@marmeon/mail/testing')) | undefined> {
  return importOptional('@marmeon/mail', async () => ({
    ...(await import('@marmeon/mail')),
    ...(await import('@marmeon/mail/testing')),
  }));
}

/** @marmeon/fetch is an optional peer: `undefined` only when it is not installed, any other load failure throws. */
async function importFetch(): Promise<(typeof import('@marmeon/fetch') & typeof import('@marmeon/fetch/testing')) | undefined> {
  return importOptional('@marmeon/fetch', async () => ({
    ...(await import('@marmeon/fetch')),
    ...(await import('@marmeon/fetch/testing')),
  }));
}

/** @marmeon/queue is an optional peer: `undefined` only when it is not installed, any other load failure throws. */
async function importQueue(): Promise<(typeof import('@marmeon/queue') & typeof import('@marmeon/queue/testing')) | undefined> {
  return importOptional('@marmeon/queue', async () => ({
    ...(await import('@marmeon/queue')),
    ...(await import('@marmeon/queue/testing')),
  }));
}

/** @marmeon/storage is an optional peer: `undefined` only when it is not installed, any other load failure throws. */
async function importStorage(): Promise<
  (typeof import('@marmeon/storage') & typeof import('@marmeon/storage/testing')) | undefined
> {
  return importOptional('@marmeon/storage', async () => ({
    ...(await import('@marmeon/storage')),
    ...(await import('@marmeon/storage/testing')),
  }));
}

/** @marmeon/notifications is an optional peer: `undefined` only when it is not installed, any other load failure throws. */
async function importNotifications(): Promise<
  (typeof import('@marmeon/notifications') & typeof import('@marmeon/notifications/testing')) | undefined
> {
  return importOptional('@marmeon/notifications', async () => ({
    ...(await import('@marmeon/notifications')),
    ...(await import('@marmeon/notifications/testing')),
  }));
}

/**
 * A fake that binds when the app has the service: `install` returns the fake it bound, or `undefined` when the app does not
 * register the service. `'real'` skips the load; any other value of the option means fake.
 */
function optionalFake<M, F>(spec: {
  option: FakeName;
  missing: string;
  load: () => Promise<M | undefined>;
  install: (module: M, container: Container) => F | undefined;
}): FakeAdapter<F> {
  return {
    async load(options) {
      const module = options[spec.option] === 'real' ? undefined : await spec.load();
      let fake: F | undefined;

      return {
        install(container) {
          if (module) fake = spec.install(module, container);
        },
        settle() {
          return fake === undefined ? { absent: spec.missing } : { fake };
        },
      };
    },
  };
}

const mail = optionalFake({
  option: 'mail',
  missing: "app.mail needs @marmeon/mail in the app (and not createTestApp(…, { mail: 'real' })).",
  load: importMail,
  install: (module, container) => {
    if (!container.has(module.Mailer)) return undefined;
    const fake = new module.MailFake(container.make(module.MailConfig).from, container.make(Application));

    container.instance(module.Mailer, fake);

    return fake;
  },
});

const http = optionalFake({
  option: 'http',
  missing: "app.http needs @marmeon/fetch in the app (and not createTestApp(…, { http: 'real' })).",
  load: importFetch,
  install: (module, container) => {
    if (!container.has(module.HttpClient)) return undefined;
    const fake = new module.HttpClientFake(container.make(module.FetchConfig).allowedAddresses);

    container.instance(module.HttpClient, fake);

    return fake;
  },
});

const chat = optionalFake({
  option: 'chat',
  missing: "app.chat needs @marmeon/chat-notifications in the app (and not createTestApp(…, { chat: 'real' })).",
  load: () => importChat(),
  install: (module, container) => {
    if (!container.has(module.ChatNotifier)) return undefined;
    const fake = new module.ChatFake(container);

    container.instance(module.ChatNotifier, fake);

    return fake;
  },
});

const queue = optionalFake({
  option: 'queue',
  missing: "app.queue needs @marmeon/queue in the app (and not createTestApp(…, { queue: 'real' })).",
  load: importQueue,
  install: (module, container) => {
    if (!container.has(module.Queue)) return undefined;
    const fake = new module.QueueFake(container);

    container.instance(module.Queue, fake);

    return fake;
  },
});

const notifications = optionalFake({
  option: 'notifications',
  missing: "app.notifications needs @marmeon/notifications in the app (and not createTestApp(…, { notifications: 'real' })).",
  load: importNotifications,
  install: (module, container) => {
    if (!container.has(module.Notifications)) return undefined;
    const fake = new module.NotificationFake(container);

    container.instance(module.Notifications, fake);

    return fake;
  },
});

const storage = optionalFake({
  option: 'storage',
  missing: "app.storage needs @marmeon/storage in the app (and not createTestApp(…, { storage: 'real' })).",
  load: importStorage,
  install: (module, container) => {
    if (!container.has(module.Storage)) return undefined;
    const fake = new module.StorageFake(container);

    container.instance(module.Storage, fake);

    return fake;
  },
});

/**
 * Search has rules of its own: an option that is checked before the load, a missing provider, `SEARCH_DRIVER=database` (the
 * test's database is searched with the real driver unless `search: 'fake'`), and a driver the test's override binds itself.
 */
const search: FakeAdapter<SearchFake> = {
  async load(options) {
    if (options.search !== undefined && options.search !== 'fake' && options.search !== 'real')
      throw new Error(`createTestApp(…, { search }) takes 'fake' or 'real', not ${JSON.stringify(options.search)}.`);
    const module = options.search === 'real' ? undefined : await importSearch();
    let fake: SearchFake | undefined;
    // Why app.search has no fake, by cause; set where the choice is made.
    // With the package missing the getter says it is needed.
    let absent =
      options.search === 'real'
        ? "app.search has no fake: the test chose createTestApp(…, { search: 'real' }), so the configured search driver is used."
        : 'app.search needs @marmeon/search, which the app does not have: install it with marmeon add search.';

    return {
      install(container) {
        // The database driver searches the test database, which the test has already; every other driver would reach a service.
        if (module && !container.has(module.SearchDriver)) {
          absent =
            'app.search needs the provider of @marmeon/search, which the app does not register: marmeon add search (or add SearchServiceProvider to its providers).';
        } else if (module && (options.search === 'fake' || container.make(module.SearchConfig).driver !== 'database')) {
          fake = new module.SearchFake();
          container.instance(module.SearchDriver, fake);
        } else if (module) {
          absent =
            "app.search has no fake: with SEARCH_DRIVER=database the test searches its own database with the real driver. For the fake: createTestApp(…, { search: 'fake' }).";
        }
      },
      settle(container) {
        if (fake === undefined || module === undefined) return { absent };

        // A test's own override of the driver wins: app.search must not answer for a fake that nothing writes to.
        return container.make(module.SearchDriver) === fake
          ? { fake }
          : { absent: "app.search has no fake: the test's override binds a SearchDriver of its own." };
      },
    };
  },
};

/** Loads the packages of the fakes the options ask for, one after the other in the order written here. @internal */
export async function loadFakes(options: Pick<TestAppOptions, FakeName>): Promise<FakeRuns> {
  return {
    mail: await mail.load(options),
    http: await http.load(options),
    chat: await chat.load(options),
    search: await search.load(options),
    queue: await queue.load(options),
    notifications: await notifications.load(options),
    storage: await storage.load(options),
  };
}

/** Binds each fake into the container. @internal */
export function installFakes(runs: FakeRuns, container: Container): void {
  for (const name of FAKE_NAMES) runs[name].install(container);
}

/** What each getter answers with once the app is built. @internal */
export function settleFakes(runs: FakeRuns, container: Container): FakeSlots {
  return {
    mail: runs.mail.settle(container),
    http: runs.http.settle(container),
    chat: runs.chat.settle(container),
    search: runs.search.settle(container),
    queue: runs.queue.settle(container),
    notifications: runs.notifications.settle(container),
    storage: runs.storage.settle(container),
  };
}

/** The fake of a slot, or the error that says why there is none. @internal */
export function take<F>(slot: FakeSlot<F>): F {
  if (slot.absent !== undefined) throw new Error(slot.absent);

  return slot.fake;
}
