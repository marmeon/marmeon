import { defineMigration } from '../../../index.ts';

const refused = () => (globalThis as { failMigrationStep?: string }).failMigrationStep === 'down';

/** On the connection `system`: its down() drops the table, then a data step the test makes fail through `failMigrationStep`. */
export default defineMigration({
  connection: 'system',
  up: (schema) => {
    schema.create('parcels', (table) => {
      table.id();
    });
  },
  down: (schema) => {
    schema.drop('parcels');
    schema.data(async () => {
      if (refused()) throw new Error('step refused');
    });
  },
});
