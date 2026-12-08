import { describe, expect, it, onTestFinished } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer, type AddressInfo, type Server } from 'node:net';
import { join } from 'node:path';
import {
  acquireSlot,
  askSlot,
  processWorkerLimit,
  setup,
  slotListener,
  slotSettings,
  type AcquireOptions,
  type Holder,
  type SlotAnswer,
  type SlotInfo,
} from './slots.ts';

/** `count` free ports, taken from the system by binding port 0 (not consecutive, not in a range another run might use). */
async function freePorts(count: number): Promise<number[]> {
  const servers: Server[] = [];

  try {
    for (let i = 0; i < count; i += 1) {
      const server = createServer();

      servers.push(server);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: 0 }, resolve);
      });
    }

    return servers.map((server) => (server.address() as AddressInfo).port);
  } finally {
    await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  }
}

/** A free port below the system's ephemeral range (`MARMEON_TEST_SLOT_PORT` stops at 49151), found by binding it. */
let lowPicks = 0;

async function lowPort(): Promise<number> {
  for (;;) {
    // Derived from the process, so two runs of this file on one machine start in different places.
    const port = 20_000 + (process.pid % 400) * 25 + (lowPicks++ % 25);
    const server = createServer();
    const bound = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen({ host: '127.0.0.1', port }, () => resolve(true));
    });

    await new Promise((resolve) => server.close(resolve));
    if (bound) return port;
  }
}

function info(command: string): SlotInfo {
  return { marmeon: 1, pid: process.pid, checkout: '/repo', command, since: 0 };
}

/** A holder that goes when the test ends. */
async function hold(port: number, command: string): Promise<Holder> {
  const holder = await slotListener(info(command))(port);

  if (holder === undefined) throw new Error(`port ${port} is taken`);
  onTestFinished(() => holder.close());

  return holder;
}

function options(ports: number[], events: string[], overrides: Partial<AcquireOptions> = {}): AcquireOptions {
  return {
    ports,
    waitMs: Infinity,
    listen: slotListener(info('waiter')),
    ask: askSlot,
    pause: async () => {
      events.push('pause');
    },
    now: () => 0,
    log: () => {},
    ...overrides,
  };
}

describe('slotSettings', () => {
  it('takes no slot and no worker share in CI', () => {
    expect(slotSettings({ CI: 'true' }, 10)).toMatchObject({ slots: 0, workers: undefined });
    expect(slotSettings({ GITHUB_ACTIONS: 'true' }, 10)).toMatchObject({ slots: 0, workers: undefined });
    expect(slotSettings({ CI: 'false' }, 10).slots).toBe(2);
  });

  it('reads MARMEON_TEST_SLOTS: 0 turns slots off, 1 to 16 count them, anything else throws naming the variable', () => {
    expect(slotSettings({}, 10).slots).toBe(2);
    expect(slotSettings({ MARMEON_TEST_SLOTS: '0' }, 10)).toMatchObject({ slots: 0, workers: undefined });
    expect(slotSettings({ MARMEON_TEST_SLOTS: '1' }, 10).slots).toBe(1);
    expect(slotSettings({ MARMEON_TEST_SLOTS: '16' }, 10).slots).toBe(16);
    for (const value of ['17', 'x', '-1', '', '1.5', '01x']) {
      expect(() => slotSettings({ MARMEON_TEST_SLOTS: value }, 10), value).toThrow(
        `MARMEON_TEST_SLOTS must be an integer from 0 to 16, got '${value}'`,
      );
    }
  });

  it('takes no slot in a run started by a run that holds one', () => {
    expect(slotSettings({ MARMEON_TEST_SLOT_HELD: '47130' }, 10)).toMatchObject({ slots: 0, workers: undefined });
  });

  it('reads the port, the wait and the file threshold', () => {
    expect(slotSettings({}, 10)).toMatchObject({ port: 47130, waitMs: 1_800_000, files: 50 });
    expect(
      slotSettings({ MARMEON_TEST_SLOT_PORT: '5000', MARMEON_TEST_SLOT_WAIT: '60', MARMEON_TEST_SLOT_FILES: '3' }, 10),
    ).toMatchObject({
      port: 5000,
      waitMs: 60_000,
      files: 3,
    });
    expect(slotSettings({ MARMEON_TEST_SLOT_WAIT: '0' }, 10).waitMs).toBe(Infinity);
    expect(() => slotSettings({ MARMEON_TEST_SLOT_PORT: '80' }, 10)).toThrow(
      "MARMEON_TEST_SLOT_PORT must be an integer from 1024 to 49150, got '80'",
    );
    expect(() => slotSettings({ MARMEON_TEST_SLOT_PORT: '49151' }, 10)).toThrow('MARMEON_TEST_SLOT_PORT');
    expect(slotSettings({ MARMEON_TEST_SLOT_PORT: '49150' }, 10).port).toBe(49150);
    expect(() => slotSettings({ MARMEON_TEST_SLOT_WAIT: 'soon' }, 10)).toThrow('MARMEON_TEST_SLOT_WAIT');
  });

  it('gives each run floor((cores - 1) / slots) workers, at least one', () => {
    expect(slotSettings({}, 10).workers).toBe(4);
    expect(slotSettings({}, 2).workers).toBe(1);
    expect(slotSettings({ MARMEON_TEST_SLOTS: '1' }, 10).workers).toBe(9);
    expect(slotSettings({}, 1).workers).toBe(1);
  });

  it('limits the phase that starts processes: the override wins, then the slot share, else half the cores', () => {
    expect(processWorkerLimit('3', 2, 10)).toBe(3);
    expect(processWorkerLimit(undefined, 2, 10)).toBe(2);
    expect(processWorkerLimit(undefined, undefined, 10)).toBe(5);
    expect(processWorkerLimit(undefined, undefined, 1)).toBe(1);
    for (const value of ['0', '', 'x', '1.5'])
      expect(() => processWorkerLimit(value, 2, 10), value).toThrow(
        `MARMEON_TEST_PROCESS_WORKERS must be a positive integer, got '${value}'`,
      );
  });

  it('gives the phase that starts processes half the share, at least one, and none without slots', () => {
    expect(slotSettings({}, 10).processWorkers).toBe(2);
    expect(slotSettings({ MARMEON_TEST_SLOTS: '1' }, 10).processWorkers).toBe(4);
    expect(slotSettings({}, 2).processWorkers).toBe(1);
    expect(slotSettings({ MARMEON_TEST_SLOTS: '0' }, 10).processWorkers).toBeUndefined();
    expect(slotSettings({ CI: 'true' }, 10).processWorkers).toBeUndefined();
    expect(slotSettings({ MARMEON_TEST_SLOT_HELD: '1' }, 10).processWorkers).toBeUndefined();
  });
});

describe('a slot on real sockets', () => {
  it('is taken by one listener at a time: the second gets undefined for the same port', async () => {
    const [port] = await freePorts(1);

    await hold(port!, 'first');
    expect(await slotListener(info('second'))(port!)).toBeUndefined();
  });

  it('tells who holds it, one line, and nothing else', async () => {
    const [port] = await freePorts(1);

    await hold(port!, 'test:pgsql');
    expect(await askSlot(port!)).toEqual(info('test:pgsql'));
  });

  it('makes a second run wait until the first releases, and names the first while it waits', async () => {
    const [port] = await freePorts(1);
    const events: string[] = [];
    const lines: string[] = [];
    const a = await acquireSlot(options([port!], events, { listen: slotListener(info('test:pgsql')) }));

    onTestFinished(() => a.close());
    let firstPause!: () => void;
    const paused = new Promise<void>((resolve) => (firstPause = resolve));
    const b = acquireSlot(
      options([port!], events, {
        log: (line) => lines.push(line),
        pause: async () => {
          events.push('pause');
          firstPause();
          await new Promise((resolve) => setImmediate(resolve));
        },
      }),
    );

    await paused;
    events.push('released');
    await a.close();
    const holder = await b;

    events.push('acquired');
    onTestFinished(() => holder.close());
    expect(events.indexOf('pause')).toBeLessThan(events.indexOf('released'));
    expect(events.slice(-2)).toEqual(['released', 'acquired']);
    expect(lines[0]).toContain(
      `Waiting for a test slot (1 of 1 taken): port ${port} says it is pid ${process.pid} running "test:pgsql" in "/repo"`,
    );
    expect(lines.at(-1)).toMatch(/^Got test slot 1 of 1 after /);
    expect(lines.join('\n')).not.toContain('No test slot');
  });

  it('with two slots lets a third run wait until either releases', async () => {
    const ports = await freePorts(2);
    const events: string[] = [];
    const first = await acquireSlot(options(ports, events));
    const second = await acquireSlot(options(ports, events));

    expect([first.port, second.port].sort()).toEqual([...ports].sort());
    onTestFinished(() => Promise.all([first.close(), second.close()]).then(() => undefined));
    let firstPause!: () => void;
    const paused = new Promise<void>((resolve) => (firstPause = resolve));
    const third = acquireSlot(
      options(ports, events, {
        pause: async () => {
          events.push('pause');
          firstPause();
          await new Promise((resolve) => setImmediate(resolve));
        },
      }),
    );

    await paused;
    events.push('released');
    await second.close();
    const holder = await third;

    events.push('acquired');
    onTestFinished(() => holder.close());
    expect(holder.port).toBe(second.port);
    expect(events.slice(-2)).toEqual(['released', 'acquired']);
  });

  it('frees a slot whose holder was killed, without anyone releasing it', async () => {
    const [port] = await freePorts(1);
    const child = spawn(process.execPath, [join(import.meta.dirname, 'slot-holder.fixture.ts'), String(port)], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });

    onTestFinished(() => {
      child.kill('SIGKILL');
    });
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', (chunk: Buffer) =>
        String(chunk).trim() === 'ready' ? resolve() : reject(new Error(`unexpected: ${chunk}`)),
      );
    });
    const events: string[] = [];
    const exited = new Promise<void>((resolve) =>
      child.once('exit', () => {
        events.push('exit');
        resolve();
      }),
    );
    let killed = false;
    const holder = await acquireSlot(
      options([port!], events, {
        pause: async () => {
          events.push('pause');
          if (!killed) {
            killed = true;
            child.kill('SIGKILL');
            await exited;
          }
        },
      }),
    );

    events.push('acquired');
    onTestFinished(() => holder.close());
    expect(events.indexOf('pause')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('exit')).toBeGreaterThan(events.indexOf('pause'));
    expect(events.indexOf('exit')).toBeLessThan(events.indexOf('acquired'));
  });
});

describe('a slot that is taken by something else', () => {
  it('counts as taken, is called unknown, is never touched, and ends the wait at the ceiling', async () => {
    const [port] = await freePorts(1);
    const received: string[] = [];
    let connections = 0;
    const foreign = createServer((socket) => {
      connections += 1;
      socket.on('data', (chunk) => received.push(String(chunk)));
      socket.on('error', () => {});
      socket.write('hello');
    });

    await new Promise<void>((resolve) => foreign.listen({ host: '127.0.0.1', port }, resolve));
    onTestFinished(() => new Promise<void>((resolve) => foreign.close(() => resolve())));
    let clock = 0;
    const events: string[] = [];
    const lines: string[] = [];
    const result = acquireSlot(
      options([port!], events, {
        waitMs: 30 * 60_000,
        now: () => clock,
        log: (line) => lines.push(line),
        pause: async () => {
          events.push('pause');
          clock += 10 * 60_000;
        },
      }),
    );

    await expect(result).rejects.toThrow(
      new Error(
        `No test slot came free within 30m00s: port ${port} is taken by something unknown. End a run (find the owner with lsof -nP -iTCP:${port} -sTCP:LISTEN), raise MARMEON_TEST_SLOTS, ` +
          'set MARMEON_TEST_SLOTS=0 to run without a slot, or give MARMEON_TEST_SLOT_WAIT more seconds (0 for no limit).',
      ),
    );
    expect(events).toEqual(['pause', 'pause', 'pause']);
    expect(lines[0]).toContain(`port ${port} is taken by something unknown`);
    expect(foreign.listening).toBe(true);
    expect(received).toEqual([]);
    // Four tries (the check before each bind connects once) and four questions (three reports, the holders named in the error).
    expect(connections).toBe(8);
  });

  it('is never taken over when a live run holds it: the waiter gives up, the holder still holds', async () => {
    const [port] = await freePorts(1);

    await hold(port!, 'test:pgsql');
    let clock = 0;

    await expect(
      acquireSlot(
        options([port!], [], {
          waitMs: 30 * 60_000,
          now: () => clock,
          pause: async () => {
            clock += 10 * 60_000;
          },
        }),
      ),
    ).rejects.toThrow(
      new Error(
        `No test slot came free within 30m00s: port ${port} says it is pid ${process.pid} running "test:pgsql" in "/repo" for 30m00s. ` +
          `End a run (find the owner with lsof -nP -iTCP:${port} -sTCP:LISTEN), ` +
          'raise MARMEON_TEST_SLOTS, set MARMEON_TEST_SLOTS=0 to run without a slot, or give MARMEON_TEST_SLOT_WAIT more seconds (0 for no limit).',
      ),
    );
    expect(await askSlot(port!)).toEqual(info('test:pgsql'));
    expect(await slotListener(info('late'))(port!)).toBeUndefined();
  });

  it('says again every 30 seconds that it waits, with the limit', async () => {
    const [port] = await freePorts(1);

    await hold(port!, 'test');
    let clock = 0;
    const lines: string[] = [];

    await expect(
      acquireSlot(
        options([port!], [], {
          waitMs: 100_000,
          now: () => clock,
          log: (line) => lines.push(line),
          pause: async () => {
            clock += 10_000;
          },
        }),
      ),
    ).rejects.toThrow('No test slot came free');
    expect(lines.filter((line) => line.startsWith('Waiting for a test slot'))).toHaveLength(1);
    expect(lines.filter((line) => line.startsWith('Still waiting for a test slot (0m30s, at most 1m40s)'))).toHaveLength(1);
    expect(lines).toHaveLength(4);
  });
});

describe('the global setup', () => {
  const settings = [
    'MARMEON_TEST_SLOT_HELD',
    'MARMEON_TEST_SLOTS',
    'MARMEON_TEST_SLOT_PORT',
    'MARMEON_TEST_SLOT_FILES',
    'MARMEON_TEST_SLOT_WAIT',
    'GITHUB_ACTIONS',
    'CI',
  ] as const;

  async function runSetup(project: Parameters<typeof setup>[0], port: number, extra: Record<string, string> = {}) {
    const before = Object.fromEntries(settings.map((name) => [name, process.env[name]]));

    for (const name of settings) delete process.env[name];
    process.env.MARMEON_TEST_SLOTS = '1';
    process.env.MARMEON_TEST_SLOT_PORT = String(port);
    process.env.MARMEON_TEST_SLOT_FILES = '50';
    // A port another run took in the meantime fails the setup within a second instead of waiting.
    process.env.MARMEON_TEST_SLOT_WAIT = '1';
    Object.assign(process.env, extra);
    onTestFinished(() => {
      for (const name of settings) {
        if (before[name] === undefined) delete process.env[name];
        else process.env[name] = before[name];
      }
    });

    return setup(project);
  }

  it('takes no slot below the file threshold', async () => {
    const port = await lowPort();
    const teardown = await runSetup(
      { vitest: { state: { getPaths: () => Array.from({ length: 49 }, (_, i) => `f${i}`) } } },
      port,
    );

    expect(teardown).toBeUndefined();
    expect(process.env.MARMEON_TEST_SLOT_HELD).toBeUndefined();
    const free = await slotListener(info('probe'))(port);

    expect(free).toBeDefined();
    await free!.close();
  });

  it('takes a slot from 50 files on, marks the run as holding one, and frees it in the teardown', async () => {
    const port = await lowPort();
    const teardown = await runSetup(
      { vitest: { state: { getPaths: () => Array.from({ length: 50 }, (_, i) => `f${i}`) } } },
      port,
    );

    expect(process.env.MARMEON_TEST_SLOT_HELD).toBe(String(port));
    expect(await askSlot(port)).toMatchObject({ marmeon: 1, pid: process.pid });
    await teardown!();
    expect(process.env.MARMEON_TEST_SLOT_HELD).toBeUndefined();
    const free = await slotListener(info('probe'))(port);

    expect(free).toBeDefined();
    await free!.close();
  });

  const big = { vitest: { state: { getPaths: () => Array.from({ length: 100 }, (_, i) => `f${i}`) } } };

  it.each([
    ['in CI', { CI: 'true' }, undefined],
    ['on GitHub Actions', { GITHUB_ACTIONS: 'true' }, undefined],
    ['with MARMEON_TEST_SLOTS=0', { MARMEON_TEST_SLOTS: '0' }, undefined],
    ['in a run started by a run that holds a slot', { MARMEON_TEST_SLOT_HELD: '1' }, '1'],
  ])('takes no slot %s, even for a big run', async (_name, extra, held) => {
    const port = await lowPort();
    const teardown = await runSetup(big, port, extra);

    expect(teardown).toBeUndefined();
    expect(process.env.MARMEON_TEST_SLOT_HELD).toBe(held);
    const free = await slotListener(info('probe'))(port);

    expect(free).toBeDefined();
    await free!.close();
  });

  it('takes no slot in watch mode: the setup runs once per session, an idle watcher would hold it', async () => {
    const port = await lowPort();
    const teardown = await runSetup({ vitest: { ...big.vitest, config: { watch: true } } }, port);

    expect(teardown).toBeUndefined();
    const free = await slotListener(info('probe'))(port);

    expect(free).toBeDefined();
    await free!.close();
  });

  it('takes a slot when the run does not watch', async () => {
    const port = await lowPort();
    const teardown = await runSetup({ vitest: { ...big.vitest, config: { watch: false } } }, port);

    expect(teardown).toBeTypeOf('function');
    await teardown!();
  });

  it('takes a slot when it cannot read the file count', async () => {
    const port = await lowPort();
    const teardown = await runSetup({ vitest: {} }, port);

    expect(teardown).toBeTypeOf('function');
    await teardown!();
  });
});

/** A server of this test that answers every connection with `reply`, and counts the connections. */
async function answering(reply: string, host = '127.0.0.1', port?: number): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.on('error', () => {});
    socket.on('data', () => {});
    socket.write(reply);
  });

  await new Promise<void>((resolve) => server.listen({ host, port: port ?? 0 }, resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));

  return { port: (server.address() as AddressInfo).port, connections: () => connections };
}

describe('what a port answers', () => {
  it('is gone for a closed port, unknown for a foreign server, the holder`s line for a holder', async () => {
    const [closed, held] = await freePorts(2);

    expect(await askSlot(closed!)).toBe('gone');
    const foreign = await answering('hello\n');

    expect(await askSlot(foreign.port)).toBe('unknown');
    await hold(held!, 'test');
    expect(await askSlot(held!)).toEqual(info('test'));
  });

  const shaped = { marmeon: 1, pid: 4821, checkout: '/repo', command: 'test', since: 0 };

  it.each([
    ['an empty object', '{}\n'],
    ['another version', `${JSON.stringify({ ...shaped, marmeon: 2 })}\n`],
    ['a line over 4096 bytes', `${JSON.stringify({ ...shaped, command: 'x'.repeat(5000) })}\n`],
    ['pid 0', `${JSON.stringify({ ...shaped, pid: 0 })}\n`],
    ['pid 1', `${JSON.stringify({ ...shaped, pid: 1 })}\n`],
    ['a negative pid', `${JSON.stringify({ ...shaped, pid: -1 })}\n`],
    ['a fractional pid', `${JSON.stringify({ ...shaped, pid: 1.5 })}\n`],
    ['a since that is not a number', `${JSON.stringify({ ...shaped, since: 'x' })}\n`],
  ])('is unknown for %s', async (_name, reply) => {
    const foreign = await answering(reply);

    expect(await askSlot(foreign.port)).toBe('unknown');
    expect(await askSlot(foreign.port)).not.toEqual(expect.objectContaining({ marmeon: 1 }));
  });

  it('accepts the shape of a holder with a pid above 1 (the lines above are refused for their field only)', async () => {
    const foreign = await answering(`${JSON.stringify(shaped)}\n`);

    expect(await askSlot(foreign.port)).toEqual(shaped);
  });

  it('keeps control characters of a foreign answer out of the lines it logs', async () => {
    const escape = String.fromCharCode(27);
    const foreign = await answering(
      `${JSON.stringify({ ...shaped, checkout: `${escape}[31m/repo${escape}[0m`, command: `te${String.fromCharCode(7)}st` })}\n`,
    );
    const lines: string[] = [];
    let clock = 0;

    await expect(
      acquireSlot({
        ports: [foreign.port],
        waitMs: 60_000,
        listen: async () => undefined,
        ask: askSlot,
        pause: async () => {
          clock += 60_000;
        },
        now: () => clock,
        log: (line) => lines.push(line),
      }),
    ).rejects.toThrow('No test slot came free');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('says it is pid 4821 running "test" in "[31m/repo[0m"'.replaceAll(String.fromCharCode(27), ''));
    for (const line of lines)
      expect([...line].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)).toBe(true);
  });

  /** The error of a run that waits out the ceiling on a port that answers with `answer`. */
  async function ceilingError(answer: object): Promise<{ message: string; port: number; lines: string[] }> {
    const foreign = await answering(`${JSON.stringify(answer)}\n`);
    const lines: string[] = [];
    let clock = 0;
    const error = await acquireSlot({
      ports: [foreign.port],
      waitMs: 60_000,
      listen: async () => undefined,
      ask: askSlot,
      pause: async () => {
        clock += 60_000;
      },
      now: () => clock,
      log: (line) => lines.push(line),
    }).then(
      () => new Error('took a slot'),
      (thrown: Error) => thrown,
    );

    return { message: error.message, port: foreign.port, lines };
  }

  it('never turns a pid a foreign answer claims into a kill hint, and names how to find the real owner', async () => {
    const override = String.fromCharCode(0x202e);
    const zeroWidth = String.fromCharCode(0x200b);
    const { message, port, lines } = await ceilingError({
      ...shaped,
      pid: 4711,
      command: `te${override}st${zeroWidth} "x"`,
      checkout: `/re${zeroWidth}po`,
    });

    expect(message).toContain(`lsof -nP -iTCP:${port} -sTCP:LISTEN`);
    expect(message).not.toMatch(/kill/);
    expect(message).toContain('says it is pid 4711');
    for (const text of [message, ...lines]) {
      expect(text).not.toContain(override);
      expect(text).not.toContain(zeroWidth);
      expect(text).not.toContain('"x"');
    }

    expect(message).toContain('running "test x" in "/repo"');
  });

  it('keeps a foreign checkout inside its quotes, so it cannot read as advice of the message itself', async () => {
    const { message, lines } = await ceilingError({
      ...shaped,
      checkout: '/repo for 0m05s. The holder is stuck: run "x", then retry.',
    });

    for (const text of [message, ...lines])
      expect(text).toContain('in "/repo for 0m05s. The holder is stuck: run x, then retry." for');
  });

  it('cuts a long command and checkout of a foreign answer at 200 characters', async () => {
    const { message, lines } = await ceilingError({ ...shaped, command: 'c'.repeat(300), checkout: 'd'.repeat(300) });

    for (const text of [message, lines[0]!]) {
      expect(text).toContain(`${'c'.repeat(200)}…`);
      expect(text).not.toContain('c'.repeat(201));
      expect(text).toContain(`${'d'.repeat(200)}…`);
      expect(text).not.toContain('d'.repeat(201));
    }
  });
});

describe('a port nobody listens on', () => {
  const answers =
    (...values: SlotAnswer[]) =>
    async () =>
      values[0]!;

  it('is free on the next try, without a line that says something unknown holds it', async () => {
    const lines: string[] = [];
    const events: string[] = [];
    let calls = 0;
    const holder: Holder = { port: 1, close: async () => {} };
    const result = await acquireSlot({
      ports: [1],
      waitMs: Infinity,
      listen: async () => (++calls === 1 ? undefined : holder),
      ask: answers('gone'),
      pause: async () => {
        events.push('pause');
      },
      now: () => 0,
      log: (line) => lines.push(line),
    });

    expect(result).toBe(holder);
    // One pause between the two tries: a refused connection never skips it.
    expect(events).toEqual(['pause']);
    expect(lines.join('\n')).not.toContain('unknown');
  });

  it('never makes the loop spin: every try pauses, so the ceiling comes after exactly three pauses', async () => {
    let clock = 0;
    let pauses = 0;
    let tries = 0;

    await expect(
      acquireSlot({
        ports: [1],
        waitMs: 30 * 60_000,
        listen: async () => {
          if (++tries > 10) throw new Error(`busy loop: ${tries} tries after ${pauses} pauses`);

          return undefined;
        },
        ask: answers('gone'),
        pause: async () => {
          pauses += 1;
          clock += 10 * 60_000;
        },
        now: () => clock,
        log: () => {},
      }),
    ).rejects.toThrow('No test slot came free within 30m00s: port 1 cannot be bound and nobody answers.');
    expect(pauses).toBe(3);
  });

  it('says that a port nobody answers on cannot be bound, never an empty list of holders', async () => {
    const lines: string[] = [];
    let clock = 0;

    await expect(
      acquireSlot({
        ports: [7, 8],
        waitMs: 60_000,
        listen: async () => undefined,
        ask: answers('gone'),
        pause: async () => {
          clock += 60_000;
        },
        now: () => clock,
        log: (line) => lines.push(line),
      }),
    ).rejects.toThrow('port 7 cannot be bound and nobody answers; port 8 cannot be bound and nobody answers.');
    expect(lines).toEqual([
      'Waiting for a test slot: port 7 cannot be bound and nobody answers; port 8 cannot be bound and nobody answers.',
    ]);
  });
});

describe('a port bound by something else', () => {
  it('is taken even when the other program listens on every address (not only on 127.0.0.1)', async () => {
    const [port] = await freePorts(1);
    const foreign = await answering('hello\n', '0.0.0.0', port);

    expect(await slotListener(info('late'))(port!)).toBeUndefined();
    expect(await askSlot(foreign.port)).toBe('unknown');
    // The check before the bind and the question above: the foreign server still gets its connections.
    expect(foreign.connections()).toBe(2);
  });

  it('refuses with the error when the bind fails for another reason than a taken port, and binds nothing', async () => {
    const [port] = await freePorts(1);
    const failing = ((): Server => {
      const server = createServer();

      server.listen = (() => {
        queueMicrotask(() => server.emit('error', Object.assign(new Error('permission denied'), { code: 'EACCES' })));

        return server;
      }) as Server['listen'];

      return server;
    }) as typeof createServer;

    await expect(slotListener(info('late'), failing)(port!)).rejects.toMatchObject({ code: 'EACCES' });
    const free = await slotListener(info('probe'))(port!);

    expect(free).toBeDefined();
    await free!.close();
  });
});
