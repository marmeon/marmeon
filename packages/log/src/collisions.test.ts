import { Writable } from 'node:stream';
import { ConsoleLogger, createApplication, LogContextSources, Redactor, type Logger, type LogContext } from '@marmeon/core';
import { runWithRequest } from '@marmeon/core/internal';
import { channels, type LogMessage } from '@marmeon/core/diagnostics';
import pinoPretty from 'pino-pretty';
import { describe, expect, it } from 'vitest';
import { createPinoLogger } from './index.ts';

type App = Awaited<ReturnType<typeof createApplication>>;

const makeApp = () => createApplication({ root: import.meta.dirname, discover: false }, { env: {} });

const sink = (into: string[]) =>
  new Writable({
    write(chunk, _encoding, done) {
      into.push(String(chunk));
      done();
    },
  });

/** Runs `write` on a JSON logger, then on a console logger, of one app with a subscriber of `log`. */
async function both(write: (logger: Logger) => void, prepare: (app: App) => void = () => undefined) {
  const app = await makeApp();

  prepare(app);
  const published: LogMessage['context'][] = [];
  const off = channels.subscribe(app, 'log', (message) => void published.push((message as LogMessage).context));
  const raw: string[] = [];
  const printed: string[] = [];
  const original = { log: console.log, error: console.error };

  try {
    write(createPinoLogger({ level: 'info', format: 'json', environment: 'prod' }, { destination: sink(raw), app }));
    const [channel] = published.splice(0);

    console.log = console.error = (line: string) => void printed.push(line);
    write(new ConsoleLogger({}, app));
    const [consoleChannel] = published.splice(0);

    expect(raw).toHaveLength(1);
    expect(printed).toHaveLength(1);
    const line = printed[0]!;
    const start = line.indexOf(' {');

    return {
      raw: raw[0]!,
      json: JSON.parse(raw[0]!) as Record<string, unknown>,
      printed: line,
      console: (start === -1 ? {} : JSON.parse(line.slice(start + 1))) as Record<string, unknown>,
      channel,
      consoleChannel,
    };
  } finally {
    console.log = original.log;
    console.error = original.error;
    off();
  }
}

const head = { level: 30, time: expect.any(Number), appEnv: 'prod', msg: 'm' };
const times = (text: string, key: string) => text.split(`"${key}":`).length - 1;

describe('two log fields with the same name', () => {
  it('writes the value of the call over the child and the parent, once', async () => {
    const out = await both((logger) => logger.child({ k: 'parent' }).child({ k: 'bind' }).info('m', { k: 'call' }));

    expect(times(out.raw, 'k'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, k: 'call' });
    expect(out.console, out.printed).toEqual({ k: 'call' });
    expect(out.channel).toEqual({ k: 'call' });
    expect(out.consoleChannel).toEqual({ k: 'call' });
  });

  it("writes a child's binding over its parent's, once", async () => {
    const out = await both((logger) => logger.child({ k: 'parent' }).child({ k: 'child' }).info('m'));

    expect(times(out.raw, 'k'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, k: 'child' });
  });

  it("writes a call's channel as context.channel on a logger bound with one, also below a further child", async () => {
    const direct = await both((logger) => logger.child({ channel: 'http' }).info('m', { channel: 'forged' }));
    const below = await both((logger) => logger.child({ channel: 'http' }).child({ part: 'x' }).info('m', { channel: 'forged' }));

    for (const [out, part] of [
      [direct, {}],
      [below, { part: 'x' }],
    ] as const) {
      expect(times(out.raw, 'channel'), out.raw).toBe(1);
      expect(out.json).toEqual({ ...head, ...part, channel: 'http', 'context.channel': 'forged' });
      expect(out.console, out.printed).toEqual({ ...part, channel: 'http', 'context.channel': 'forged' });
      expect(out.channel).toEqual({ ...part, channel: 'forged' });
      expect(out.consoleChannel).toEqual({ ...part, channel: 'forged' });
    }
  });

  it('writes bound level, time, msg and appEnv as context.<key> on the console, as in JSON', async () => {
    const out = await both((logger) => logger.child({ level: 'L', time: 'T', msg: 'M', appEnv: 'E' }).info('m'));
    const renamed = { 'context.level': 'L', 'context.time': 'T', 'context.msg': 'M', 'context.appEnv': 'E' };

    expect(out.json).toEqual({ ...head, ...renamed });
    expect(out.console, out.printed).toEqual(renamed);
  });

  it('writes a collision that exists only after the rename once, the most specific value', async () => {
    const cases: [string, LogContext[], LogContext | undefined, string][] = [
      ['bound and call', [{ level: 'bound' }], { level: 'call' }, 'call'],
      ['parent and child', [{ level: 'parent' }, { level: 'child' }], undefined, 'child'],
      ['parent context.level and child level', [{ 'context.level': 'parent' }, { level: 'child' }], undefined, 'child'],
    ];

    for (const [name, bindings, context, expected] of cases) {
      const out = await both((logger) => bindings.reduce((log, next) => log.child(next), logger).info('m', context));

      expect(times(out.raw, 'context.level'), `${name}: ${out.raw}`).toBe(1);
      expect(out.json, name).toEqual({ ...head, 'context.level': expected });
      expect(out.console, `${name}: ${out.printed}`).toEqual({ 'context.level': expected });
    }
  });

  it('keeps a literal context.level over level in the same bindings, in either order', async () => {
    for (const bindings of [
      { 'context.level': 'own', level: 'L' },
      { level: 'L', 'context.level': 'own' },
    ]) {
      const out = await both((logger) => logger.child(bindings).info('m'));

      expect(out.json, out.raw).toEqual({ ...head, 'context.level': 'own' });
      expect(out.console, out.printed).toEqual({ 'context.level': 'own' });
    }
  });

  it("does not let a log context source replace the logger's own level and time", async () => {
    const out = await both(
      (logger) => logger.info('m'),
      (app) => app.container.make(LogContextSources).add(() => ({ level: 'src', time: 'src' })),
    );

    expect(times(out.raw, 'level'), out.raw).toBe(1);
    expect(times(out.raw, 'time'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, 'context.level': 'src', 'context.time': 'src' });
    expect(out.console, out.printed).toEqual({ 'context.level': 'src', 'context.time': 'src' });
  });

  it('writes the bound value once when a source and the call have the key too', async () => {
    const out = await both(
      (logger) => logger.child({ k: 'bound' }).info('m', { k: 'call' }),
      (app) => app.container.make(LogContextSources).add(() => ({ k: 'source' })),
    );

    expect(times(out.raw, 'k'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, k: 'bound' });
    expect(out.console, out.printed).toEqual({ k: 'bound' });
  });

  it("writes a source's value over the call's on a logger that is not bound with the key", async () => {
    const out = await both(
      (logger) => logger.info('m', { tenant: 'forged' }),
      (app) => app.container.make(LogContextSources).add(() => ({ tenant: 'real' })),
    );

    expect(times(out.raw, 'tenant'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, tenant: 'real' });
    expect(out.console, out.printed).toEqual({ tenant: 'real' });
  });

  it("does not let a source's undefined hide the request's id or an earlier source's value", async () => {
    const out = await both(
      (logger) => runWithRequest({ requestId: 'req-1' }, () => logger.info('m')),
      (app) => {
        const sources = app.container.make(LogContextSources);

        sources.add(() => ({ tenant: 'first' }));
        sources.add(() => ({ requestId: undefined, tenant: undefined }));
      },
    );

    expect(out.json, out.raw).toEqual({ ...head, requestId: 'req-1', tenant: 'first' });
    expect(out.console, out.printed).toEqual({ requestId: 'req-1', tenant: 'first' });
  });

  it('writes the field of the source added last over an earlier one and over the running request', async () => {
    const out = await both(
      (logger) => runWithRequest({ requestId: 'req-1' }, () => logger.info('m')),
      (app) => {
        const sources = app.container.make(LogContextSources);

        sources.add(() => ({ requestId: 'first', tenant: 'first' }));
        sources.add(() => ({ requestId: 'second', tenant: 'second' }));
      },
    );

    expect(out.json, out.raw).toEqual({ ...head, requestId: 'second', tenant: 'second' });
    expect(out.console, out.printed).toEqual({ requestId: 'second', tenant: 'second' });
  });

  it('writes err once, with the error, when the context is an Error and the logger is bound with err', async () => {
    const out = await both((logger) => logger.child({ err: 'bound' }).info('m', new Error('boom') as unknown as LogContext));

    expect(times(out.raw, 'err'), out.raw).toBe(1);
    expect(out.json.err, out.raw).toMatchObject({ type: 'Error', message: 'boom' });
  });

  it('writes an unreadable call once on a logger bound with context, without the text of the error', async () => {
    const out = await both((logger) =>
      logger.child({ context: 'bound' }).info('m', {
        get x(): string {
          throw new Error('secret=s3cr3t');
        },
      }),
    );

    expect(times(out.raw, 'context'), out.raw).toBe(1);
    expect(out.json).toEqual({ ...head, context: '[unserializable]' });
    expect(out.console, out.printed).toEqual({ context: '[unserializable]' });
    expect(out.raw + out.printed).not.toContain('s3cr3t');
    expect(out.channel).toBeUndefined();
    expect(out.consoleChannel).toBeUndefined();
  });

  it("does not let a binding of undefined hide the parent's value or the request's id", async () => {
    const out = await both((logger) =>
      runWithRequest({ requestId: 'req-1' }, () =>
        logger.child({ k: 'parent' }).child({ k: undefined, requestId: undefined }).info('m'),
      ),
    );

    expect(out.console, out.printed).toEqual({ k: 'parent', requestId: 'req-1' });
    expect(out.json).toEqual({ ...head, k: 'parent', requestId: 'req-1' });
  });

  it("does not let a binding of a function or a symbol hide the parent's value", async () => {
    const out = await both((logger) =>
      logger
        .child({ f: 'parent', s: 'parent' })
        .child({ f: () => 'x', s: Symbol('x') })
        .info('m'),
    );

    expect(out.json, out.raw).toEqual({ ...head, f: 'parent', s: 'parent' });
    expect(out.console, out.printed).toEqual({ f: 'parent', s: 'parent' });
  });

  it('renames level when the literal context.level next to it is undefined', async () => {
    const out = await both((logger) => logger.child({ 'context.level': undefined, level: 'L' }).info('m'));

    expect(out.json, out.raw).toEqual({ ...head, 'context.level': 'L' });
    expect(out.console, out.printed).toEqual({ 'context.level': 'L' });
  });

  it("keeps the parent's value when the toJSON of a child's binding returns undefined", async () => {
    const out = await both((logger) =>
      logger
        .child({ k: 'parent' })
        .child({ k: { toJSON: () => undefined } })
        .info('m'),
    );

    expect(out.json, out.raw).toEqual({ ...head, k: 'parent' });
    expect(out.console, out.printed).toEqual({ k: 'parent' });
  });

  it("redacts a binding's name before it is renamed, on both loggers", async () => {
    const out = await both(
      (logger) => logger.child({ msg: 'bound-s3cret' }).info('m'),
      (app) => app.container.make(Redactor).addKeys('msg'),
    );

    expect(out.json, out.raw).toEqual({ ...head, 'context.msg': '[redacted]' });
    expect(out.console, out.printed).toEqual({ 'context.msg': '[redacted]' });
  });

  it('writes bindings named serializers and hasOwnProperty, and child() does not throw', async () => {
    const out = await both((logger) => {
      let child = logger;

      expect(() => (child = logger.child({ serializers: 's' }).child({ hasOwnProperty: 'h' }))).not.toThrow();
      child.info('m');
    });

    expect(out.json, out.raw).toEqual({ ...head, serializers: 's', hasOwnProperty: 'h' });
  });

  it("keeps the name of a call's channel when the logger is not bound with one", async () => {
    const plain = await both((logger) => logger.info('m', { channel: 'x' }));
    const child = await both((logger) => logger.child({ job: 'j' }).info('m', { channel: 'x' }));

    expect(plain.json).toEqual({ ...head, channel: 'x' });
    expect(plain.console).toEqual({ channel: 'x' });
    expect(child.json).toEqual({ ...head, job: 'j', channel: 'x' });
    expect(child.console).toEqual({ job: 'j', channel: 'x' });
  });

  it("keeps the binding when the call's value is undefined; the log channel has the undefined", async () => {
    const out = await both((logger) => logger.child({ k: 'bind' }).info('m', { k: undefined }));

    expect(out.json).toEqual({ ...head, k: 'bind' });
    expect(out.console).toEqual({ k: 'bind' });
    for (const context of [out.channel, out.consoleChannel]) {
      expect(Object.hasOwn(context!, 'k')).toBe(true);
      expect(context!.k).toBeUndefined();
    }
  });

  it("writes a call's task as context.task on a logger bound with task; the log channel keeps the name", async () => {
    const out = await both((logger) => logger.child({ task: 'bound' }).info('m', { task: 'forged' }));

    expect(out.json).toEqual({ ...head, task: 'bound', 'context.task': 'forged' });
    expect(out.console).toEqual({ task: 'bound', 'context.task': 'forged' });
    expect(out.channel).toEqual({ task: 'forged' });
    expect(out.consoleChannel).toEqual({ task: 'forged' });
  });

  it('writes a bound Buffer and Date as they were at child(), in JSON', async () => {
    const out = await both((logger) => {
      const buffer = Buffer.from('ab');
      const date = new Date(0);
      const child = logger.child({ buffer, date });

      buffer.write('zz');
      date.setTime(1000);
      child.info('m');
    });

    expect(out.json).toEqual({ ...head, buffer: { type: 'Buffer', data: [97, 98] }, date: '1970-01-01T00:00:00.000Z' });
  });

  it('writes a bound object whose toJSON gives a bigint as it was at child(), every digit kept', async () => {
    const out = await both((logger) => {
      let state = 'then';
      const child = logger.child({ user: { toJSON: () => ({ id: 9007199254740993n, small: 1n, float: 1.5, state }) } });

      state = 'later';
      child.info('m');
    });

    expect(out.json.user, out.raw).toMatchObject({ small: 1, float: 1.5, state: 'then' });
    expect(out.raw).toContain('"id":9007199254740993');
  });

  it('loses only a bound value whose toJSON throws, and writes a bound bigint as digits', async () => {
    const out = await both((logger) =>
      logger
        .child({ parent: 'p' })
        .child({
          bad: {
            toJSON: () => {
              throw new Error('secret=s3cr3t');
            },
          },
          sibling: 's',
          big: { n: 1n },
        })
        .info('m'),
    );

    expect(out.json).toEqual({
      ...head,
      parent: 'p',
      bad: '[unserializable]',
      sibling: 's',
      big: { n: 1 },
    });
    expect(out.console, out.printed).toEqual({ parent: 'p', bad: '[unserializable]', sibling: 's', big: { n: '1' } });
    expect(out.raw + out.printed).not.toContain('s3cr3t');
  });

  it('writes the keys constructor and toString, and the log channel keeps an own __proto__', async () => {
    const context = () => JSON.parse('{"constructor":"a","toString":"b","__proto__":{"x":1}}') as LogContext;
    const out = await both((logger) => logger.child({ channel: 'http' }).info('m', context()));

    for (const line of [out.json, out.console]) {
      expect(Object.entries(line)).toEqual(
        expect.arrayContaining([
          ['constructor', 'a'],
          ['toString', 'b'],
          ['channel', 'http'],
        ]),
      );
    }

    for (const published of [out.channel, out.consoleChannel]) expect(Object.hasOwn(published!, '__proto__')).toBe(true);
  });

  it('reads nothing for a call below the level', () => {
    const raw: string[] = [];
    let reads = 0;
    const logger = createPinoLogger({ level: 'info', format: 'json' }, { destination: sink(raw) });

    const context = {
      get x() {
        reads += 1;

        return 1;
      },
    };
    const child = logger.child({ k: 1 });

    child.debug('m', context);
    expect(reads).toBe(0);
    expect(raw).toEqual([]);

    child.info('m', context);
    expect(reads).toBe(1);
    expect(raw).toHaveLength(1);
  });

  it('masks a name added with addKeys under context.channel too', async () => {
    const out = await both(
      (logger) => logger.child({ channel: 'http' }).info('m', { channel: 'called-s3cret' }),
      (app) => app.container.make(Redactor).addKeys('channel'),
    );

    const masked = { channel: '[redacted]', 'context.channel': '[redacted]' };

    expect(out.json, out.raw).toEqual({ ...head, ...masked });
    expect(out.console, out.printed).toEqual(masked);
  });

  it('lets a binding with a line break forge no line of a pretty logger', () => {
    const chunks: string[] = [];
    const logger = createPinoLogger(
      { level: 'info', format: 'pretty' },
      { destination: pinoPretty({ colorize: false, sync: true, destination: sink(chunks) }) },
    );
    const key = 'k\nFORGED-key';
    const child = logger.child({ [key]: 'v\nFORGED-value' });

    child.info('x');
    const alone = chunks.splice(0).join('');

    child.info('x', { [key]: 'call' });
    const again = chunks.join('');

    for (const text of [alone, again]) expect(text).not.toMatch(/^\s*FORGED/m);
    expect(alone).toContain('k\\nFORGED-key');
    expect(alone).toContain('v\\nFORGED-value');
    expect(again).toContain('call');
    expect(again).not.toContain('FORGED-value');
  });
});
