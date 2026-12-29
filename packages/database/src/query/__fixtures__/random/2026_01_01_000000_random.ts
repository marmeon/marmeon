import { defineMigration } from '../../../index.ts';
import type { Blueprint } from '../../../schema/blueprint.ts';

/** A column of every kind that is compared, the same ones in each table, so that every query fits every table. */
const values = (table: Blueprint, scale: number) => {
  table.integer('n').nullable();
  table.integer('m');
  table.string('t').nullable();
  table.boolean('b').nullable();
  table.decimal('d', 10, scale).nullable();
  table.timestamp('at').nullable();
  table.uuid('u').nullable();
};

export default defineMigration({
  up: (schema) => {
    schema.create('random_teams', (table) => {
      table.id();
      table.foreignId('parent_id').constrained('random_teams').inverse('children').cascadeOnDelete().nullable();
      values(table, 2);
    });
    schema.create('random_notes', (table) => {
      table.id();
      table.foreignId('team_id').constrained('random_teams').inverse('notes').cascadeOnDelete().nullable();
      table.foreignId('parent_id').constrained('random_notes').inverse('replies').nullOnDelete().nullable();
      values(table, 3);
      table.softDeletes();
    });
    schema.create('random_tags', (table) => {
      table.id();
      table.foreignId('note_id').constrained('random_notes').inverse('tags').cascadeOnDelete().nullable();
      table.foreignId('team_id').constrained('random_teams').inverse('tags').nullOnDelete().nullable();
      values(table, 2);
    });
    schema.create('random_members', (table) => {
      table.foreignId('team_id').constrained('random_teams').cascadeOnDelete();
      table.foreignId('note_id').constrained('random_notes').cascadeOnDelete();
      table.unique(['team_id', 'note_id']);
    });
    // No key and no index.
    schema.create('random_loose', (table) => {
      table.integer('id');
      values(table, 2);
    });
  },
  down: (schema) => {
    for (const table of ['random_loose', 'random_members', 'random_tags', 'random_notes', 'random_teams']) schema.drop(table);
  },
});
