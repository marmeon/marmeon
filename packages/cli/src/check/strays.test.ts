import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Redactor } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../../scripts/test/temp-dir.js';
import { runAppChecks } from './app.ts';
import { SHUTDOWN_FAILURE, UNOWNED_FAILURE, type CheckReport, type StrayHold } from './report.ts';
import { strayWindow, UNSETTLED_WARNING } from './strays.ts';

type Event = 'unhandledRejection' | 'uncaughtException';
type Listener = (error: Error) => void;

const EVENTS: readonly Event[] = ['unhandledRejection', 'uncaughtException'];
const snapshot = () =>
  Object.fromEntries(EVENTS.map((event) => [event, process.listeners(event) as unknown as Listener[]])) as Record<
    Event,
    Listener[]
  >;
const counts = () => EVENTS.map((event) => process.listenerCount(event));

/**
 * The listeners added since `before`. They are called directly: `process.emit` would reach the listeners of the test runner too,
 * which report the failure as an error of the run.
 */
function added(before: Record<Event, Listener[]>, event: Event): Listener[] {
  return (process.listeners(event) as unknown as Listener[]).filter((listener) => !before[event].includes(listener));
}

const secret = 'postgres://app:p4ss@db/x';
// Built at run time; only the pattern of the app's redactor covers it.
const marker = ['st', 'ray', 'k3v9q0d2mz'].join('_');
const covered = () => new Redactor().addPatterns(/\bst_ray_[a-z0-9]{10}\b/);

describe('strayWindow', () => {
  it('returns the result of its work and the failures that came meanwhile, masked with the redactor it is given', async () => {
    const before = snapshot();
    const window = strayWindow('/srv/app');
    const watched = await window.watch(
      async () => {
        for (const listener of added(before, 'uncaughtException')) listener(new Error(`lost ${marker}`));

        return 'done';
      },
      async () => covered(),
    );

    expect(watched).toMatchObject({ ended: 'done', result: 'done' });
    const { warnings } = watched;

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(new RegExp(`^${UNOWNED_FAILURE}`));
    expect(warnings[0]).toContain('lost [redacted]');
    expect(warnings[0]).not.toContain(marker);
  });

  it('masks with the core lists alone when the redactor callback rejects', async () => {
    const before = snapshot();
    const { warnings } = await strayWindow('/srv/app').watch(
      async () => {
        for (const listener of added(before, 'uncaughtException')) listener(new Error(`lost ${secret}`));
      },
      () => Promise.reject(new Error('no redactor')),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('***');
    expect(warnings[0]).not.toContain('p4ss');
  });

  it('stops leaving failures aside when the work of aside rejects', async () => {
    const before = snapshot();
    const window = strayWindow('/srv/app');
    const { warnings } = await window.watch(
      async () => {
        await window.aside(() => Promise.reject(new Error('aside failed'))).catch(() => undefined);
        for (const listener of added(before, 'uncaughtException')) listener(new Error('after a rejected aside'));
      },
      async () => new Redactor(),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('after a rejected aside');
  });

  it('leaves a failure to the listeners of the work inside aside, and keeps one that comes after it', async () => {
    const before = snapshot();
    const window = strayWindow('/srv/app');
    const inside = await window.watch(
      () =>
        window.aside(async () => {
          for (const listener of added(before, 'unhandledRejection')) listener(new Error('inside'));
        }),
      async () => new Redactor(),
    );

    expect(inside.warnings).toHaveLength(0);

    const after = await window.watch(
      async () => {
        await window.aside(async () => undefined);
        for (const listener of added(before, 'unhandledRejection')) listener(new Error('after'));
      },
      async () => new Redactor(),
    );

    expect(after.warnings).toHaveLength(1);
    expect(after.warnings[0]).toContain('after');
  });

  it('says that its work never finished when the loop runs empty first, and keeps the failures it held', async () => {
    const before = snapshot();
    const emptyBefore = process.listeners('beforeExit');
    const watched = strayWindow('/srv/app').watch(
      () => new Promise<never>(() => undefined),
      async () => covered(),
    );

    for (const listener of added(before, 'uncaughtException')) listener(new Error(`lost ${marker}`));
    // Called directly: an `emit` would reach the listeners of the test runner too.
    for (const listener of process.listeners('beforeExit').filter((one) => !emptyBefore.includes(one))) listener(0);
    const { ended, warnings } = await watched;

    expect(ended).toBe('unsettled');
    expect(warnings).toEqual([expect.stringContaining('lost [redacted]'), UNSETTLED_WARNING]);
    expect(process.listeners('beforeExit')).toEqual(emptyBefore);
  });

  it('takes its listeners off again, when the work resolves and when it rejects', async () => {
    const start = counts();
    const window = strayWindow('/srv/app');

    await window.watch(
      async () => 1,
      async () => new Redactor(),
    );
    expect(counts()).toEqual(start);

    const threw = await window.watch(
      async () => {
        throw new Error('work failed');
      },
      async () => new Redactor(),
    );

    expect(threw).toMatchObject({ ended: 'threw' });
    expect(counts()).toEqual(start);
  });

  it('describes a throw of its work with the redactor it is given and keeps the failures it caught', async () => {
    const before = snapshot();
    const watched = await strayWindow('/srv/app').watch(
      async () => {
        for (const listener of added(before, 'uncaughtException')) listener(new Error(`lost ${marker}`));
        throw new Error(`failed ${marker}`);
      },
      async () => covered(),
    );

    expect(watched.ended).toBe('threw');
    if (watched.ended !== 'threw') return;
    expect(watched.failure).toContain('failed [redacted]');
    expect(watched.warnings).toEqual([expect.stringMatching(new RegExp(`^${UNOWNED_FAILURE}.*lost \\[redacted\\]`))]);
    expect(JSON.stringify(watched)).not.toContain(marker);
  });

  it('prefers the masking that runAppChecks last knew for a throw', async () => {
    const window = strayWindow('/srv/app');

    window.hold.mask = () => covered();
    const watched = await window.watch(
      async () => {
        throw new Error(`failed ${marker}`);
      },
      async () => new Redactor(),
    );

    expect(watched.ended).toBe('threw');
    expect(JSON.stringify(watched)).toContain('[redacted]');
    expect(JSON.stringify(watched)).not.toContain(marker);
  });

  it('keeps a named failure that runAppChecks held when its work throws, with the text of a held failure', async () => {
    const window = strayWindow('/srv/app');

    window.hold.strays.push({ name: 'boot', error: new Error(`held ${marker}`) });
    const watched = await window.watch(
      async () => {
        throw new Error(`failed ${marker}`);
      },
      async () => covered(),
    );

    expect(watched.ended).toBe('threw');
    expect(watched.warnings).toEqual(['Unhandled failure while boot ran: held [redacted]']);
    expect(window.hold.strays).toHaveLength(0);
  });

  it('describes what runAppChecks held when its work ends normally', async () => {
    const window = strayWindow('/srv/app');

    window.hold.strays.push({ name: 'boot', error: new Error(`held ${marker}`) });
    const watched = await window.watch(
      async () => 'done',
      async () => covered(),
    );

    expect(watched.ended).toBe('done');
    expect(watched.warnings).toEqual(['Unhandled failure while boot ran: held [redacted]']);
    expect(window.hold.strays).toHaveLength(0);
  });

  it('catches a work that throws synchronously', async () => {
    const watched = await strayWindow('/srv/app').watch(
      (() => {
        throw new Error('sync');
      }) as () => Promise<never>,
      async () => new Redactor(),
    );

    expect(watched.ended).toBe('threw');
  });
});

describe('strayWindow, for what a shutdown failed with', () => {
  const never = () => new Promise<never>(() => undefined);
  const done = async () => 'done';

  it('says a shutdown failure before the unsettled warning when the loop runs empty', async () => {
    const emptyBefore = process.listeners('beforeExit');
    const window = strayWindow('/srv/app');

    window.hold.shutdowns.push({ failures: [new Error('drain')], mask: new Redactor() });
    const watched = window.watch(never, async () => new Redactor());

    for (const listener of process.listeners('beforeExit').filter((one) => !emptyBefore.includes(one))) listener(0);

    expect((await watched).warnings).toEqual([`${SHUTDOWN_FAILURE}drain`, UNSETTLED_WARNING]);
    expect(window.hold.shutdowns).toHaveLength(0);
  });

  it('says a shutdown failure when the work threw', async () => {
    const window = strayWindow('/srv/app');

    window.hold.shutdowns.push({ failures: [new Error('drain')], mask: new Redactor() });
    const watched = await window.watch(
      async () => {
        throw new Error('boom');
      },
      async () => new Redactor(),
    );

    expect(watched).toEqual({ ended: 'threw', failure: 'boom', warnings: [`${SHUTDOWN_FAILURE}drain`] });
  });

  it('says the same shutdown failure of two apps once', async () => {
    const window = strayWindow('/srv/app');

    for (let app = 0; app < 2; app++) window.hold.shutdowns.push({ failures: [new Error('drain')], mask: new Redactor() });

    expect((await window.watch(done, async () => new Redactor())).warnings).toEqual([`${SHUTDOWN_FAILURE}drain`]);
  });

  it('masks a shutdown failure with the mask of its app and with the one known last', async () => {
    const own = ['own', 'k3v9q0d2mz'].join('_');
    const window = strayWindow('/srv/app');

    window.hold.mask = () => covered();
    window.hold.shutdowns.push({
      failures: [new Error(`drain ${own} and ${marker}`)],
      mask: new Redactor().addPatterns(/\bown_[a-z0-9]{10}\b/),
    });

    expect((await window.watch(done, async () => new Redactor())).warnings).toEqual([
      `${SHUTDOWN_FAILURE}drain [redacted] and [redacted]`,
    ]);
  });

  it('says that a failure could not be described when its message throws', async () => {
    const window = strayWindow('/srv/app');
    const error = new Error('drain');

    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('no');
      },
    });
    window.hold.shutdowns.push({ failures: [error], mask: new Redactor() });

    expect((await window.watch(done, async () => new Redactor())).warnings).toEqual([
      `${SHUTDOWN_FAILURE}the failure could not be described`,
    ]);
  });
});

describe('runAppChecks, for an app that did not load', () => {
  it('empties its hold when it ends, so a failure is said once', async () => {
    const root = tempDir('marmeon-strays-');
    const before = snapshot();
    const hold: StrayHold = { strays: [], shutdowns: [] };
    const warnings: string[] = [];
    const run = runAppChecks({
      root,
      build: new Error('did not load'),
      selected: ['boot'],
      reports: new Map(),
      warnings,
      hold,
    });

    for (const listener of added(before, 'uncaughtException')) listener(new Error('once'));
    expect(hold.strays).toHaveLength(1);
    expect(await run).toMatchObject({ unowned: 1 });
    expect(hold.strays).toHaveLength(0);
    expect(warnings).toHaveLength(1);
  });

  it('keeps a failure that comes before its redactor is known, masked, as one that belongs to no check', async () => {
    const root = tempDir('marmeon-strays-');

    // The redactor of an app that did not load comes from its definition: only this pattern covers the marker.
    mkdirSync(join(root, 'bootstrap'));
    writeFileSync(join(root, 'bootstrap/app.ts'), 'export default { redact: { patterns: [/\\bst_ray_[a-z0-9]{10}\\b/] } };\n');
    const before = snapshot();
    const reports = new Map<string, CheckReport>();
    const warnings: string[] = [];
    const run = runAppChecks({
      root,
      build: new Error('did not load'),
      selected: ['boot'],
      reports,
      warnings,
      hold: { strays: [], shutdowns: [] },
    });

    // Synchronously: no `await` of runAppChecks has passed yet.
    for (const listener of added(before, 'uncaughtException')) listener(new Error(`early ${marker}`));
    const { unowned } = await run;

    expect(unowned).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.startsWith(UNOWNED_FAILURE)).toBe(true);
    expect(warnings[0]).toContain('early');
    expect(warnings[0]).toContain('early [redacted]');
    expect(warnings[0]).not.toContain(marker);
    expect(reports.get('boot')?.status).toBe('failed');
  });
});
