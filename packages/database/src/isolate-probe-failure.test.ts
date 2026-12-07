import type { CompiledQuery, DatabaseConnection, Driver } from 'kysely';
import { describe, expect, it } from 'vitest';
import { MarmeonDriver } from './driver.ts';

// A Postgres isolation whose question "is the transaction still ours?" fails: the rollback is sent anyway. That call throws, which keeps the caller's mark; a later rollback() reports the probe failure as ended.

function stub(probe: () => unknown, begin: () => unknown = () => ({ id: '7' })) {
  let destroyed = 0;
  const state = { beginFails: false };
  const sent: string[] = [];
  const released: DatabaseConnection[] = [];
  const connection = {
    executeQuery: async (query: CompiledQuery) => {
      sent.push(query.sql);
      if (query.sql.includes('txid_current_if_assigned')) return { rows: [await probe()] };
      if (query.sql.includes('txid_current()')) return { rows: [await begin()] };
      return { rows: [] };
    },
    streamQuery: async function* () {},
  } as unknown as DatabaseConnection;
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {
      if (state.beginFails) throw new Error('the begin failed');
      sent.push('begin');
    },
    commitTransaction: async () => void sent.push('commit'),
    rollbackTransaction: async () => void sent.push('rollback'),
    releaseConnection: async (each) => void released.push(each),
    destroy: async () => void (destroyed += 1),
  };
  return { marmeon: new MarmeonDriver(driver, { name: 'default', driver: 'pgsql', target: 'stub' }), sent, released, state, destroyed: () => destroyed };
}

const failing = () => {
  throw new Error('the probe failed');
};

describe('the rollback of an isolated Postgres connection whose probe fails', () => {
  it('sends the rollback, releases the connection, surfaces the error, and a later rollback() reports ended', async () => {
    const { marmeon, sent, released } = stub(failing);
    const isolation = await marmeon.isolate();
    await expect(isolation.rollback()).rejects.toThrow('the probe failed');
    expect(sent).toContain('rollback');
    expect(released).toHaveLength(1);
    expect(await isolation.rollback()).toEqual({ ended: true });
  });

  it('finds the same transaction open when the probe answers its id', async () => {
    const { marmeon } = stub(() => ({ id: '7' }));
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
  });

  it('finds a transaction ended when the probe answers no id', async () => {
    const { marmeon } = stub(() => ({ id: null }));
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: true });
  });

  it('sends the rollback on close too, surfaces the error, and a later rollback() reports ended', async () => {
    const { marmeon, sent, released, destroyed } = stub(failing);
    const isolation = await marmeon.isolate();
    await expect(marmeon.destroy()).rejects.toThrow('the probe failed');
    expect(sent).toContain('rollback');
    expect(released).toHaveLength(1);
    expect(destroyed()).toBe(1);
    expect(await isolation.rollback()).toEqual({ ended: true });
  });
});

describe('an isolation of a Postgres connection that cannot begin', () => {
  it('refuses when the connection does not answer the id of its transaction: rollback sent, connection released, nothing pinned', async () => {
    let answer: unknown = () => ({});
    const { marmeon, sent, released } = stub(() => ({ id: '7' }), () => (typeof answer === 'function' ? answer() : answer));
    await expect(marmeon.isolate()).rejects.toThrow('did not answer which transaction');
    expect(sent).toContain('rollback');
    expect(released).toHaveLength(1);
    answer = { id: '7' };
    await (await marmeon.isolate()).rollback();
    expect(released).toHaveLength(2);
  });

  it('refuses when the begin itself fails: the error surfaces, the connection is released, and a second isolate() works', async () => {
    const { marmeon, released, state } = stub(() => ({ id: '7' }));
    state.beginFails = true;
    await expect(marmeon.isolate()).rejects.toThrow('the begin failed');
    expect(released).toHaveLength(1);
    state.beginFails = false;
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
  });

  it('refuses when the id select fails: the error surfaces and nothing stays pinned', async () => {
    let fails = true;
    const { marmeon, sent, released } = stub(() => ({ id: '7' }), () => {
      if (fails) throw new Error('the select failed');
      return { id: '7' };
    });
    await expect(marmeon.isolate()).rejects.toThrow('the select failed');
    expect(sent).toContain('rollback');
    expect(released).toHaveLength(1);
    fails = false;
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
  });
});
