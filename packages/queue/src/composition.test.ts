import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  applyBatchEvent,
  BATCH_FORMAT,
  BATCH_READERS,
  isCompositionId,
  MAX_BATCH_NAME,
  MAX_FLOW_CHILDREN,
  MAX_FLOW_DEPTH,
  MAX_FLOW_JOBS,
  MemberStateError,
  newBatchProblem,
  newBatchState,
  readBatchState,
  settlementEvent,
  settlementProblem,
  startBatch,
  toStoredBatch,
  withAvailableAt,
  type BatchEvent,
  type BatchState,
  type MemberState,
} from './composition.ts';
import type { NewBatch, StoredPush } from './driver.ts';

const FORMATS = new URL('./__fixtures__/formats/', import.meta.url);
const fixtures = (format: string) =>
  readdirSync(new URL(`${format}/`, FORMATS)).map((name) => ({
    name,
    text: readFileSync(new URL(`${format}/${name}`, FORMATS), 'utf8'),
  }));

const ID = '3f6c9a52-81d4-4b7e-a0c3-5e2d7b9f1a64';
const member = (n: number) => `b1a2c3d4-0000-4000-8000-${String(n).padStart(12, '0')}`;
const push = (label: string): StoredPush => ({ queue: 'follow', payload: label });
const labels = (pushed: readonly StoredPush[]) => pushed.map(({ payload }) => payload);

const batch = (extra: Partial<NewBatch> = {}): NewBatch => ({
  id: ID,
  kind: 'batch',
  total: 2,
  allowFailures: false,
  // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
  then: push('then'),
  catch: push('catch'),
  finally: push('finally'),
  ...extra,
});
const flow = (extra: Partial<NewBatch> = {}): NewBatch => ({
  id: ID,
  kind: 'flow',
  total: 2,
  allowFailures: false,
  members: Array.from({ length: extra.total ?? 2 }, (_, n) => ({ id: member(n + 1), job: 'test.child' })),
  parent: push('parent'),
  ...extra,
});

/** Applies the events in order, keeping the end state of each member the way a driver does; the continuations they queue, in order, the last state and the members. */
function play(
  start: BatchState,
  events: readonly BatchEvent[],
  at = 1000,
): { state: BatchState; queued: string[]; changes: boolean[]; members: Map<string, MemberState> } {
  let state = start;
  const queued: string[] = [];
  const changes: boolean[] = [];
  const members = new Map<string, MemberState>();

  // A flow has a pending entry for each of its members: member(1) to member(total).
  if (start.kind === 'flow') for (let n = 1; n <= start.totalJobs; n++) members.set(member(n), { state: 'pending' });
  for (const event of events) {
    const applied = applyBatchEvent(state, event, at, 'member' in event ? members.get(event.member) : undefined);

    state = applied.state;
    queued.push(...labels(applied.push));
    changes.push(applied.changed);
    if (applied.member !== undefined) {
      const { member: id, ...ended } = applied.member;

      members.set(id, ended);
    }
  }

  return { state, queued, changes, members };
}

const ok = (member_: number): BatchEvent => ({ type: 'succeeded', member: member(member_) });
const skip = (member_: number): BatchEvent => ({ type: 'skipped', member: member(member_) });
const fail = (member_: number): BatchEvent => ({ type: 'failed', member: member(member_), job: member(member_) });

describe('the rules of a batch', () => {
  it('queues then and finally when the last job succeeded, and not before', () => {
    const state = newBatchState(batch(), 1);

    expect(play(state, [ok(1)]).queued).toEqual([]);
    expect(play(state, [ok(1), ok(2)]).queued).toEqual(['then', 'finally']);
  });

  it('removes a continuation from the state once it is queued', () => {
    const { state } = play(newBatchState(batch(), 1), [ok(1), ok(2)]);

    expect(state).not.toHaveProperty('then');
    expect(state).not.toHaveProperty('finally');
    expect(state).toHaveProperty('catch');
    expect(state.finishedAt).toBe(1000);
  });

  it('queues catch at the first failure only and cancels when failures are not allowed', () => {
    const { state, queued } = play(newBatchState(batch(), 1), [fail(1), fail(2)]);

    expect(queued).toEqual(['catch', 'finally']);
    expect(state.cancelledAt).toBe(1000);
    expect(state.failedJobs).toBe(2);
  });

  it('goes on with allowFailures: finally when all ran, then never', () => {
    const { state, queued } = play(newBatchState(batch({ allowFailures: true, total: 3 }), 1), [fail(1), ok(2), ok(3)]);

    expect(queued).toEqual(['catch', 'finally']);
    expect(state.cancelledAt).toBeUndefined();
    expect(state).toHaveProperty('then');
  });

  it('counts a repeated failure of one member once and says nothing changed', () => {
    const { state, changes, queued } = play(newBatchState(batch({ total: 3, allowFailures: true }), 1), [fail(1), fail(1)]);

    expect(changes).toEqual([true, false]);
    expect(state.pendingJobs).toBe(3);
    expect(state.failedJobs).toBe(1);
    expect(queued).toEqual(['catch']);
  });

  it('lets a success after a failure of the same member lead to then, and finally not run again', () => {
    const { state, queued } = play(newBatchState(batch({ allowFailures: true }), 1), [fail(1), ok(2), ok(1)]);

    expect(queued).toEqual(['catch', 'finally', 'then']);
    expect(state.failedJobs).toBe(0);
    expect(state.pendingJobs).toBe(0);
  });

  it('does not queue then for a cancelled batch', () => {
    const { queued, changes } = play(newBatchState(batch(), 1), [{ type: 'cancelled' }, skip(1), skip(2)]);

    expect(changes).toEqual([true, true, true]);
    expect(queued).toEqual(['finally']);
  });

  it('refuses to cancel a cancelled batch and a batch that ran', () => {
    const cancelled = play(newBatchState(batch(), 1), [{ type: 'cancelled' }, { type: 'cancelled' }]);

    expect(cancelled.changes).toEqual([true, false]);
    const done = play(newBatchState(batch({ allowFailures: true }), 1), [fail(1), ok(2), { type: 'cancelled' }]);

    expect(done.changes).toEqual([true, true, false]);
    expect(done.state.cancelledAt).toBeUndefined();
  });

  it('adds jobs to an open batch and refuses it for a flow, a cancelled, a finished and a ran batch', () => {
    const open = applyBatchEvent(newBatchState(batch(), 1), { type: 'added', count: 3 }, 5, undefined);

    expect(open).toMatchObject({ changed: true, push: [], state: { totalJobs: 5, pendingJobs: 5 } });
    expect(applyBatchEvent(newBatchState(flow(), 1), { type: 'added', count: 1 }, 5, undefined).changed).toBe(false);
    expect(play(newBatchState(batch(), 1), [{ type: 'cancelled' }, { type: 'added', count: 1 }]).changes).toEqual([true, false]);
    expect(play(newBatchState(batch(), 1), [ok(1), ok(2), { type: 'added', count: 1 }]).changes).toEqual([true, true, false]);
    expect(
      play(newBatchState(batch({ allowFailures: true }), 1), [fail(1), fail(2), { type: 'added', count: 1 }]).changes,
    ).toEqual([true, true, false]);
    for (const count of [0, -1, 1.5, Number.NaN])
      expect(applyBatchEvent(newBatchState(batch(), 1), { type: 'added', count }, 5, undefined).changed).toBe(false);
  });

  it('ignores an event nothing is left for', () => {
    const { changes, state } = play(newBatchState(batch({ total: 1 }), 1), [ok(1), ok(2), fail(3)]);

    expect(changes).toEqual([true, false, false]);
    expect(state.pendingJobs).toBe(0);
  });

  it('counts a member once however often its job ends', () => {
    const start = newBatchState(batch({ total: 3, allowFailures: true }), 1);
    const twice = play(start, [ok(1), ok(1), skip(1)]);

    expect(twice.changes).toEqual([true, false, false]);
    expect(twice.state).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
    expect(twice.members.get(member(1))).toEqual({ state: 'done' });
    // A failure of a member that ended is not a failure.
    expect(play(start, [ok(1), fail(1)]).changes).toEqual([true, false]);
    expect(play(start, [skip(1), fail(1)]).state.failedJobs).toBe(0);
    // A success after a failure is a retry; a second success of that member is not.
    const retried = play(start, [fail(1), ok(1), ok(1), fail(1)]);

    expect(retried.changes).toEqual([true, true, false, false]);
    expect(retried.state).toMatchObject({ pendingJobs: 2, failedJobs: 0 });
    expect(retried.members.get(member(1))).toEqual({ state: 'done' });
  });

  it('keeps the pending count at or above the number of failed jobs', () => {
    const state = newBatchState(batch({ total: 2, allowFailures: true }), 1);
    // Every job that is left has failed: no further failure and no success of an unknown member counts.
    const played = play(state, [fail(1), fail(2), fail(3), ok(3)]);

    expect(played.changes).toEqual([true, true, false, false]);
    expect(played.state).toMatchObject({ pendingJobs: 2 });
    expect(played.state.failedJobs).toBe(2);
    expect([...played.members.keys()]).toEqual([member(1), member(2)]);
    expect(play(state, [ok(1), ok(2), ok(3)]).changes).toEqual([true, true, false]);
  });

  it('never returns a state it cannot read, whatever member state it is given', () => {
    const memberStates: (MemberState | undefined)[] = [
      undefined,
      { state: 'pending' },
      { state: 'done' },
      { state: 'failed', job: member(1) },
    ];
    const events: BatchEvent[] = [ok(1), skip(1), fail(1), { type: 'cancelled' }, { type: 'added', count: 2 }];
    let checked = 0;

    for (const kind of ['batch', 'flow'] as const) {
      for (const allowFailures of [false, true]) {
        for (const total of [0, 1, 2]) {
          for (let failedJobs = 0; failedJobs <= total; failedJobs++) {
            for (let pendingJobs = failedJobs; pendingJobs <= total; pendingJobs++) {
              const start: BatchState = {
                ...(kind === 'batch' ? newBatchState(batch({ allowFailures }), 1) : newBatchState(flow({ allowFailures }), 1)),
                totalJobs: total,
                pendingJobs,
                failedJobs,
              };

              for (const event of events) {
                for (const member_ of memberStates) {
                  const applied = applyBatchEvent(start, event, 9, member_);
                  const read = readBatchState(JSON.parse(JSON.stringify(applied.state)));

                  expect(read.reason, JSON.stringify({ kind, total, pendingJobs, failedJobs, event, member_ })).toBeUndefined();
                  if (!applied.changed) expect(applied.state).toBe(start);
                  checked++;
                }
              }
            }
          }
        }
      }
    }

    expect(checked).toBeGreaterThan(500);
  });

  it('leaves a batch alone for a failed member state that its counters do not know', () => {
    const start = newBatchState(batch({ allowFailures: true }), 1);

    expect(applyBatchEvent(start, ok(1), 9, { state: 'failed', job: member(1) }).changed).toBe(false);
    expect(applyBatchEvent({ ...start, pendingJobs: 0 }, ok(1), 9, { state: 'failed', job: member(1) }).changed).toBe(false);
  });

  it('throws for a member state it does not know, and returns nothing', () => {
    const start = newBatchState(batch({ allowFailures: true }), 1);

    for (const event of [ok(1), skip(1), fail(1)]) {
      for (const unknown of [{ state: 'running' }, { state: 'done ' }, {}, { state: 3 }]) {
        expect(() => applyBatchEvent(start, event, 9, unknown as unknown as MemberState)).toThrow(MemberStateError);
      }
    }

    // A cancel and an add look at no member.
    expect(applyBatchEvent(start, { type: 'cancelled' }, 9, { state: 'running' } as unknown as MemberState).changed).toBe(true);
  });

  it('ignores an event of a type it does not know', () => {
    const state = newBatchState(batch(), 1);

    expect(applyBatchEvent(state, { type: 'ended' } as unknown as BatchEvent, 5, undefined)).toEqual({
      state,
      push: [],
      changed: false,
    });
  });

  it('does not change the state it is given', () => {
    const state = newBatchState(batch(), 1);
    const before = JSON.stringify(state);

    applyBatchEvent(state, fail(1), 5, undefined);
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('the rules of a flow', () => {
  it('queues the parent at the first failed child, once', () => {
    const { queued, state } = play(newBatchState(flow({ total: 3 }), 1), [fail(1), skip(2), skip(3)]);

    expect(queued).toEqual(['parent']);
    expect(state.cancelledAt).toBe(1000);
  });

  it('queues the parent when the last child succeeded', () => {
    expect(play(newBatchState(flow(), 1), [ok(1)]).queued).toEqual([]);
    expect(play(newBatchState(flow(), 1), [ok(1), ok(2)]).queued).toEqual(['parent']);
  });

  it('waits with continue until every child ran', () => {
    const state = newBatchState(flow({ allowFailures: true }), 1);

    expect(play(state, [fail(1)]).queued).toEqual([]);
    expect(play(state, [fail(1), ok(2)]).queued).toEqual(['parent']);
    expect(play(state, [fail(1), fail(2)]).queued).toEqual(['parent']);
  });

  it('ignores an event of a job that is no member of the flow', () => {
    const { changes, state } = play(newBatchState(flow(), 1), [ok(9), fail(9), skip(9), ok(1)]);

    expect(changes).toEqual([false, false, false, true]);
    expect(state.pendingJobs).toBe(1);
  });

  it('queues the parent when it is cancelled, once', () => {
    const { queued, changes } = play(newBatchState(flow({ allowFailures: true }), 1), [
      { type: 'cancelled' },
      { type: 'cancelled' },
      skip(1),
    ]);

    expect(queued).toEqual(['parent']);
    expect(changes).toEqual([true, false, true]);
  });
});

describe('a new batch', () => {
  it('starts with every job pending and nothing failed', () => {
    expect(newBatchState(batch({ name: 'import' }), 7)).toMatchObject({
      v: BATCH_FORMAT,
      kind: 'batch',
      name: 'import',
      totalJobs: 2,
      pendingJobs: 2,
      failedJobs: 0,
      createdAt: 7,
    });
    expect(newBatchState(batch({ total: 0 }), 7)).not.toHaveProperty('finishedAt');
  });

  it('queues what is due for a batch of no job, at once: then and finally, or the parent', () => {
    const emptyBatch = startBatch(batch({ total: 0 }), 7);

    expect(labels(emptyBatch.push)).toEqual(['then', 'finally']);
    expect(emptyBatch.state).toMatchObject({ finishedAt: 7, pendingJobs: 0 });
    expect(emptyBatch.state).not.toHaveProperty('then');
    expect(emptyBatch.state).toHaveProperty('catch');
    const emptyFlow = startBatch(flow({ total: 0, members: [] }), 7);

    expect(labels(emptyFlow.push)).toEqual(['parent']);
    expect(emptyFlow.state).not.toHaveProperty('parent');
    expect(startBatch(batch(), 7).push).toEqual([]);
    expect(startBatch(batch(), 7).members).toEqual([]);
    expect(startBatch(flow({ total: 2 }), 7).members).toEqual(
      [member(1), member(2)].map((id) => ({ member: id, job: 'test.child', state: 'pending' })),
    );
    expect(toStoredBatch(startBatch(flow(), 7).state, [], [{ id: member(1), job: 'a', state: 'pending' }]).members).toEqual([
      { id: member(1), job: 'a', state: 'pending' },
    ]);
    expect(startBatch(batch(), 7).state).not.toHaveProperty('finishedAt');
  });

  it('refuses an id that is no UUID, a bad total and a long name, before it is stored', () => {
    expect(newBatchProblem(batch())).toBeUndefined();
    expect(newBatchProblem(batch({ id: 'x' }))).toMatch(/UUID/);
    expect(newBatchProblem(batch({ id: ID.toUpperCase() }))).toMatch(/UUID/);
    for (const total of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(newBatchProblem(batch({ total }))).toMatch(/total/);
    expect(newBatchProblem(batch({ name: 'x'.repeat(MAX_BATCH_NAME) }))).toBeUndefined();
    expect(newBatchProblem(batch({ name: 'x'.repeat(MAX_BATCH_NAME + 1) }))).toMatch(/name/);
    expect(
      newBatchProblem(
        flow({
          members: [
            { id: '../x', job: 'a' },
            { id: member(2), job: 'a' },
          ],
        }),
      ),
    ).toMatch(/member/);
    expect(newBatchProblem(flow())).toBeUndefined();
    expect(newBatchProblem(flow({ members: undefined }))).toMatch(/needs its members/);
    expect(newBatchProblem(flow({ members: [{ id: member(1), job: 'a' }] }))).toMatch(/as many members as its total/);
    expect(
      newBatchProblem(
        flow({
          members: [
            { id: member(1), job: 'a' },
            { id: member(1), job: 'a' },
          ],
        }),
      ),
    ).toMatch(/appears once/);
    expect(
      newBatchProblem(
        flow({
          total: MAX_FLOW_CHILDREN + 1,
          members: Array.from({ length: MAX_FLOW_CHILDREN + 1 }, (_, n) => ({ id: crypto.randomUUID(), job: `j${n}` })),
        }),
      ),
    ).toMatch(/at most 1000 children/);
    expect(
      newBatchProblem(
        flow({
          total: MAX_FLOW_CHILDREN,
          members: Array.from({ length: MAX_FLOW_CHILDREN }, (_, n) => ({ id: crypto.randomUUID(), job: `j${n}` })),
        }),
      ),
    ).toBeUndefined();
    expect(
      newBatchProblem(
        flow({
          members: [
            { id: member(1), job: 'a' },
            { id: member(2), job: 5 as unknown as string },
          ],
        }),
      ),
    ).toMatch(/job name/);
    expect(newBatchProblem(batch({ members: [{ id: member(1), job: 'a' }] }))).toMatch(/Only a flow/);
    expect(newBatchProblem(batch({ kind: 'queue' as unknown as 'batch' }))).toMatch(/batch or a flow/);
    expect(newBatchProblem(batch({ name: 5 as unknown as string }))).toMatch(/name/);
    // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
    expect(newBatchProblem(batch({ then: { queue: 'q', payload: 'p', priority: 1.5 } }))).toMatch(/then/);
    expect(newBatchProblem(batch({ catch: { queue: 'q', payload: 'p', priority: 1001 } }))).toMatch(/catch/);
    expect(newBatchProblem(batch({ finally: { queue: 'q', payload: 'p', priority: -1000 } }))).toBeUndefined();
    expect(newBatchProblem(batch({ allowFailures: 'yes' as unknown as boolean }))).toMatch(/allowFailures/);
    expect(newBatchProblem(null as unknown as NewBatch)).toBeDefined();
    expect(() => newBatchState(batch({ id: 'x' }), 1)).toThrow();
  });

  it('has the limits of a flow', () => {
    expect([MAX_FLOW_DEPTH, MAX_FLOW_CHILDREN, MAX_FLOW_JOBS, MAX_BATCH_NAME]).toEqual([10, 1000, 10_000, 255]);
  });
});

describe('the format of a stored batch', () => {
  it('reads every fixture of the format', () => {
    const files = fixtures('batch');

    expect(files.map(({ name }) => name)).toContain('v1.json');
    for (const { name, text } of files) {
      const read = readBatchState(JSON.parse(text));

      expect(read.reason, name).toBeUndefined();
      expect(read.state, name).toMatchObject({ v: BATCH_FORMAT });
    }

    const state = readBatchState(JSON.parse(files.find(({ name }) => name === 'v1.json')!.text)).state!;

    expect(state).toMatchObject({
      kind: 'flow',
      totalJobs: 3,
      pendingJobs: 2,
      allowFailures: true,
      parent: { queue: 'default', priority: -5 },
    });
    expect(state).not.toHaveProperty('members');
    expect(toStoredBatch(state, [member(2)], undefined)).toMatchObject({ failedJobs: 1, failedJobIds: [member(2)] });
    expect(state).not.toHaveProperty('failed');
    expect(state).not.toHaveProperty('done');
  });

  it('reads the fixture of a flow whose parent ended, and a stored batch without parentSettledAt as before', () => {
    const state = readBatchState(
      JSON.parse(fixtures('batch').find(({ name }) => name === 'v1-parent-settled.json')!.text),
    ).state!;

    expect(state).toMatchObject({ kind: 'flow', finishedAt: 1790000006000, parentSettledAt: 1790000008000 });
    expect(readBatchState(JSON.parse(fixtures('batch').find(({ name }) => name === 'v1.json')!.text)).state).not.toHaveProperty(
      'parentSettledAt',
    );
    for (const bad of ['x', -1, 1.5, null])
      expect(readBatchState({ ...JSON.parse(fixtures('batch')[0]!.text), parentSettledAt: bad }).reason).toBe(
        'parentSettledAt is not a time',
      );
    expect(
      readBatchState(JSON.parse(fixtures('batch').find(({ name }) => name === 'v1-parent-failed.json')!.text)).state,
    ).toMatchObject({ kind: 'flow', parentFailedAt: 1790000010000 });
    for (const bad of ['x', -1, 1.5, null])
      expect(readBatchState({ ...JSON.parse(fixtures('batch')[0]!.text), parentFailedAt: bad }).reason).toBe(
        'parentFailedAt is not a time',
      );
  });

  it('reads what it writes', () => {
    const { state } = play(newBatchState(batch({ name: 'x', allowFailures: true }), 1), [fail(1)]);

    expect(readBatchState(JSON.parse(JSON.stringify(state))).state).toEqual(state);
  });

  it('refuses a version it does not know, and a version that is missing, with the reason', () => {
    const v1 = JSON.parse(fixtures('batch')[0]!.text) as Record<string, unknown>;

    for (const v of [2, 0, '1', undefined, null]) {
      const read = readBatchState({ ...v1, v });

      expect(read.state).toBeUndefined();
      expect(read.reason).toMatch(/format version/);
    }

    expect(readBatchState({ ...v1, v: 2 }).reason).toContain('version is 2');
  });

  it('refuses a structure that does not fit, instead of defaulting', () => {
    const v1 = JSON.parse(fixtures('batch')[0]!.text) as Record<string, unknown>;
    const broken: Record<string, unknown>[] = [
      { ...v1, id: '../x' },
      { ...v1, kind: 'queue' },
      { ...v1, totalJobs: '3' },
      { ...v1, pendingJobs: -1 },
      { ...v1, allowFailures: undefined },
      { ...v1, parent: { queue: 1 } },
      { ...v1, cancelledAt: 'now' },
      { ...v1, name: 5 },
      { ...v1, finishedAt: 'later' },
      { ...v1, parent: { queue: 'default', payload: 'p', priority: 'high' } },
      { ...v1, parent: { queue: 'default', payload: 'p', priority: 1.5 } },
      { ...v1, parent: { queue: 'default', payload: 'p', priority: 1001 } },
      { ...v1, parent: { queue: 7, payload: 'p' } },
      { ...v1, failedJobs: undefined },
      { ...v1, failedJobs: -1 },
      { ...v1, failedJobs: 9 },
      { ...v1, createdAt: 1.5 },
    ];

    for (const value of broken) expect(readBatchState(value).state, JSON.stringify(value).slice(0, 60)).toBeUndefined();
    for (const value of [null, 3, 'x', [], undefined]) expect(readBatchState(value).state).toBeUndefined();
  });

  it('reads the fixture of a batch with its continuations and what it settled', () => {
    const state = readBatchState(JSON.parse(fixtures('batch').find(({ name }) => name === 'v1-batch.json')!.text)).state!;

    expect(state).toMatchObject({
      kind: 'batch',
      name: 'send-newsletter',
      totalJobs: 3,
      pendingJobs: 1,
      allowFailures: false,
      createdAt: 1790000000000,
      cancelledAt: 1790000005000,
      finishedAt: 1790000009000,
      failedJobs: 1,
      // oxlint-disable-next-line unicorn/no-thenable -- `then` names the job a batch queues when it succeeded
      then: { queue: 'default' },
      catch: { queue: 'default', priority: 3 },
      finally: { queue: 'mail' },
    });
    expect(state).not.toHaveProperty('members');
    expect(toStoredBatch(state, [member(2)], undefined)).toMatchObject({ failedJobs: 1, cancelledAt: 1790000005000 });
    for (const continuation of [state.then, state.catch, state.finally])
      expect(JSON.parse(continuation!.payload)).toMatchObject({ v: 1, job: 'test.welcome' });
  });

  it('reads a version through its reader only: a synthetic next version is read, the one after is refused', () => {
    const v1 = JSON.parse(fixtures('batch')[0]!.text) as Record<string, unknown>;

    expect(Object.keys(BATCH_READERS)).toEqual(['1']);
    BATCH_READERS[2] = (json) => BATCH_READERS[1]!({ ...json, v: 1 });
    try {
      expect(readBatchState({ ...v1, v: 2 }).state).toMatchObject({ id: v1.id, v: 1 });
      expect(readBatchState({ ...v1, v: 3 }).reason).toMatch(/version is 3; this release reads versions 1, 2/);
    } finally {
      delete BATCH_READERS[2];
    }

    expect(readBatchState({ ...v1, v: 2 }).state).toBeUndefined();
  });

  it('keeps payloads out of the batch an app sees', () => {
    const stored = toStoredBatch(newBatchState(batch(), 1), [], undefined);

    expect(JSON.stringify(stored)).not.toContain('"then"');
    expect(stored).toEqual({
      v: 1,
      id: ID,
      kind: 'batch',
      totalJobs: 2,
      pendingJobs: 2,
      failedJobs: 0,
      failedJobIds: [],
      allowFailures: false,
      createdAt: 1,
    });
  });
});

describe('ids', () => {
  it('are lowercase UUIDs', () => {
    expect(isCompositionId(crypto.randomUUID())).toBe(true);
    for (const value of ['', 'x', ID.toUpperCase(), `${ID}\n`, ` ${ID}`, `${ID}x`, ID.replaceAll('-', ''), 5, undefined, null])
      expect(isCompositionId(value), String(value)).toBe(false);
  });
});

describe('withAvailableAt', () => {
  it('writes the time into the record and leaves the rest as it is', () => {
    expect(JSON.parse(withAvailableAt(JSON.stringify({ v: 1, job: 'a', availableAt: 5, data: { n: 1 } }), 99))).toEqual({
      v: 1,
      job: 'a',
      availableAt: 99,
      data: { n: 1 },
    });
    expect(JSON.parse(withAvailableAt('{"v":1}', 7))).toEqual({ v: 1, availableAt: 7 });
  });

  it('returns what is no JSON object as it is', () => {
    for (const payload of ['not json', '[1]', '3', 'null', '']) expect(withAvailableAt(payload, 9)).toBe(payload);
  });
});

describe('a settlement', () => {
  const valid = {
    batch: { id: ID, member: member(1), outcome: 'succeeded' as const, job: member(1) },
    result: { id: member(1), job: 'test.child', value: '{}', expiresAt: 5, batch: ID },
  };

  it('is valid with a batch, a result, both or neither', () => {
    expect(settlementProblem(valid)).toBeUndefined();
    expect(settlementProblem({ batch: valid.batch })).toBeUndefined();
    expect(settlementProblem({ result: { ...valid.result, batch: undefined } })).toBeUndefined();
    expect(settlementProblem({})).toBeUndefined();
    expect(settlementProblem(undefined)).toBeUndefined();
  });

  it('is refused for an id that is no UUID, an unknown outcome and a result of another batch', () => {
    const bad: Record<string, unknown>[] = [
      { batch: { ...valid.batch, id: '../x' } },
      { batch: { ...valid.batch, member: 'm' } },
      { batch: { ...valid.batch, job: ID.toUpperCase() } },
      { batch: { ...valid.batch, outcome: 'done' } },
      { batch: 'x' },
      { result: { ...valid.result, id: 'r' } },
      { result: { ...valid.result, batch: 'b' } },
      { batch: valid.batch, result: { ...valid.result, batch: member(5) } },
      { result: { ...valid.result, value: 5 } },
      { result: { ...valid.result, job: undefined } },
      { result: { ...valid.result, expiresAt: Number.NaN } },
      { result: { ...valid.result, expiresAt: '5' } },
    ];

    for (const settlement of bad) expect(settlementProblem(settlement as never), JSON.stringify(settlement)).toBeDefined();
  });

  it('stands for the event of its outcome', () => {
    expect(settlementEvent(valid.batch)).toEqual({ type: 'succeeded', member: member(1) });
    expect(settlementEvent({ ...valid.batch, outcome: 'skipped' })).toEqual({ type: 'skipped', member: member(1) });
    expect(settlementEvent({ ...valid.batch, outcome: 'failed' })).toEqual({ type: 'failed', member: member(1), job: member(1) });
  });
});
