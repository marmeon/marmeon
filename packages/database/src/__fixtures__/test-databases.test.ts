import { hostname } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { abandonedDatabases, alive, hostIdentity, ownDatabases, runTag } from './test-databases.ts';

describe('the tag of a run', () => {
  it('is six hex digits of the host, a p and the process id, in at most 14 characters', () => {
    expect(runTag('a-host', 4_194_304)).toMatch(/^[0-9a-f]{6}p4194304$/);
    expect(runTag('a-host', 4_194_304).length).toBeLessThanOrEqual(14);
  });

  it('differs between two processes of one host and between two hosts', () => {
    expect(runTag('a-host', 100)).not.toBe(runTag('a-host', 200));
    expect(runTag('a-host', 100)).not.toBe(runTag('b-host', 100));
  });

  it('names the pid namespace where there is one, so two namespaces on one host name get two tags', () => {
    const tag = (namespace: string) =>
      runTag(
        hostIdentity(() => namespace),
        100,
      );

    expect(tag('pid:[4026531836]')).not.toBe(tag('pid:[4026532201]'));
    expect(hostIdentity(() => 'pid:[4026531836]')).toBe(`${hostname().split('.')[0]}|pid:[4026531836]`);
  });

  it('reads the host by its first label: the network changes the rest, another host differs', () => {
    const none = () => {
      throw new Error('no namespace');
    };

    expect(hostIdentity(none, 'a.fritz.box')).toBe(hostIdentity(none, 'a.local'));
    expect(runTag(hostIdentity(none, 'a.fritz.box'), 100)).toBe(runTag(hostIdentity(none, 'a.local'), 100));
    expect(hostIdentity(none, 'a')).not.toBe(hostIdentity(none, 'b'));
  });

  it('falls back to the host name alone where the system has no pid namespace to read', () => {
    const missing = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    expect(hostIdentity(missing)).toBe(`${hostname().split('.')[0]}|`);
  });
});

describe('whether a process still runs', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says yes for this process and no for one that is gone', () => {
    expect(alive(process.pid)).toBe(true);
    expect(alive(8_000_000)).toBe(false);
  });

  it('says yes for any answer but ESRCH, so an unknown state keeps the databases', () => {
    expect(alive(2_147_483_648)).toBe(true);
    for (const code of ['EPERM', 'EINVAL']) {
      vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      expect(alive(4242)).toBe(true);
    }
  });
});

describe('the teardown of the test databases', () => {
  it('drops the databases of its own run and leaves another run of the same host and checkout alone', () => {
    const mine = ['marmeon_test_3fa9c1p100_0123456789ab', 'marmeon_cache_3fa9c1p100_0123456789ab'];
    const theirs = ['marmeon_test_3fa9c1p200_0123456789ab', 'marmeon_queue_3fa9c1p200_0123456789ab'];

    expect(ownDatabases([...mine, ...theirs, 'marmeon', 'postgres'], 'marmeon', '3fa9c1p100')).toEqual(mine);
    expect(ownDatabases([...mine, ...theirs], 'marmeon', '3fa9c1p200')).toEqual(theirs);
  });

  it('drops every kind of fixture database and a worker’s, not only a fixed list', () => {
    const tag = '3fa9c1p100';
    const mine = [
      `marmeon_search_${tag}_ab`,
      `marmeon_live_${tag}_ab`,
      `marmeon_oauth_confirm_${tag}_ab`,
      `marmeon_test_${tag}_k3j2h_1_0`,
    ];

    expect(ownDatabases(mine, 'marmeon', tag)).toEqual(mine);
  });

  it('leaves the configured database, the system databases and a tag that only starts alike alone', () => {
    expect(ownDatabases(['marmeon', 'postgres', 'marmeon_test_3fa9c1p4821_x'], 'marmeon', '3fa9c1p482')).toEqual([]);
    expect(ownDatabases(['p482_', 'marmeon_test_p482'], 'p482_', 'p482')).toEqual([]);
  });

  it('never selects the configured database, even when its name looks like a tag', () => {
    expect(ownDatabases(['x_3fa9c1p100_y'], 'x_3fa9c1p100_y', '3fa9c1p100')).toEqual([]);
  });

  it('leaves a database that does not start with the configured name alone, whatever it contains', () => {
    expect(ownDatabases(['anything_3fa9c1p100_x'], 'marmeon', '3fa9c1p100')).toEqual([]);
  });
});

describe('the sweep of abandoned runs', () => {
  const host = '3fa9c1';
  const isAlive = (pid: number) => pid === 200 || pid === 300;
  const sweep = (databases: string[]) => abandonedDatabases(databases, 'marmeon', host, isAlive, 300);

  it('drops the databases of a dead run of its host', () => {
    expect(sweep(['marmeon_test_3fa9c1p100_x', 'marmeon_queue_3fa9c1p101_y'])).toEqual([
      'marmeon_test_3fa9c1p100_x',
      'marmeon_queue_3fa9c1p101_y',
    ]);
  });

  it('keeps a live run and a pid the system reports as someone else’s but alive', () => {
    expect(sweep(['marmeon_test_3fa9c1p200_x'])).toEqual([]);
    expect(abandonedDatabases(['marmeon_test_3fa9c1p555_x'], 'marmeon', host, () => true)).toEqual([]);
  });

  it('keeps its own process even when the liveness check calls it gone', () => {
    expect(abandonedDatabases(['marmeon_test_3fa9c1p300_x'], 'marmeon', host, () => false, 300)).toEqual([]);
    expect(abandonedDatabases(['marmeon_test_3fa9c1p301_x'], 'marmeon', host, () => false, 300)).toEqual([
      'marmeon_test_3fa9c1p301_x',
    ]);
  });

  it('keeps whatever it cannot tell: another host, the older tag format, no tag, the configured database', () => {
    expect(
      sweep([
        'marmeon_test_bbbbbbp100_x',
        'marmeon_test_3fa9c1aa_x',
        'marmeon_test_untagged_x',
        'marmeon_test_3fa9c1p0_x',
        'marmeon',
        'postgres',
      ]),
    ).toEqual([]);
  });

  it('never selects the configured database, even when its name looks like a tag', () => {
    expect(abandonedDatabases(['x_3fa9c1p100_y'], 'x_3fa9c1p100_y', host, () => false)).toEqual([]);
  });

  it('keeps a database that does not start with the configured name, and a pid longer than seven digits', () => {
    expect(sweep(['shop_3fa9c1p99999_data', 'marmeon_3fa9c1p12345678_x', 'handmade_3fa9c1p9999999999_keep'])).toEqual([]);
  });
});
