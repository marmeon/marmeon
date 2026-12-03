import { defineMigration } from '../../../index.ts';

export default defineMigration({
  up: (schema) => {
    // A table named outside ASCII with a secret column: where MySQL folds table names, `iade` is this table.
    schema.create('\u0130ade', (table) => {
      table.id();
      table.string('label');
      table.string('tutar').secret();
    });
    // A table named without one ASCII character, with a secret column: it may be no ASCII name of another length.
    schema.create('\u043f\u0430\u0440\u043e\u043b\u0438', (table) => {
      table.id();
      table.string('code').secret();
    });
  },
  down: (schema) => {
    schema.drop('\u043f\u0430\u0440\u043e\u043b\u0438');
    schema.drop('\u0130ade');
  },
});
