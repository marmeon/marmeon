import { defineMigration } from '../../../index.ts';

/** A column of every kind that is written, some with a default, a table whose rows delete each other, and relations of every kind. */
export default defineMigration({
  up: (schema) => {
    schema.create('written', (table) => {
      table.id();
      table.string('name', 10);
      table.string('note').nullable().default('none');
      table.integer('views').default(7);
      table.integer('prev').nullable();
      table.integer('last').nullable();
      table.boolean('active').nullable().default(true);
      table.decimal('price', 10, 2).nullable();
      table.decimal('wide', 14, 4).nullable();
      table.decimal('whole', 18, 0).nullable();
      table.bigInteger('big').nullable();
      table.float('ratio').nullable();
      table.timestamp('seen_at').nullable();
      table.timestamp('made_at').useCurrent();
      table.date('born_on').nullable();
      table.uuid('ref').nullable();
      table.binary('raw').nullable();
      table.json('data').nullable();
      table.string('token').nullable().secret();
      table.decimal('share', 2, 2).nullable();
    });
    schema.create('written_kept', (table) => {
      table.id();
      table.string('name');
      table.timestamps();
      table.softDeletes();
    });
    schema.create('written_nodes', (table) => {
      table.id();
      table.foreignId('parent_id').constrained('written_nodes').inverse('children').cascadeOnDelete().nullable();
      table.string('label');
      table.integer('total').nullable();
    });
    schema.create('written_marks', (table) => {
      table.id();
      table.foreignId('kept_id').constrained('written_kept').inverse('marks').cascadeOnDelete();
      table.string('label');
    });
    schema.create('written_links', (table) => {
      table.id();
      table.foreignId('written_id').constrained('written').inverse('links').cascadeOnDelete().nullable();
      table.string('label');
      table.boolean('seen').nullable();
    });
    schema.create('written_pairs', (table) => {
      table.id();
      table.foreignId('written_id').constrained('written').inverse('pairs').cascadeOnDelete();
      table.foreignId('node_id').constrained('written_nodes').inverse('pairs').cascadeOnDelete();
      table.unique(['written_id', 'node_id']);
      table.integer('total').nullable();
      table.boolean('seen').nullable();
    });
    schema.create('written_alone', (table) => {
      table.id();
      table.integer('n').default(3);
    });
  },
  down: (schema) => {
    schema.drop('written_pairs');
    schema.drop('written_links');
    schema.drop('written_marks');
    schema.drop('written_kept');
    schema.drop('written_alone');
    schema.drop('written_nodes');
    schema.drop('written');
  },
});
