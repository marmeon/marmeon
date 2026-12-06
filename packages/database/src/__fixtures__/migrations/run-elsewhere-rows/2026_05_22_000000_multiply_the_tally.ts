import { defineMigration, sql } from '../../../index.ts';

const refused = () => (globalThis as { failMigrationStep?: string }).failMigrationStep === 'rows';

/** On the connection `system`, rows alone: the first step commits on its own on MySQL, the second the test makes fail through `failMigrationStep`. */
export default defineMigration({
  connection: 'system',
  up: (schema) => {
    schema.data(async (db) => {
      await sql`update tally set n = n * 10`.execute(db);
    });
    schema.data(async () => {
      if (refused()) throw new Error('step refused');
    });
  },
  down: (schema) => {
    schema.data(async (db) => {
      await sql`update tally set n = n / 10`.execute(db);
    });
  },
});
