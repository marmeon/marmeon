import { AesGcmEncrypter } from '@marmeon/encryption';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeKinds, storeUnderTest, type StoreUnderTest } from './__fixtures__/stores.ts';
import { EncryptedSessionCodec, plainSessionCodec, type SessionCodec } from './codec.ts';
import type { SessionConfig } from './config.ts';
import { openPayload, sealPayload } from './format.ts';
import { Session, type SessionLease } from './session.ts';
import { createSessionId, sessionKey, type SessionStore } from './store.ts';
import { wrapped } from './test-helpers/wrapped-store.ts';

const CONFIG = { lifetimeMinutes: 1 } as SessionConfig;
const FLOW = { state: 'the-flow' };
/** A session of a format newer than this version reads. */
const FOREIGN = JSON.stringify({ _v: 99 });

/** A session as the store keeps it before the requests of a test load it: the value to claim, and one it must leave alone. */
async function seeded(store: SessionStore, codec: SessionCodec = plainSessionCodec, extra: Record<string, unknown> = {}) {
  const id = createSessionId();
  const key = sessionKey(id);
  const sealed = await codec.seal(sealPayload({ flow: FLOW, kept: 'yes', ...extra }), key);
  const userId = typeof extra['_auth_id'] === 'string' ? extra['_auth_id'] : null;

  await store.write(key, sealed, { expectedVersion: undefined, lifetimeSeconds: 60, userId });

  return { id, key };
}

/** One request's session, loaded. */
async function load(
  store: SessionStore,
  id: string,
  codec: SessionCodec = plainSessionCodec,
  lease?: SessionLease,
  config = CONFIG,
) {
  const session = new Session(store, config, codec);

  if (lease) session.holdLease(lease);
  await session.start(id);

  return session;
}

/** The data the store holds under `key`, undefined when it holds nothing. */
async function storedData(store: SessionStore, key: string) {
  const stored = await store.read(key);
  const payload = stored && openPayload(stored.data);

  return payload?.kind === 'ok' ? payload.data : undefined;
}

// Who is handed a value, on every store (MySQL runs with MARMEON_TEST_MYSQL_URL, `pnpm test:mysql`).
describe.each(storeKinds)('session.claim() on the %s store', (kind) => {
  // Each case opens a store (a database for SQLite, Postgres and MySQL).
  vi.setConfig({ testTimeout: 30_000 });
  let current: StoreUnderTest;
  let store: SessionStore;

  beforeEach(async () => {
    current = await storeUnderTest(kind);
    store = current.store;
  });

  afterEach(async () => {
    await current.close();
  });

  it('hands the value to one of ten requests that all loaded it', async () => {
    const { id } = await seeded(store);
    const sessions = await Promise.all(Array.from({ length: 10 }, () => load(store, id)));
    const claims = await Promise.all(sessions.map((session) => session.claim('flow')));

    expect(claims.filter(({ outcome }) => outcome === 'claimed')).toEqual([{ outcome: 'claimed', value: FLOW }]);
    expect(claims.filter(({ outcome }) => outcome === 'none')).toHaveLength(9);
  });

  it('has taken the value out of the store before it hands it out', async () => {
    const { id, key } = await seeded(store);
    const session = await load(store, id);

    expect(await session.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    expect(await storedData(store, key)).toEqual({ kept: 'yes' });
    expect(session.has('flow')).toBe(false);
  });

  it('a request that loaded the value before the claim and saves after it does not bring it back', async () => {
    const { id, key } = await seeded(store);
    const claimer = await load(store, id);
    const late = await load(store, id);

    late.put('other', 1);
    await claimer.claim('flow');
    await late.settle();

    expect(await storedData(store, key)).toEqual({ kept: 'yes', other: 1 });
  });

  it('keeps a change another request saved meanwhile, and what this request changed', async () => {
    const { id, key } = await seeded(store);
    const claimer = await load(store, id);
    const other = await load(store, id);

    other.put('theirs', 2);
    other.queueFlash({ id: 'their-message', key: 'notice', data: 'theirs' });
    await other.settle();
    claimer.put('mine', 1);
    claimer.queueFlash({ id: 'my-message', key: 'notice', data: 'mine' });

    expect(await claimer.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    // Merged by settle(), not before.
    expect(claimer.get('theirs')).toBeUndefined();
    await claimer.settle();

    const data = await storedData(store, key);

    expect(data).toMatchObject({ kept: 'yes', theirs: 2, mine: 1 });
    expect(data).not.toHaveProperty('flow');
    expect((data!['_flash_messages'] as { id: string }[]).map((message) => message.id)).toEqual(['their-message', 'my-message']);
  });

  it.each(['claimed', 'none'] as const)(
    'leaves the flash data another request saved meanwhile to the next page (%s)',
    async (outcome) => {
      const { id } = await seeded(store);
      const claimer = await load(store, id);
      const other = await load(store, id);

      if (outcome === 'none') other.put('flow', { state: 'a-new-flow' });
      other.queueFlash({ id: 'their-message', key: 'notice', data: 'theirs' });
      other.flashInput({ name: 'Ada' });
      await other.settle();

      expect((await claimer.claim('flow')).outcome).toBe(outcome);
      await claimer.settle();

      const next = await load(store, id);

      expect(next.old()).toEqual({ name: 'Ada' });
      expect(next.takeFlash().map((message) => message.id)).toEqual(['their-message']);
    },
  );

  it('saves an object the route got before a claim that lost a race and changed after it', async () => {
    const { id, key } = await seeded(store, plainSessionCodec, { cart: { items: [] } });
    const claimer = await load(store, id);
    const other = await load(store, id);
    const cart = claimer.get('cart') as { items: string[] };

    other.put('theirs', 2);
    await other.settle();

    expect(await claimer.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    cart.items.push('book');
    await claimer.settle();
    expect(await storedData(store, key)).toEqual({ cart: { items: ['book'] }, kept: 'yes', theirs: 2 });
  });

  it('keeps a new value another request stores under the key after the claim', async () => {
    const { id, key } = await seeded(store);
    const claimer = await load(store, id);

    claimer.put('mine', 1);
    await claimer.claim('flow');

    const other = await load(store, id);

    other.put('flow', { state: 'new' });
    await other.settle();
    await claimer.settle();

    expect(await storedData(store, key)).toEqual({ kept: 'yes', mine: 1, flow: { state: 'new' } });
  });

  it('is unwritable once the session is settled', async () => {
    const { id } = await seeded(store);
    const session = await load(store, id);

    session.put('own', 'value');
    await session.settle();

    expect(await session.claim('own')).toEqual({ outcome: 'unwritable' });
  });

  it('is unwritable while the session is being settled', async () => {
    const { id } = await seeded(store);
    const session = await load(store, id);

    session.put('own', 'value');
    const settling = session.settle();

    expect(await session.claim('own')).toEqual({ outcome: 'unwritable' });
    await settling;
  });

  it('two claims of a value this request put itself: one value', async () => {
    const { id } = await seeded(store);
    const session = await load(store, id);

    session.put('own', 'value');

    expect(await Promise.all([session.claim('own'), session.claim('own')])).toEqual([
      { outcome: 'claimed', value: 'value' },
      { outcome: 'none' },
    ]);
  });

  it('hands out a value this request put itself although another request saved meanwhile', async () => {
    const { id } = await seeded(store);
    const session = await load(store, id);
    const other = await load(store, id);

    session.put('own', 'value');
    other.put('theirs', 2);
    await other.settle();

    expect(await session.claim('own')).toEqual({ outcome: 'claimed', value: 'value' });
  });

  it('a claim that lost leaves the new value another request stored', async () => {
    const { id, key } = await seeded(store);
    const loser = await load(store, id);
    const other = await load(store, id);

    other.put('flow', { state: 'a-new-flow' });
    await other.settle();

    expect(await loser.claim('flow')).toEqual({ outcome: 'none' });
    await loser.settle();
    expect(await storedData(store, key)).toEqual({ flow: { state: 'a-new-flow' }, kept: 'yes' });
  });

  it('gives nothing for a session that was destroyed meanwhile', async () => {
    const { id, key } = await seeded(store);
    const session = await load(store, id);

    await store.destroy(key);

    expect(await session.claim('flow')).toEqual({ outcome: 'none' });
    expect((await session.settle()).outcome).toBe('not-written');
    expect(await store.read(key)).toBeUndefined();
  });

  it('claims from the old id after regenerate() in the same request', async () => {
    const { id, key } = await seeded(store);
    const rotating = await load(store, id);
    const other = await load(store, id);

    rotating.regenerate();

    expect(await rotating.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    expect(await other.claim('flow')).toEqual({ outcome: 'none' });
    await rotating.settle();
    expect(await store.read(key)).toBeUndefined();
    expect(await storedData(store, sessionKey(rotating.id))).toEqual({ kept: 'yes', _token: expect.any(String) });
  });

  it('merges nothing another request added into a session with a new id', async () => {
    const { id } = await seeded(store);
    const rotating = await load(store, id);
    const other = await load(store, id);

    other.put('theirs', 2);
    await other.settle();
    rotating.regenerate();

    expect(await rotating.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    await rotating.settle();
    expect(await storedData(store, sessionKey(rotating.id))).toEqual({ kept: 'yes', _token: expect.any(String) });
  });

  it('gives nothing to a request that may not write, and leaves the value', async () => {
    const { id, key } = await seeded(store);
    const session = await load(store, id);

    session.lock(() => false);

    expect(await session.claim('flow')).toEqual({ outcome: 'none' });
    expect(session.get('flow')).toEqual(FLOW);
    expect(await storedData(store, key)).toEqual({ flow: FLOW, kept: 'yes' });
  });

  it('two claims in one request: one value', async () => {
    const { id } = await seeded(store);
    const session = await load(store, id);

    expect(await Promise.all([session.claim('flow'), session.claim('flow')])).toEqual([
      { outcome: 'claimed', value: FLOW },
      { outcome: 'none' },
    ]);
  });

  it('hands out a value this request put itself, which no other request saw', async () => {
    const { id, key } = await seeded(store);
    const session = await load(store, id);

    session.put('own', 'value');

    expect(await session.claim('own')).toEqual({ outcome: 'claimed', value: 'value' });
    expect(await storedData(store, key)).toEqual({ flow: FLOW, kept: 'yes' });
  });
});

describe('session.claim() on a store that fails or does not let it write', () => {
  let current: StoreUnderTest;

  beforeEach(async () => {
    current = await storeUnderTest('memory');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await current.close();
  });

  /** A request whose claim failed — its write threw, or met a conflict in every round; its later writes go through. */
  async function failedClaim(failure: 'throws' | 'unwritable') {
    const { id, key } = await seeded(current.store);
    let failing = true;
    const flaky = wrapped(current.store, {
      write: async (...args) => {
        if (!failing) return current.store.write(...args);
        if (failure === 'throws') throw new Error('store down');

        return 'conflict';
      },
    });
    const session = await load(flaky, id);

    // No pauses between the rounds: the 64 of them take no time.
    vi.spyOn(Math, 'random').mockReturnValue(0);
    if (failure === 'throws') await expect(session.claim('flow')).rejects.toThrow('store down');
    else expect(await session.claim('flow')).toEqual({ outcome: 'unwritable' });
    failing = false;

    return { id, key, session };
  }

  it.each(['throws', 'unwritable'] as const)(
    'keeps a new value another request stores after a claim that failed (%s)',
    async (failure) => {
      const { id, key, session } = await failedClaim(failure);
      const other = await load(current.store, id);

      other.put('flow', { state: 'new' });
      await other.settle();
      session.put('mine', 1);
      await session.settle();

      expect(await storedData(current.store, key)).toEqual({ kept: 'yes', mine: 1, flow: { state: 'new' } });
    },
  );

  it.each(['throws', 'unwritable'] as const)(
    'removes the value at settle() after a claim that failed (%s) with no other write: nobody is handed it',
    async (failure) => {
      const { id, key, session } = await failedClaim(failure);

      await session.settle();

      expect(await storedData(current.store, key)).toEqual({ kept: 'yes' });
      expect(await (await load(current.store, id)).claim('flow')).toEqual({ outcome: 'none' });
    },
  );

  it.each(['throws', 'unwritable'] as const)(
    'leaves the value stored after a claim that failed (%s) when another request saved something else: a later one can claim it',
    async (failure) => {
      const { id, key, session } = await failedClaim(failure);
      const other = await load(current.store, id);

      other.put('theirs', 2);
      await other.settle();
      session.put('mine', 1);
      await session.settle();

      expect(await storedData(current.store, key)).toEqual({ flow: FLOW, kept: 'yes', mine: 1, theirs: 2 });
      expect(await (await load(current.store, id)).claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });
    },
  );

  it("throws the store's error and hands out nothing", async () => {
    const { id } = await seeded(current.store);
    const down = wrapped(current.store, { write: () => Promise.reject(new Error('store down')) });
    const session = await load(down, id);

    await expect(session.claim('flow')).rejects.toThrow('store down');
    expect(session.has('flow')).toBe(false);
  });

  it('is unwritable when other requests keep writing the session', async () => {
    const { id, key } = await seeded(current.store);
    const busy = wrapped(current.store, { write: async () => 'conflict' });
    const session = await load(busy, id, plainSessionCodec, { held: () => true, confirm: async () => true });

    expect(await session.claim('flow')).toEqual({ outcome: 'unwritable' });
    expect(await storedData(current.store, key)).toEqual({ flow: FLOW, kept: 'yes' });
  });

  it('is unwritable when the session was rewritten in a newer format', async () => {
    const { id, key } = await seeded(current.store);
    const session = await load(current.store, id);

    await current.store.write(key, FOREIGN, { expectedVersion: 1, lifetimeSeconds: 60 });

    expect(await session.claim('flow')).toEqual({ outcome: 'unwritable' });
    expect((await current.store.read(key))!.data).toBe(FOREIGN);
  });

  it('confirms the block() lock before every round', async () => {
    const { id } = await seeded(current.store);
    let writes = 0;
    let confirms = 0;
    const busy = wrapped(current.store, {
      write: async () => {
        writes++;

        return 'conflict';
      },
    });
    const session = await load(busy, id, plainSessionCodec, { held: () => true, confirm: async () => ++confirms === 1 });

    await expect(session.claim('flow')).rejects.toThrow('lost its Route.block() lock');
    expect(writes).toBe(1);
  });

  it("writes the session's configured lifetime", async () => {
    const { id } = await seeded(current.store);
    const lifetimes: number[] = [];
    const watched = wrapped(current.store, {
      write: (key, data, options) => {
        lifetimes.push(options.lifetimeSeconds);

        return current.store.write(key, data, options);
      },
    });
    const session = await load(watched, id, plainSessionCodec, undefined, { lifetimeMinutes: 7 } as SessionConfig);

    await session.claim('flow');

    expect(lifetimes).toEqual([420]);
  });

  it('gives nothing when the session is destroyed between a lost race and the read after it', async () => {
    const { id } = await seeded(current.store);
    const ended = wrapped(current.store, {
      write: async (key) => {
        await current.store.destroy(key);

        return 'conflict';
      },
    });
    const session = await load(ended, id);

    expect(await session.claim('flow')).toEqual({ outcome: 'none' });
  });

  it('writes nothing once the block() lock is lost', async () => {
    const { id } = await seeded(current.store);
    let writes = 0;
    const counted = wrapped(current.store, {
      write: (...args) => {
        writes++;

        return current.store.write(...args);
      },
    });
    const session = await load(counted, id, plainSessionCodec, { held: () => true, confirm: async () => false });

    await expect(session.claim('flow')).rejects.toThrow('lost its Route.block() lock');
    expect(writes).toBe(0);
  });
});

describe('session.claim() of a signed-in user', () => {
  let current: StoreUnderTest;

  beforeEach(async () => {
    current = await storeUnderTest('sqlite');
  });

  afterEach(async () => {
    await current.close();
  });

  it('keeps the user id of the stored session', async () => {
    const { id } = await seeded(current.store, plainSessionCodec, { _auth_id: '7' });
    const session = await load(current.store, id);

    expect((await session.claim('flow')).outcome).toBe('claimed');
    expect(await current.store.destroyUser!('7')).toBe(1);
  });
});

describe('session.claim() with encrypted sessions', () => {
  let current: StoreUnderTest;

  beforeEach(async () => {
    current = await storeUnderTest('memory');
  });

  afterEach(async () => {
    await current.close();
  });

  it('leaves a session that still opens', async () => {
    const codec = new EncryptedSessionCodec(new AesGcmEncrypter(crypto.getRandomValues(new Uint8Array(32))));
    const { id } = await seeded(current.store, codec);
    const session = await load(current.store, id, codec);

    expect(await session.claim('flow')).toEqual({ outcome: 'claimed', value: FLOW });

    const next = await load(current.store, id, codec);

    expect(next.all()).toEqual({ kept: 'yes' });
  });
});
