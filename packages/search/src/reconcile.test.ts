import { describe, expect, it } from 'vitest';
import type { ReadResult } from './search.ts';
import { MAX_WRITES, reconcile, sameRead, unvouched, type ReconcileSteps } from './reconcile.ts';

function result(title: string, { removed = [] as Array<number | string> } = {}): ReadResult {
  return { documents: [{ key: 1, locale: null, fields: { title }, filters: {} }], removed, failed: [] };
}

/** Steps over a scripted list of reads; every call lands in `events`, every written read in `written`. */
function script(reads: ReadResult[], extra: Partial<ReconcileSteps> = {}) {
  const events: string[] = [];
  const written: ReadResult[] = [];
  const exhausted = new Error('exhausted');
  let next = 0;
  const steps: ReconcileSteps = {
    subject: 'search.index() of "pages"',
    write: async (found) => {
      events.push('write');
      written.push(found);
    },
    read: async () => {
      events.push('read');

      return reads[next++]!;
    },
    afterWrite: () => {
      events.push('afterWrite');
    },
    beforeRewrite: () => {
      events.push('beforeRewrite');
    },
    exhausted: () => exhausted,
    ...extra,
  };

  return { steps, events, written, exhausted };
}

describe('reconcile()', () => {
  it('writes once and reads once when the read again matches, and returns the read it wrote', async () => {
    const first = result('A');
    const { steps, events, written } = script([result('A')]);

    expect(await reconcile(first, steps)).toBe(first);
    expect(events).toEqual(['write', 'afterWrite', 'read']);
    expect(written).toEqual([first]);
  });

  it('writes the read again when the rows changed once, and returns that read', async () => {
    const second = result('B');
    const { steps, events, written } = script([second, result('B')]);

    expect(await reconcile(result('A'), steps)).toBe(second);
    expect(events).toEqual(['write', 'afterWrite', 'read', 'beforeRewrite', 'write', 'afterWrite', 'read']);
    expect(written[1]).toBe(second);
  });

  it('throws what exhausted() returned after the delete that follows its last write, with the hook before it', async () => {
    const reads = [result('1'), result('2'), result('3')];
    const { steps, events, written, exhausted } = script(reads);
    const first = result('0');

    await expect(reconcile(first, steps)).rejects.toBe(exhausted);
    expect(written).toEqual([first, reads[0], reads[1], { documents: [], removed: [1], failed: [] }]);
    expect(events.filter((event) => event === 'write')).toHaveLength(MAX_WRITES + 1);
    expect(events.filter((event) => event === 'read')).toHaveLength(MAX_WRITES);
    expect(events.filter((event) => event === 'beforeRewrite')).toHaveLength(MAX_WRITES);
    expect(events.slice(-3)).toEqual(['read', 'beforeRewrite', 'write']);
  });

  it('stops before the read when afterWrite throws, and passes its error on', async () => {
    const stop = new Error('stop');
    const { steps, events } = script([result('A')], {
      afterWrite: () => {
        throw stop;
      },
    });

    await expect(reconcile(result('A'), steps)).rejects.toBe(stop);
    expect(events).toEqual(['write']);
  });

  it('stops without a read when a write that holds no document rejects, and passes its error on', async () => {
    const broken = new Error('broken');
    let writes = 0;
    const { steps, events } = script([result('A')], {
      write: async () => {
        writes++;
        throw broken;
      },
    });

    await expect(reconcile({ documents: [], removed: [1], failed: [] }, steps)).rejects.toBe(broken);
    expect(writes).toBe(1);
    expect(events).toEqual([]);
  });

  it('writes no second time when beforeRewrite throws', async () => {
    const late = new Error('late');
    const { steps, events } = script([result('B')], {
      beforeRewrite: () => {
        throw late;
      },
    });

    await expect(reconcile(result('A'), steps)).rejects.toBe(late);
    expect(events).toEqual(['write', 'afterWrite', 'read']);
  });

  describe('when it gives up on a read that differed', () => {
    const gone = (title: string, ...removed: number[]): ReadResult => ({ ...result(title), removed });
    const withFilter = (key: number, audience: string): ReadResult['documents'][number] => ({
      key,
      locale: null,
      fields: { title: `T${key}` },
      filters: { audience },
    });
    const only = (...documents: ReadResult['documents']): ReadResult => ({ documents, removed: [], failed: [] });

    it('writes the removals of the last read before it throws what exhausted() returned', async () => {
      const reads = [result('1'), result('2'), gone('3', 7, 8)];
      const { steps, events, written, exhausted } = script(reads);

      await expect(reconcile(result('0'), steps)).rejects.toBe(exhausted);
      expect(written).toHaveLength(MAX_WRITES + 1);
      expect(written.at(-1)?.documents).toEqual([]);
      expect(written.at(-1)?.removed).toEqual(expect.arrayContaining([7, 8, 1]));
      expect(events.slice(-3)).toEqual(['read', 'beforeRewrite', 'write']);
    });

    it('writes nothing when beforeRewrite throws after a read with removals, and passes its error on', async () => {
      const late = new Error('late');
      const { steps, events, written } = script([gone('B', 5)], {
        beforeRewrite: () => {
          throw late;
        },
      });

      await expect(reconcile(result('A'), steps)).rejects.toBe(late);
      expect(written).toHaveLength(1);
      expect(events).toEqual(['write', 'afterWrite', 'read']);
    });

    it('writes no delete after the last write when beforeRewrite throws, and throws its error instead of exhausted()', async () => {
      const late = new Error('late');
      let calls = 0;
      const { steps, written } = script([result('1'), result('2'), gone('3', 7)], {
        beforeRewrite: () => {
          if (++calls === MAX_WRITES) throw late;
        },
      });

      await expect(reconcile(result('0'), steps)).rejects.toBe(late);
      expect(written).toHaveLength(MAX_WRITES);
    });

    it('does not call beforeRewrite for the last read when there is nothing to delete', async () => {
      const late = new Error('late');
      let calls = 0;
      const doc = (title: string) => withFilter(1, title);
      const reads = [only(doc('Y')), only(doc('T')), only(doc('T'), withFilter(2, 'public'))];
      const { steps, written, exhausted } = script(reads, {
        beforeRewrite: () => {
          if (++calls === MAX_WRITES) throw late;
        },
      });

      await expect(reconcile(only(doc('X')), steps)).rejects.toBe(exhausted);
      expect(calls).toBe(MAX_WRITES - 1);
      expect(written).toHaveLength(MAX_WRITES);
    });

    it('throws an AggregateError of both when the delete fails', async () => {
      const broken = new Error('broken');
      let writes = 0;
      const { steps, exhausted } = script([result('1'), result('2'), gone('3', 7)], {
        write: async () => {
          if (++writes > MAX_WRITES) throw broken;
        },
      });
      const error = await reconcile(result('0'), steps).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AggregateError);
      expect((error as AggregateError).errors).toEqual([exhausted, broken]);
    });

    it('deletes the key whose document changed in the last read, and keeps out the ones that are the same', async () => {
      const reads = [
        only(withFilter(1, 'public'), withFilter(2, 'public')),
        only(withFilter(1, 'members'), withFilter(2, 'public')),
        only(withFilter(1, 'staff'), withFilter(2, 'public')),
      ];
      const { steps, written } = script(reads);

      await expect(reconcile(only(withFilter(1, 'x'), withFilter(2, 'public')), steps)).rejects.toThrow('exhausted');
      expect(written.at(-1)).toEqual({ documents: [], removed: [1], failed: [] });
    });

    it('deletes nothing for keys that match in the last read, filters in another key order included, and for a row that appeared', async () => {
      const doc = (title: string, filters: Record<string, string>): ReadResult['documents'][number] => ({
        key: 1,
        locale: null,
        fields: { title },
        filters,
      });
      const reads = [
        only(doc('Y', { a: '1', b: '2' })),
        only(doc('T', { a: '1', b: '2' })),
        only(doc('T', { b: '2', a: '1' }), withFilter(2, 'public')),
      ];
      const { steps, written, exhausted } = script(reads);

      await expect(reconcile(only(doc('X', { a: '1', b: '2' })), steps)).rejects.toBe(exhausted);
      // Key 2 was never written and key 1 is the same in every read: no delete follows the three writes.
      expect(written).toHaveLength(MAX_WRITES);
    });
  });
});

describe('when the read again or a further write fails', () => {
  const document = (key: number, title: string): ReadResult['documents'][number] => ({
    key,
    locale: null,
    fields: { title },
    filters: {},
  });
  const only = (...documents: ReadResult['documents']): ReadResult => ({ documents, removed: [], failed: [] });

  it('deletes the documents of the last write, after the hook, when the read again throws, and throws the error of the read', async () => {
    const readError = new Error('database down');
    const { steps, events, written } = script([], {
      read: async () => {
        throw readError;
      },
    });
    const first = result('A');

    await expect(reconcile(first, steps)).rejects.toBe(readError);
    expect(events).toEqual(['write', 'afterWrite', 'beforeRewrite', 'write']);
    expect(written).toEqual([first, { documents: [], removed: [1], failed: [] }]);
  });

  it('deletes nothing and runs no hook when the read again throws after a write that held no documents', async () => {
    const readError = new Error('database down');
    const { steps, events } = script([], {
      read: async () => {
        throw readError;
      },
    });

    await expect(reconcile({ documents: [], removed: [1], failed: [] }, steps)).rejects.toBe(readError);
    expect(events).toEqual(['write', 'afterWrite']);
  });

  it('deletes only the keys of the last write when the read again throws in the second round', async () => {
    const readError = new Error('database down');
    const { steps, written } = script([only(document(2, 'B'))]);
    let reads = 0;
    const read = steps.read;

    await expect(
      reconcile(only(document(1, 'A')), {
        ...steps,
        read: async () => {
          if (reads++ === 0) return read();

          throw readError;
        },
      }),
    ).rejects.toBe(readError);
    expect(written).toEqual([only(document(1, 'A')), only(document(2, 'B')), { documents: [], removed: [2], failed: [] }]);
  });

  it('throws an AggregateError of the read error and the delete error when the delete after the failed read fails too', async () => {
    const readError = new Error('database down');
    const deleteError = new Error('driver down');
    let writes = 0;
    const { steps } = script([], {
      write: async () => {
        if (writes++ > 0) throw deleteError;
      },
      read: async () => {
        throw readError;
      },
    });
    const error = await reconcile(result('A'), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([readError, deleteError]);
  });

  it('deletes nothing and throws an AggregateError of the read error and the hook error when beforeRewrite throws', async () => {
    const readError = new Error('database down');
    const hookError = new Error('past the deadline');
    const { steps, written } = script([], {
      read: async () => {
        throw readError;
      },
      beforeRewrite: () => {
        throw hookError;
      },
    });
    const error = await reconcile(result('A'), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([readError, hookError]);
    expect(written).toHaveLength(1);
  });

  it('names the call in the AggregateError of a failed read and a failed delete', async () => {
    let writes = 0;
    const { steps } = script([], {
      write: async () => {
        if (writes++ > 0) throw new Error('driver down');
      },
      read: async () => {
        throw new Error('database down');
      },
    });
    const error = await reconcile(result('A'), steps).catch((caught: unknown) => caught);

    expect((error as AggregateError).message).toContain('search.index() of "pages"');
  });
});

describe('when a write fails', () => {
  const document = (key: number, title: string): ReadResult['documents'][number] => ({
    key,
    locale: null,
    fields: { title },
    filters: {},
  });
  const only = (...documents: ReadResult['documents']): ReadResult => ({ documents, removed: [], failed: [] });

  /** Steps whose write number `failAt` (1-based) throws, and whose reads come from `reads`. */
  function failing(failAt: number, reads: (ReadResult | Error)[], extra: Partial<ReconcileSteps> = {}) {
    const writeError = new Error('timeout after applying');
    const written: ReadResult[] = [];
    const events: string[] = [];
    let next = 0;
    const steps: ReconcileSteps = {
      subject: 'search.index() of "pages"',
      write: async (found) => {
        written.push(found);
        events.push('write');
        if (written.length === failAt) throw writeError;
      },
      read: async () => {
        events.push('read');
        const item = reads[next++]!;

        if (item instanceof Error) throw item;

        return item;
      },
      beforeRewrite: () => {
        events.push('beforeRewrite');
      },
      exhausted: () => new Error('exhausted'),
      ...extra,
    };

    return { steps, written, events, writeError };
  }

  it('deletes only the keys whose document the rows no longer vouch for when the first write lands and throws', async () => {
    const first = only(document(1, 'A'), document(2, 'B'));
    // Row 1 changed meanwhile, row 2 did not.
    const { steps, written, writeError } = failing(1, [only(document(1, 'A2'), document(2, 'B'))]);

    await expect(reconcile(first, steps)).rejects.toBe(writeError);
    expect(written).toEqual([first, { documents: [], removed: [1], failed: [] }]);
  });

  it('deletes nothing and throws the error of the write as it is when the rows still vouch for every document', async () => {
    const first = only(document(1, 'A'));
    const { steps, written, events, writeError } = failing(1, [only(document(1, 'A'))]);

    await expect(reconcile(first, steps)).rejects.toBe(writeError);
    expect(written).toEqual([first]);
    expect(events).toEqual(['write', 'read']);
  });

  it('reads no rows and deletes nothing when the failed write holds no document and the one before did not either', async () => {
    const { steps, events, writeError } = failing(1, []);

    await expect(reconcile({ documents: [], removed: [1], failed: [] }, steps)).rejects.toBe(writeError);
    expect(events).toEqual(['write']);
  });

  it('deletes a document the rows refuse that an earlier write left, when the first write is a write of another document', async () => {
    const first = only(document(1, 'A'));
    // The read again after write 1 differs (a second row appears), write 2 fails; row 1 is refused by now.
    const second = only(document(2, 'B'));
    const { steps, written, writeError } = failing(2, [second, only(document(2, 'B'))]);

    await expect(reconcile(first, steps)).rejects.toBe(writeError);
    // Document 1 of the write before is not in the rows any more; document 2 is vouched for.
    expect(written.at(-1)).toEqual({ documents: [], removed: [1], failed: [] });
  });

  it('deletes every key of both writes and throws an AggregateError of both errors when the read after the failed write throws', async () => {
    const readError = new Error('database down');
    const { steps, written, writeError } = failing(1, [readError]);
    const error = await reconcile(only(document(1, 'A'), document(2, 'B')), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([writeError, readError]);
    expect(written.at(-1)).toEqual({ documents: [], removed: [1, 2], failed: [] });
  });

  it('deletes the keys of both writes when a further write fails and the read after it throws', async () => {
    const readError = new Error('database down');
    // Read 1 (after write 1) differs, so write 2 runs with another key; write 2 fails and the next read throws.
    const { steps, written, writeError } = failing(2, [only(document(2, 'B')), readError]);
    const error = await reconcile(only(document(1, 'A')), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([writeError, readError]);
    expect(written).toHaveLength(3);
    expect(written[2]).toEqual({ documents: [], removed: [2, 1], failed: [] });
  });

  it('deletes a key whose document the write before it had other rows for, even when the failed write and the read agree', async () => {
    // Write 1 held A, the read after it showed A2, write 2 (A2) fails without landing, and the read still shows A2:
    // the index may still hold A, which the rows no longer vouch for.
    const { steps, written, writeError } = failing(2, [only(document(1, 'A2')), only(document(1, 'A2'))]);

    await expect(reconcile(only(document(1, 'A')), steps)).rejects.toBe(writeError);
    expect(written.at(-1)).toEqual({ documents: [], removed: [1], failed: [] });
  });

  it('deletes nothing and throws an AggregateError of the write error and the hook error when beforeRewrite throws', async () => {
    const hookError = new Error('past the deadline');
    const { steps, written, writeError } = failing(1, [only(document(1, 'A2'))], {
      beforeRewrite: () => {
        throw hookError;
      },
    });
    const error = await reconcile(only(document(1, 'A')), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([writeError, hookError]);
    expect(written).toHaveLength(1);
  });

  it('throws an AggregateError of the write error and the delete error when the delete fails too', async () => {
    const deleteError = new Error('driver down');
    const writeError = new Error('timeout after applying');
    let writes = 0;
    const { steps } = script([only(document(1, 'A2'))], {
      write: async () => {
        writes++;
        throw writes === 1 ? writeError : deleteError;
      },
    });
    const error = await reconcile(only(document(1, 'A')), steps).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AggregateError);
    expect((error as AggregateError).errors).toEqual([writeError, deleteError]);
  });
});

describe('unvouched()', () => {
  it('has a key that is removed in the read again', () => {
    expect(unvouched(result('A'), result('A', { removed: [7] }))).toEqual([7]);
  });

  it('has a key whose document differs in the read again or is missing there', () => {
    expect(unvouched(result('A'), result('B'))).toEqual([1]);
    expect(unvouched(result('A'), { documents: [], removed: [], failed: [] })).toEqual([1]);
  });

  it('has not a key whose document is the same, filters in another order included', () => {
    const doc = (filters: Record<string, string>): ReadResult => ({
      documents: [{ key: 1, locale: null, fields: { title: 'T' }, filters }],
      removed: [],
      failed: [],
    });

    expect(unvouched(doc({ a: 'x', b: 'y' }), doc({ b: 'y', a: 'x' }))).toEqual([]);
  });

  it('has not a key that only the read again has a document for', () => {
    expect(unvouched({ documents: [], removed: [], failed: [] }, result('A'))).toEqual([]);
  });
});

describe('sameRead()', () => {
  const doc = (filters: Record<string, string>, key: number | string = 1): ReadResult => ({
    documents: [{ key, locale: null, fields: { title: 'T' }, filters }],
    removed: [],
    failed: [],
  });

  it('takes filters in another key order as the same', () => {
    expect(sameRead(doc({ a: 'x', b: 'y' }), doc({ b: 'y', a: 'x' }))).toBe(true);
  });

  it('takes documents in another order as the same', () => {
    const one = result('A').documents[0]!;
    const two = { ...one, key: 2 };

    expect(sameRead({ documents: [one, two], removed: [], failed: [] }, { documents: [two, one], removed: [], failed: [] })).toBe(
      true,
    );
  });

  it('tells another set of removals apart', () => {
    expect(sameRead(result('A', { removed: [1] }), result('A', { removed: [2] }))).toBe(false);
    expect(sameRead(result('A'), result('A', { removed: [2] }))).toBe(false);
  });

  it('tells another locale apart', () => {
    const one = result('A');
    const other: ReadResult = { ...one, documents: [{ ...one.documents[0]!, locale: 'de' }] };

    expect(sameRead(one, other)).toBe(false);
  });

  it('tells another filter value apart', () => {
    expect(sameRead(doc({ audience: 'members' }), doc({ audience: 'everyone' }))).toBe(false);
  });

  it('tells the key 42 from the key "42"', () => {
    expect(sameRead(doc({}, 42), doc({}, '42'))).toBe(false);
  });
});
