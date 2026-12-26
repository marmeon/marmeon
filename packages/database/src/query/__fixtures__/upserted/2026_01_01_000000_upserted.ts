import { defineMigration } from '../../../index.ts';

/** Tables whose rows are found by a key: one with a second unique index, one with a key of two columns, one with a key of every kind. */
export default defineMigration({
  up: (schema) => {
    schema.create('upserted', (table) => {
      table.id();
      table.string('email').unique();
      table.integer('code').nullable().unique();
      table.string('name').nullable();
      table.integer('visits').default(0);
      table.integer('last').nullable();
      table.string('token').nullable().secret();
      table.string('spare').nullable().secret();
    });
    schema.create('upserted_pairs', (table) => {
      table.id();
      table.string('team');
      table.integer('member');
      table.unique(['team', 'member']);
      table.integer('n').default(0);
    });
    schema.create('upserted_keys', (table) => {
      table.id();
      table.bigInteger('big').nullable().unique();
      table.decimal('price', 10, 2).nullable().unique();
      table.timestamp('seen_at').nullable().unique();
      table.date('born_on').nullable().unique();
      table.uuid('ref').nullable().unique();
      table.boolean('active').nullable().unique();
      table.string('word').nullable().unique();
      table.string('secret').nullable().secret().unique();
      table.integer('n').default(0);
      table.integer('plain').nullable();
    });
    schema.create('upserted_kept', (table) => {
      table.id();
      table.string('email').unique();
      table.integer('n').default(0);
      table.timestamps();
      table.softDeletes();
    });
  },
  down: (schema) => {
    schema.drop('upserted_kept');
    schema.drop('upserted_keys');
    schema.drop('upserted_pairs');
    schema.drop('upserted');
  },
});
