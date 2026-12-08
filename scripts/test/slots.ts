/**
 * Vitest global setup of the repository (`vitest.config.ts`): a big local run (at least 50 test files) takes one of a few
 * machine-wide test slots and waits when none is free, so that parallel runs do not starve each other of cores.
 *
 * A slot is a TCP port on 127.0.0.1 (47130 and the next ones). Binding it is atomic in the kernel, and the kernel frees it when the
 * holder ends, even by SIGKILL: no file to clean up, and no process ever releases a slot it does not hold. A holder answers a
 * connection with one JSON line (`SlotInfo`), so a waiting run can say who holds the slots. A port that is taken but does not answer
 * like that counts as taken (fail closed); a refused connection means the holder just ended, so the slot is tried again.
 *
 * Before it binds 127.0.0.1, a run connects to the port: on macOS the bind succeeds next to a service on every address, so anything
 * that accepts counts as taken. A wildcard service that starts after the slot is taken still loses its IPv4 loopback connections
 * on macOS.
 *
 * No slot, and no worker share, in CI (`GITHUB_ACTIONS` or `CI` is `true`) and in a run started by a run that holds a slot
 * (`MARMEON_TEST_SLOT_HELD`). No slot in watch mode: the global setup runs once per session, and an idle watcher would hold it.
 * Variables: `MARMEON_TEST_SLOTS` (count, default 2, `0` = off),
 * `MARMEON_TEST_SLOT_PORT` (first port), `MARMEON_TEST_SLOT_WAIT` (seconds, default 1800, `0` = no limit),
 * `MARMEON_TEST_SLOT_FILES` (file threshold, default 50).
 */
import { createServer, connect, type Server, type Socket } from 'node:net';
import { join } from 'node:path';

/** What a holder tells a waiting run. */
export interface SlotInfo {
  marmeon: 1;
  pid: number;
  checkout: string;
  command: string;
  /** Epoch milliseconds the holder took the slot. */
  since: number;
}

/** A slot this process holds. */
export interface Holder {
  port: number;
  close(): Promise<void>;
}

export interface SlotSettings {
  slots: number;
  port: number;
  waitMs: number;
  files: number;
  workers: number | undefined;
  /** The limit of the phase that starts processes: half the run's share, at least one; `undefined` without slots. */
  processWorkers: number | undefined;
}

const DEFAULT_PORT = 47130;
const DEFAULT_WAIT_SECONDS = 1800;
const DEFAULT_FILES = 50;
const MAX_SLOTS = 16;
const REPORT_EVERY_MS = 30_000;

function integer(env: NodeJS.ProcessEnv, name: string, min: number, max: number): number | undefined {
  const value = env[name];

  if (value === undefined) return undefined;
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;

  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}, got '${value}'`);
  }

  return number;
}

/**
 * The worker limit of the projects that start processes: `override` (`MARMEON_TEST_PROCESS_WORKERS`, a positive integer, else it
 * throws) wins, then the run's `slotProcessWorkers`, else half the cores, at least one.
 */
export function processWorkerLimit(override: string | undefined, slotProcessWorkers: number | undefined, cores: number): number {
  if (override !== undefined) {
    if (!/^[1-9]\d*$/.test(override))
      throw new Error(`MARMEON_TEST_PROCESS_WORKERS must be a positive integer, got '${override}'`);

    return Number(override);
  }

  return slotProcessWorkers ?? Math.max(1, Math.floor(cores / 2));
}

/**
 * The slot configuration of a run from its environment. `slots` is 0, and `workers` and `processWorkers` are undefined, where a run
 * takes no slot and gets no worker share: in CI, with `MARMEON_TEST_SLOTS=0`, and in a run started by a run that holds a slot (`MARMEON_TEST_SLOT_HELD`).
 */
export function slotSettings(env: NodeJS.ProcessEnv, cores: number): SlotSettings {
  const off = {
    slots: 0,
    port: DEFAULT_PORT,
    waitMs: DEFAULT_WAIT_SECONDS * 1000,
    files: DEFAULT_FILES,
    workers: undefined,
    processWorkers: undefined,
  };

  if (env.GITHUB_ACTIONS === 'true' || env.CI === 'true' || env.MARMEON_TEST_SLOT_HELD !== undefined) return off;
  const slots = integer(env, 'MARMEON_TEST_SLOTS', 0, MAX_SLOTS) ?? 2;

  if (slots === 0) return off;
  const port = integer(env, 'MARMEON_TEST_SLOT_PORT', 1024, 49151 - slots + 1) ?? DEFAULT_PORT;
  const seconds = integer(env, 'MARMEON_TEST_SLOT_WAIT', 0, Number.MAX_SAFE_INTEGER / 1000) ?? DEFAULT_WAIT_SECONDS;
  const files = integer(env, 'MARMEON_TEST_SLOT_FILES', 0, Number.MAX_SAFE_INTEGER) ?? DEFAULT_FILES;
  const workers = Math.max(1, Math.floor((cores - 1) / slots));

  return {
    slots,
    port,
    waitMs: seconds === 0 ? Infinity : seconds * 1000,
    files,
    workers,
    processWorkers: Math.max(1, Math.floor(workers / 2)),
  };
}

/** Takes a slot port for this process: `undefined` when a connection to it is not refused or the bind finds it taken, else a holder. */
export function slotListener(
  info: SlotInfo,
  makeServer: typeof createServer = createServer,
): (port: number) => Promise<Holder | undefined> {
  const line = `${JSON.stringify(info)}\n`;

  return async (port) => {
    // A service on every address of the port does not stop the bind to 127.0.0.1 on macOS, and the holder would take its loopback
    // connections. Fail closed: only a refused connection lets the bind go on.
    if (!(await refuses(port))) return undefined;

    return bind(port, line, makeServer);
  };
}

/** Whether a connection to 127.0.0.1:`port` is refused (nothing listens); an accepted one, a timeout or any other error is not. */
function refuses(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });

    socket.setTimeout(1000, () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resolve(error.code === 'ECONNREFUSED');
    });
  });
}

function bind(port: number, line: string, makeServer: typeof createServer): Promise<Holder | undefined> {
  return new Promise((resolve, reject) => {
    const sockets = new Set<Socket>();
    const server: Server = makeServer((socket) => {
      sockets.add(socket);
      const timer = setTimeout(() => socket.destroy(), 1000);

      timer.unref();
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        clearTimeout(timer);
        sockets.delete(socket);
      });
      socket.end(line);
    });

    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(undefined);
      else reject(error);
    });
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.unref();
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
          }),
      });
    });
  });
}

/** What `askSlot` finds: a holder, something that answers but is no holder, or nothing listening (a refused connection). */
export type SlotAnswer = SlotInfo | 'unknown' | 'gone';

/** Asks the holder of `port` who it is; an answer that is not a holder's line is `'unknown'`, a refused connection `'gone'`. */
export function askSlot(port: number): Promise<SlotAnswer> {
  return new Promise((resolve) => {
    let received = '';
    const socket = connect({ host: '127.0.0.1', port });
    const finish = (): void => {
      socket.destroy();
      resolve(parseInfo(received));
    };

    socket.setTimeout(1000, finish);
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (received.includes('\n') || received.length > 4096) finish();
    });
    socket.on('end', finish);
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED') {
        socket.destroy();
        resolve('gone');
      } else finish();
    });
  });
}

function parseInfo(text: string): SlotInfo | 'unknown' {
  if (text.length > 4096) return 'unknown';
  try {
    const value: unknown = JSON.parse(text.split('\n')[0] ?? '');

    if (typeof value !== 'object' || value === null) return 'unknown';
    const { marmeon, pid, checkout, command, since } = value as Record<string, unknown>;

    if (
      marmeon !== 1 ||
      typeof pid !== 'number' ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !Number.isFinite(since) ||
      typeof checkout !== 'string' ||
      typeof command !== 'string' ||
      typeof since !== 'number'
    ) {
      return 'unknown';
    }

    return { marmeon, pid, checkout, command, since };
  } catch {
    return 'unknown';
  }
}

function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));

  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
}

/** The longest `checkout` or `command` a line shows. */
const SHOWN = 200;

/**
 * A holder's text as a line may show it: a foreign program can answer with a holder-shaped line, so control and format characters
 * (an escape sequence, a bidi override, a zero-width space), line and paragraph separators and quotes go, and a long text is cut.
 */
function printable(text: string): string {
  const clean = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}"]/gu, '');
  const chars = Array.from(clean);

  return chars.length > SHOWN ? `${chars.slice(0, SHOWN).join('')}…` : clean;
}

type Taken = { port: number; info: SlotAnswer };

/** What each port says. The pid and the command are the answer's claim, nothing this run checked. */
function describe(holders: readonly Taken[], now: number): string {
  return holders
    .map(({ port, info }) =>
      info === 'unknown'
        ? `port ${port} is taken by something unknown`
        : info === 'gone'
          ? `port ${port} cannot be bound and nobody answers`
          : `port ${port} says it is pid ${info.pid} running "${printable(info.command)}" in "${printable(info.checkout)}" for ${duration(now - info.since)}`,
    )
    .join('; ');
}

export interface AcquireOptions {
  ports: readonly number[];
  waitMs: number;
  listen: (port: number) => Promise<Holder | undefined>;
  ask: (port: number) => Promise<SlotAnswer>;
  /** Waits before the next try (one second in a run). */
  pause: () => Promise<void>;
  now: () => number;
  log: (line: string) => void;
}

/**
 * Takes the first free slot of `ports`, waiting (with a line on `log` at once and every 30 seconds) while all are taken, and throws once
 * `waitMs` has passed. It only ever asks a port it does not hold.
 */
export async function acquireSlot(options: AcquireOptions): Promise<Holder> {
  const { ports, waitMs, listen, ask, pause, now, log } = options;
  const start = now();
  let lastReport: number | undefined;
  // A port nobody answers on (`'gone'`) is usually a holder that just ended: the next try takes it. One that stays gone cannot be bound.
  const holders = (): Promise<Taken[]> => Promise.all(ports.map(async (port) => ({ port, info: await ask(port) })));

  for (;;) {
    for (const port of ports) {
      const holder = await listen(port);

      if (holder !== undefined) {
        if (lastReport !== undefined)
          log(`Got test slot ${ports.indexOf(port) + 1} of ${ports.length} after ${duration(now() - start)}.`);

        return holder;
      }
    }

    const waited = now() - start;

    if (waited >= waitMs) {
      const taken = await holders();
      // Never a `kill <pid>` from an answer: any program can name any pid. The owner of the port is what the system says.
      const owners = taken.map(({ port }) => `lsof -nP -iTCP:${port} -sTCP:LISTEN`).join(' or ');

      throw new Error(
        `No test slot came free within ${duration(waited)}: ${describe(taken, now())}. ` +
          `End a run (find the owner with ${owners}), raise MARMEON_TEST_SLOTS, ` +
          'set MARMEON_TEST_SLOTS=0 to run without a slot, or give MARMEON_TEST_SLOT_WAIT more seconds (0 for no limit).',
      );
    }

    if (lastReport === undefined || now() - lastReport >= REPORT_EVERY_MS) {
      const taken = await holders();
      const answering = taken.filter(({ info }) => info !== 'gone').length;
      const prefix =
        lastReport === undefined
          ? `Waiting for a test slot${answering > 0 ? ` (${answering} of ${ports.length} taken)` : ''}`
          : `Still waiting for a test slot (${duration(waited)}, ${Number.isFinite(waitMs) ? `at most ${duration(waitMs)}` : 'no limit'})`;

      log(`${prefix}: ${describe(taken, now())}.`);
      lastReport = now();
    }

    await pause();
  }
}

/** What Vitest hands a global setup, as far as this file reads it. */
export interface SlotProject {
  vitest: { state?: { getPaths?: () => readonly string[] }; config?: { watch?: boolean } };
}

/** The command line of this run as a holder shows it: the package script and the arguments after `run`. */
function commandLine(): string {
  const args = process.argv.slice(2);

  if (args[0] === 'run') args.shift();

  return [process.env.npm_lifecycle_event, ...args].filter((part) => part !== undefined && part !== '').join(' ');
}

export async function setup(project: SlotProject): Promise<(() => Promise<void>) | undefined> {
  const settings = slotSettings(process.env, (await import('node:os')).availableParallelism());

  if (settings.slots === 0 || project.vitest.config?.watch === true) return undefined;
  let count: unknown;

  try {
    count = project.vitest.state?.getPaths?.().length;
  } catch {
    count = undefined;
  }

  if (typeof count === 'number' && count < settings.files) return undefined;
  const ports = Array.from({ length: settings.slots }, (_, index) => settings.port + index);
  const info: SlotInfo = {
    marmeon: 1,
    pid: process.pid,
    checkout: join(import.meta.dirname, '..', '..'),
    command: commandLine(),
    since: Date.now(),
  };
  const holder = await acquireSlot({
    ports,
    waitMs: settings.waitMs,
    listen: slotListener(info),
    ask: askSlot,
    pause: () => new Promise((resolve) => setTimeout(resolve, 1000)),
    now: Date.now,
    log: (line) => process.stderr.write(`${line}\n`),
  });

  process.env.MARMEON_TEST_SLOT_HELD = String(holder.port);

  return async () => {
    delete process.env.MARMEON_TEST_SLOT_HELD;
    await holder.close();
  };
}
