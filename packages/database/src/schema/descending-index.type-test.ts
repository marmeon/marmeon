// Type guarantees of the descending columns of an index — checked by `tsc` (pnpm build / typecheck), never run.
import { defineMigration, type Blueprint, type IndexOptions } from '../index.ts';

defineMigration({
  up: (schema) =>
    schema.create('entries', (table) => {
      table.id();
      table.integer('form_id');
      table.timestamp('created_at');
      table.index(['form_id', 'created_at', 'id'], { descending: ['created_at', 'id'] });
      table.unique(['form_id', 'created_at'], { name: 'entries_latest', descending: ['created_at'] });
      table.index('created_at', { descending: ['created_at'], where: { form_id: 1 } });
      // A list typed as `string[]` is checked when the migration runs.
      const columns: string[] = ['form_id'];

      table.index(columns, { descending: ['form_id'] });
      // Options typed as plain `IndexOptions`, as before `descending`, fit every index.
      const shared: IndexOptions = { name: 'entries_shared', where: { form_id: 1 } };

      table.index(['form_id', 'created_at'], shared);
      table.unique('form_id', shared);
      // @ts-expect-error — plain `IndexOptions` names no descending column
      const named: IndexOptions = { descending: ['form_id'] };

      table.index('form_id', named);
      // Options typed from the method, as before `descending`, fit every index too.
      const derived: Parameters<Blueprint['index']>[1] = { name: 'entries_derived' };
      const derivedUnique: Parameters<Blueprint['unique']>[1] = { name: 'entries_derived_unique' };

      table.index(['form_id', 'created_at'], derived);
      table.unique('form_id', derivedUnique);
      // @ts-expect-error — `id` is no column of this index
      table.index(['form_id', 'created_at'], { descending: ['id'] });
      // @ts-expect-error — the direction is not part of the name
      table.index(['form_id', 'created_at'], { descending: ['created_at desc'] });
      // @ts-expect-error — a list of columns, also for one
      table.unique(['form_id', 'created_at'], { descending: 'created_at' });
    }),
});
