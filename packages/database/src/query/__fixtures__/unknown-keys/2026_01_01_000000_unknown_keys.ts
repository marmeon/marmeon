import { sql } from 'kysely';
import { defineMigration } from '../../../index.ts';

/** `alter table … add foreign key`, which SQLite does not have. */
const key = (text: string) => {
  const statement = sql.raw(text);

  return { pgsql: statement, mysql: statement };
};

/** Tables whose foreign keys the metadata does not know, because `schema.raw()` adds them. */
export default defineMigration({
  up: (schema) => {
    schema.create('raw_nodes', (table) => {
      table.id();
      table.bigInteger('parent_id').nullable();
      table.string('label');
    });
    schema.raw(key('alter table raw_nodes add foreign key (parent_id) references raw_nodes (id) on delete set null'));
    schema.create('raw_places', (table) => {
      table.id();
      table.string('region', 5);
      table.string('near_region', 5).nullable();
      table.bigInteger('near_id').nullable();
      table.unique(['region', 'id']);
    });
    schema.raw(
      key('alter table raw_places add foreign key (near_region, near_id) references raw_places (region, id) on delete set null'),
    );
    schema.create('chain_a', (table) => {
      table.id();
      table.integer('height');
    });
    for (const [name, before] of [
      ['b', 'a'],
      ['c', 'b'],
      ['d', 'c'],
    ] as const) {
      schema.create(`chain_${name}`, (table) => {
        table.id();
        table.bigInteger('before_id');
        table.integer('height').default(0);
      });
      schema.raw(key(`alter table chain_${name} add foreign key (before_id) references chain_${before} (id) on delete cascade`));
    }
  },
  down: (schema) => {
    for (const name of ['chain_d', 'chain_c', 'chain_b', 'chain_a', 'raw_places', 'raw_nodes']) schema.drop(name);
  },
});
