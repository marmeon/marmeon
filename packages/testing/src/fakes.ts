import { Application, type Container, type Key } from '@marmeon/core';
import { describeKey } from '@marmeon/core/internal';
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

/** A key the fake depends on, and the binding mark it had when the fake was bound. */
type Mark = readonly [Key, object | undefined];

/** What `app.<name>` answers with: the fake and the bindings it stands for, or the message of the getter. @internal */
export type FakeSlot<F> =
  | { readonly fake: F; readonly marks: readonly Mark[]; readonly absent?: undefined }
  | { readonly fake?: undefined; readonly marks?: undefined; readonly absent: string };

/** The slot of a fake that was just bound: it stands for the current binding of each of `keys`. @internal */
export function boundFake<F>(fake: F, container: Container, keys: readonly Key[]): FakeSlot<F> {
  return { fake, marks: keys.map((key): Mark => [key, container.bindingMark(key)]) };
}

/** One fake of one `createTestApp()` call: bound while the container is built, final once that is done. */
interface FakeRun<F> {
  install(container: Container): void;
  slot(): FakeSlot<F>;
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
  /** The keys the fake stands for: the test binding one of them itself leaves the fake without a user. */
  keys: (module: M) => readonly Key[];
  install: (module: M, container: Container) => F | undefined;
}): FakeAdapter<F> {
  return {
    async load(options) {
      const module = options[spec.option] === 'real' ? undefined : await spec.load();
      let slot: FakeSlot<F> = { absent: spec.missing };

      return {
        install(container) {
          const fake = module ? spec.install(module, container) : undefined;

          if (module && fake !== undefined) slot = boundFake(fake, container, spec.keys(module));
        },
        slot: () => slot,
      };
    },
  };
}

const mail = optionalFake({
  option: 'mail',
  missing: "app.mail needs @marmeon/mail in the app (and not createTestApp(…, { mail: 'real' })).",
  load: importMail,
  keys: (module) => [module.Mailer],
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
  keys: (module) => [module.HttpClient],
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
  keys: (module) => [module.ChatNotifier],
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
  keys: (module) => [module.Queue],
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
  keys: (module) => [module.Notifications],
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
  keys: (module) => [module.Storage],
  install: (module, container) => {
    if (!container.has(module.Storage)) return undefined;
    const fake = new module.StorageFake(container);

    container.instance(module.Storage, fake);

    return fake;
  },
});

/**
 * Search has rules of its own: an option that is checked before the load, a missing provider, `SEARCH_DRIVER=database` (the
 * test's database is searched with the real driver unless `search: 'fake'`), and a driver the test's override binds itself (removing it stops the app from starting).
 */
const search: FakeAdapter<SearchFake> = {
  async load(options) {
    if (options.search !== undefined && options.search !== 'fake' && options.search !== 'real')
      throw new Error(`createTestApp(…, { search }) takes 'fake' or 'real', not ${JSON.stringify(options.search)}.`);
    const module = options.search === 'real' ? undefined : await importSearch();
    let fake: SearchFake | undefined;
    let slot: FakeSlot<SearchFake> | undefined;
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
          slot = boundFake(fake, container, [module.SearchDriver]);
        } else if (module) {
          absent =
            "app.search has no fake: with SEARCH_DRIVER=database the test searches its own database with the real driver. For the fake: createTestApp(…, { search: 'fake' }).";
        }
      },
      slot: () => slot ?? { absent },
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

/** What each getter answers with once the fakes are installed. @internal */
export function slotsOf(runs: FakeRuns): FakeSlots {
  return {
    mail: runs.mail.slot(),
    http: runs.http.slot(),
    chat: runs.chat.slot(),
    search: runs.search.slot(),
    queue: runs.queue.slot(),
    notifications: runs.notifications.slot(),
    storage: runs.storage.slot(),
  };
}

/**
 * The fake of a slot, or the error that says why there is none: no fake was installed, or the test bound its own service
 * under a key the fake stands for. Checked on every access; it builds nothing. `prefix` opens the message.
 * @internal
 */
export function take<F>(slot: FakeSlot<F>, container: Container, prefix: string): F {
  if (slot.absent !== undefined) throw new Error(slot.absent);
  for (const [key, mark] of slot.marks) {
    if (container.bindingMark(key) === mark) continue;
    if (!container.has(key)) throw new Error(`${prefix} ${describeKey(key)} is no longer bound (the test unbound it).`);
    throw new Error(`${prefix} the test bound its own ${describeKey(key)}.`);
  }

  return slot.fake;
}
