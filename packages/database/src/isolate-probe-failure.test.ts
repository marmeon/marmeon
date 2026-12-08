import type { CompiledQuery, DatabaseConnection, Driver } from 'kysely';
import { describe, expect, it } from 'vitest';
import { MarmeonDriver } from './driver.ts';

// An isolation on Postgres or SQLite asks `rollback to savepoint` of its own savepoint. A refusal, whatever its reason, counts as ended: the final rollback
// still goes out, and neither it nor the report throws. A savepoint that cannot be made refuses the isolation.

const SAVEPOINT = 'savepoint marmeon_isolation';
const ROLLBACK_TO = 'rollback to savepoint marmeon_isolation';

function stub(driver: 'pgsql' | 'sqlite' = 'pgsql') {
  let destroyed = 0;
  const state = {
    open: true,
    beginFails: false,
    savepointFails: false,
    checkFails: false,
    rollbackFails: undefined as Error | undefined,
  };
  const sent: string[] = [];
  const released: DatabaseConnection[] = [];
  const connection = {
    executeQuery: async (query: CompiledQuery) => {
      sent.push(query.sql);
      if (query.sql === SAVEPOINT && state.savepointFails) throw new Error('the savepoint failed');
      if (query.sql === ROLLBACK_TO && state.checkFails) throw new Error('no such savepoint');

      return { rows: [] };
    },
    streamQuery: async function* () {},
  } as unknown as DatabaseConnection;
  const inner: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {
      if (state.beginFails) throw new Error('the begin failed');
      sent.push('begin');
    },
    commitTransaction: async () => void sent.push('commit'),
    rollbackTransaction: async () => {
      sent.push('rollback');
      if (state.rollbackFails) throw state.rollbackFails;
    },
    releaseConnection: async (each) => void released.push(each),
    destroy: async () => void (destroyed += 1),
  };

  return {
    marmeon: new MarmeonDriver(
      inner,
      { name: 'default', driver, target: 'stub' },
      driver === 'sqlite' ? { transactionOpen: () => state.open } : {},
    ),
    sent,
    released,
    state,
    destroyed: () => destroyed,
  };
}

describe.each(['pgsql', 'sqlite'] as const)('the rollback of an isolated %s connection', (driver) => {
  it('finds its savepoint and reports not ended', async () => {
    const { marmeon, sent } = stub(driver);

    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
    expect(sent).toEqual(['begin', SAVEPOINT, ROLLBACK_TO, 'rollback']);
  });

  it('reports ended without throwing when the savepoint is gone, and still sends the final rollback and releases', async () => {
    const { marmeon, sent, released, state } = stub(driver);
    const isolation = await marmeon.isolate();

    state.checkFails = true;
    expect(await isolation.rollback()).toEqual({ ended: true });
    expect(sent.at(-1)).toBe('rollback');
    expect(released).toHaveLength(1);
  });

  it(
    driver === 'sqlite'
      ? 'skips the final rollback when the check found the transaction ended and none is open'
      : 'still sends the final rollback after an ended check',
    async () => {
      const { marmeon, sent, state, released } = stub(driver);
      const isolation = await marmeon.isolate();

      state.checkFails = true;
      state.open = false;
      expect(await isolation.rollback()).toEqual({ ended: true });
      expect(sent.includes('rollback')).toBe(driver !== 'sqlite');
      expect(released).toHaveLength(1);
    },
  );

  it('surfaces a failing final rollback after an ended check while a transaction is open', async () => {
    const { marmeon, state, released } = stub(driver);
    const isolation = await marmeon.isolate();

    state.checkFails = true;
    state.rollbackFails = new Error('the connection is gone');
    await expect(isolation.rollback()).rejects.toThrow('the connection is gone');
    expect(released).toHaveLength(1);
  });

  it('surfaces a failing final rollback when the check found the transaction open', async () => {
    const { marmeon, state } = stub(driver);
    const isolation = await marmeon.isolate();

    state.rollbackFails = new Error('the connection is gone');
    await expect(isolation.rollback()).rejects.toThrow('the connection is gone');
  });

  it('on close skips the rollback of an ended transaction when none is open (SQLite), and still destroys', async () => {
    const { marmeon, sent, state, destroyed } = stub(driver);
    const isolation = await marmeon.isolate();

    state.checkFails = true;
    state.open = false;
    await marmeon.destroy();
    expect(sent.includes('rollback')).toBe(driver !== 'sqlite');
    expect(destroyed()).toBe(1);
    expect(await isolation.rollback()).toEqual({ ended: true });
  });

  it('on close surfaces a failing final rollback while a transaction is open: the connection is released, the pool is not destroyed, a later rollback() reports ended', async () => {
    const { marmeon, state, released, destroyed } = stub(driver);
    const isolation = await marmeon.isolate();

    state.checkFails = true;
    state.rollbackFails = new Error('the connection is gone');
    await expect(marmeon.destroy()).rejects.toThrow('the connection is gone');
    expect(released).toHaveLength(1);
    expect(destroyed()).toBe(0);
    expect(await isolation.rollback()).toEqual({ ended: true });
  });

  it('refuses a savepoint of the name the isolation keeps for itself', async () => {
    const { marmeon, sent } = stub(driver);

    await marmeon.isolate();
    const connection = await marmeon.acquireConnection();

    for (const name of ['marmeon_isolation', 'MARMEON_ISOLATION']) {
      await expect(marmeon.savepoint(connection, name, (each) => ({ sql: `savepoint ${each}` }) as never)).rejects.toThrow(
        'keeps for itself',
      );
    }

    expect(sent.filter((text) => text === 'savepoint marmeon_isolation')).toHaveLength(1);
  });

  it('on close sends the check and the rollback, releases and destroys; a later rollback() reports ended', async () => {
    const { marmeon, sent, released, state, destroyed } = stub(driver);
    const isolation = await marmeon.isolate();

    state.checkFails = true;
    await marmeon.destroy();
    expect(sent.slice(-2)).toEqual([ROLLBACK_TO, 'rollback']);
    expect(released).toHaveLength(1);
    expect(destroyed()).toBe(1);
    expect(await isolation.rollback()).toEqual({ ended: true });
  });

  it('on close reports not ended when the savepoint is found', async () => {
    const { marmeon } = stub(driver);
    const isolation = await marmeon.isolate();

    await marmeon.destroy();
    expect(await isolation.rollback()).toEqual({ ended: false });
  });

  it('refuses when the begin fails: the error surfaces, the connection is released, and a second isolate() works', async () => {
    const { marmeon, released, state } = stub(driver);

    state.beginFails = true;
    await expect(marmeon.isolate()).rejects.toThrow('the begin failed');
    expect(released).toHaveLength(1);
    state.beginFails = false;
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
  });

  it('refuses when the savepoint fails: rollback sent, connection released, nothing pinned', async () => {
    const { marmeon, sent, released, state } = stub(driver);

    state.savepointFails = true;
    await expect(marmeon.isolate()).rejects.toThrow('the savepoint failed');
    expect(sent).toContain('rollback');
    expect(released).toHaveLength(1);
    state.savepointFails = false;
    expect(await (await marmeon.isolate()).rollback()).toEqual({ ended: false });
  });
});
