import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { SchemaMetadata } from '../metadata.ts';
import type { Driver } from '../schema/blueprint.ts';
import { projectMigrations, type ProjectedColumn, type SchemaProjection } from '../schema/projection.ts';
import { readsOn } from './builder.ts';
import { decoding } from './decode.ts';
import { DIALECTS } from './dialects.ts';
import { checkAlias, checkOutputName, quotedName } from './names.ts';
import {
  column,
  compare,
  contains,
  equalsHash,
  inList,
  join,
  logic,
  nullCheck,
  order,
  output,
  param,
  revealed,
  select,
  source,
  type Bound,
  type ExpressionNode,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { columnTypeOf, foldSearch, paramOf, type ColumnClass } from './operands.ts';
import { render } from './render.ts';

const drivers: readonly Driver[] = ['sqlite', 'pgsql', 'mysql'];
let projection: SchemaProjection;

beforeAll(async () => {
  const name = '2026_01_01_000000_twins';
  const path = fileURLToPath(new URL(`./__fixtures__/migrations/${name}.ts`, import.meta.url));

  projection = await projectMigrations([{ name, module: 'twins', path }]);
  // Names and a type the blueprint does not write, as another tool could have made them.
  const posts = projection.tables.get('twin_posts')!;
  const address: ProjectedColumn = {
    ...posts.columns[0]!,
    name: 'address',
    type: { sqlite: 'inet', pgsql: 'inet', mysql: 'inet' },
    primary: false,
    identity: false,
    nullable: true,
  };
  const odd = 'odd"`table';

  projection = {
    ...projection,
    tables: new Map([
      ...projection.tables,
      ['twin_posts', { ...posts, columns: [...posts.columns, address] }],
      [odd, { ...posts, name: odd }],
      [
        'stamped',
        {
          ...posts,
          name: 'stamped',
          columns: [
            posts.columns[0]!,
            {
              ...address,
              name: 'at',
              type: { sqlite: 'datetime', pgsql: 'timestamptz(3)', mysql: 'datetime(3)' },
              nullable: false,
            },
          ],
        },
      ],
      ['single', { ...posts, name: 'single', columns: [posts.columns[0]!] }],
      ['spaced', { ...posts, name: 'spaced', columns: [{ ...posts.columns[0]!, name: ' id' }] }],
    ]),
  };
});

const metadataOn = (driver: Driver) => {
  const metadata = new SchemaMetadata(driver);

  metadata.publish(projection);

  return metadata;
};
const users = () => source('twin_users', 'u', true);
const posts = () => source('twin_posts', 'p', true);
const one = (from: Source, name = 'id') => [output(name, column(from, name))];
/** `select id from twin_users as u where <condition>` on `driver`. */
const where = (driver: Driver, condition: (u: Source) => ExpressionNode) => {
  const u = users();

  return render(select({ from: u, columns: one(u), where: condition(u) }), metadataOn(driver));
};
const eq = (u: Source, name: string, value: Bound) => compare('eq', column(u, name), param(value));

/** Every part with a parameter at once, and every kind of order. */
function everything(): SelectNode {
  const u = users();
  const p = posts();

  return select({
    from: u,
    columns: [
      output('name', column(u, 'name')),
      output('old', compare('gt', column(u, 'age'), param(5))),
      output('title', column(p, 'title')),
    ],
    joins: [
      join(
        'left',
        p,
        logic('and', [compare('eq', column(p, 'user_id'), column(u, 'id')), compare('gt', column(p, 'views'), param(1))]),
      ),
    ],
    where: logic('and', [eq(u, 'name', 'a')]),
    order: [order(column(u, 'email'), 'asc'), order(column(u, 'name'), 'asc'), order(column(p, 'title'), 'desc')],
    limit: 10,
    offset: 20,
  });
}

describe('the text of a read', () => {
  const texts: Record<Driver, string> = {
    sqlite:
      'select "u"."name" as "name", "u"."age" > ? as "old", "p"."title" as "title" from "twin_users" as "u" left join "twin_posts" as "p" on ("p"."user_id" = "u"."id" and "p"."views" > ?) where "u"."name" = ? order by "u"."email" asc nulls last, "u"."name" asc, "p"."title" desc nulls first limit ? offset ?',
    pgsql:
      'select "u"."name" as "name", "u"."age" > $1 as "old", "p"."title" as "title" from "twin_users" as "u" left join "twin_posts" as "p" on ("p"."user_id" = "u"."id" and "p"."views" > $2) where "u"."name" = $3 order by "u"."email" asc, "u"."name" asc, "p"."title" desc limit $4 offset $5',
    mysql:
      'select `u`.`name` as `name`, `u`.`age` > ? as `old`, `p`.`title` as `title` from `twin_users` as `u` left join `twin_posts` as `p` on (`p`.`user_id` = `u`.`id` and `p`.`views` > ?) where `u`.`name` = ? order by (`u`.`email` is null), `u`.`email` asc, `u`.`name` asc, (`p`.`title` is null) desc, `p`.`title` desc limit ? offset ?',
  };

  it.each(drivers)('is written in the order of its parameters on %s', (driver) => {
    const written = render(everything(), metadataOn(driver));

    expect(written.sql).toBe(texts[driver]);
    expect(written.parameters).toEqual([5, 1, 'a', 10, 20]);
    expect(written.appText).toBe(false);
  });

  it.each([
    ['sqlite', 'limit -1 offset ?'],
    ['pgsql', 'offset $1'],
    ['mysql', 'limit 18446744073709551615 offset ?'],
  ] as const)('takes an offset without a limit on %s', (driver, page) => {
    const u = users();
    const { sql, parameters } = render(select({ from: u, columns: one(u), offset: 3 }), metadataOn(driver));

    expect(sql.endsWith(page)).toBe(true);
    expect(parameters).toEqual([3]);
  });

  it('binds a nullable condition twice where MySQL writes it twice', () => {
    const u = users();
    const { sql, parameters } = render(
      select({ from: u, columns: one(u), order: [order(compare('gt', column(u, 'age'), param(7)), 'asc')] }),
      metadataOn('mysql'),
    );

    expect(sql).toBe('select `u`.`id` as `id` from `twin_users` as `u` order by ((`u`.`age` > ?) is null), (`u`.`age` > ?) asc');
    expect(parameters).toEqual([7, 7]);
  });

  it('writes a table without an alias when nobody named one, and a select-all without the secret column', () => {
    const t = source('twin_users', 'twin_users', false);
    const { sql, tables } = render(select({ from: t }), metadataOn('sqlite'));

    expect(sql).toMatch(/^select "twin_users"\."id" as "id", .* from "twin_users"$/);
    expect(sql).toContain('"deleted_at"');
    expect(sql).not.toContain('token');
    expect(tables).toEqual(['twin_users']);
  });

  it.each([
    ['sqlite', '"u"."token"', '?'],
    ['pgsql', '"u"."token"', '$1'],
    ['mysql', '`u`.`token`', '?'],
  ] as const)('writes a revealed column as it is and compares a hash with `=` on %s', (driver, token, mark) => {
    const u = users();
    const hash = 'ab'.repeat(16);
    const { sql, parameters } = render(
      select({
        from: u,
        columns: [output('t', revealed(column(u, 'token')))],
        where: equalsHash(column(u, 'token'), param(hash)),
      }),
      metadataOn(driver),
    );

    expect(sql).toContain(`select ${token} as `);
    // The column is nullable, so NULL is turned into false.
    expect(sql.endsWith(`where (${token} is not null and ${token} = ${mark})`)).toBe(true);
    expect(parameters).toEqual([hash]);
  });

  /** What `run` gives while `Object.prototype` holds these, as after a pollution by data from outside. */
  const polluted = <T>(values: Record<string, unknown>, run: () => T): T => {
    for (const [name, value] of Object.entries(values))
      Object.defineProperty(Object.prototype, name, { value, configurable: true });
    try {
      return run();
    } finally {
      for (const name of Object.keys(values)) delete (Object.prototype as unknown as Record<string, unknown>)[name];
    }
  };

  it.each(drivers)('keeps every condition whatever `Object.prototype` holds, on %s', (driver) => {
    const u = users();
    const query = select({
      from: u,
      columns: one(u),
      where: logic('and', [equalsHash(column(u, 'token'), param('ab'.repeat(16))), compare('eq', column(u, 'id'), param(1))]),
    });
    const metadata = metadataOn(driver);
    const clean = render(query, metadata);
    const under = polluted({ always: true }, () => render(query, metadata));

    expect(clean.parameters).toHaveLength(2);
    expect(under.sql).toBe(clean.sql);
    expect(under.parameters).toEqual(clean.parameters);
  });

  it('takes no part of a select from `Object.prototype`', () => {
    const u = users();
    const values = {
      ctes: [1],
      columns: [],
      joins: [1],
      where: column(u, 'id'),
      order: [1],
      limit: 1,
      offset: 1,
      distinct: true,
      group: [1],
      having: column(u, 'id'),
      origin: () => ({}),
    };
    const made = polluted(values, () => select({ from: u }));

    expect(made).toEqual({
      kind: 'select',
      ctes: [],
      distinct: false,
      columns: 'all',
      from: u,
      joins: [],
      group: [],
      order: [],
    });
    // Read while polluted: a key that is not there would be found on the prototype.
    expect(polluted(values, () => [made.where, made.limit, made.offset, made.having, made.origin])).toEqual(
      Array(5).fill(undefined),
    );
  });

  it.each(drivers)('quotes a name with quote marks on %s', (driver) => {
    const t = source('odd"`table', 'odd"`table', false);
    const { sql } = render(select({ from: t, columns: one(t) }), metadataOn(driver));

    expect(sql).toContain(driver === 'mysql' ? '`odd"``table`.`id`' : '"odd""`table"."id"');
  });

  it.each(drivers)('refuses a name with NUL on %s', (driver) => {
    expect(() => DIALECTS[driver].quote('a\0b')).toThrow('NUL');
  });

  it('records each table once: from, join, self join and nested select', () => {
    const a = source('twin_users', 'a', true);
    const b = source('twin_users', 'b', true);
    const p = posts();
    const inner = source('twin_posts', 'i', true);
    const tables = (query: SelectNode) => render(query, metadataOn('sqlite')).tables;
    const on = compare('eq', column(a, 'id'), column(b, 'id'));

    expect(tables(select({ from: a, columns: one(a), joins: [join('inner', b, on)] }))).toEqual(['twin_users']);
    expect(
      tables(
        select({
          from: a,
          columns: one(a),
          joins: [join('inner', p, compare('eq', column(p, 'user_id'), column(a, 'id')))],
        }),
      ),
    ).toEqual(['twin_users', 'twin_posts']);
    expect(
      tables(
        select({
          from: a,
          columns: one(a),
          where: compare('eq', column(a, 'id'), select({ from: inner, columns: one(inner, 'user_id') })),
        }),
      ),
    ).toEqual(['twin_users', 'twin_posts']);
  });

  it.each([
    ['sqlite', true],
    ['pgsql', true],
    ['mysql', false],
  ] as const)('writes a full join on %s: %s', (driver, written) => {
    const u = users();
    const p = posts();
    const query = select({
      from: u,
      columns: one(u),
      joins: [join('full', p, compare('eq', column(p, 'user_id'), column(u, 'id')))],
    });

    if (written) expect(render(query, metadataOn(driver)).sql).toContain('full join');
    else expect(() => render(query, metadataOn(driver))).toThrow('MySQL has no full join');
  });

  it.each(drivers)('gives equal results twice, whatever the app changes after building, on %s', (driver) => {
    const at = new Date('2026-10-01T12:00:00Z');
    const bytes = new Uint8Array([1, 2]);
    const list = [param(1)];
    const u = users();
    const query = select({
      from: u,
      columns: one(u),
      where: logic('and', [eq(u, 'seen_at', at), eq(u, 'raw', bytes), inList(false, column(u, 'id'), list)]),
    });
    const metadata = metadataOn(driver);
    const first = render(query, metadata);

    at.setTime(0);
    bytes[0] = 9;
    list.push(param(2));
    const second = render(query, metadata);

    expect(second.sql).toBe(first.sql);
    expect(second.parameters).toEqual(first.parameters);
    expect(second.tables).toEqual(first.tables);
    expect(second.decoded).toEqual(first.decoded);
    expect(first.parameters).toContainEqual(new Uint8Array([1, 2]));
    expect(first.parameters).toContainEqual(driver === 'mysql' ? new Date(1790856000000) : '2026-10-01T12:00:00.000Z');
  });

  it('refuses a node of a kind it does not know', () => {
    expect(() => where('sqlite', () => ({ kind: 'nope' }) as unknown as ExpressionNode)).toThrow('does not know');
  });

  it('freezes every node and list', () => {
    const seen = new Set<object>();
    const walk = (value: unknown) => {
      if (typeof value !== 'object' || value === null || value instanceof Date || seen.has(value)) return;
      seen.add(value);
      expect(Object.isFrozen(value)).toBe(true);
      for (const part of Object.values(value)) walk(part);
    };
    const u = users();

    walk(everything());
    walk(
      select({
        from: u,
        where: logic('or', [
          nullCheck(true, column(u, 'email')),
          contains(column(u, 'name'), 'a'),
          inList(false, column(u, 'id'), [param(1)]),
        ]),
      }),
    );
    walk(revealed(column(u, 'token')));
    walk(equalsHash(column(u, 'token'), param('ab'.repeat(16))));
    expect(seen.size).toBeGreaterThan(20);
  });
});

describe('words that become text', () => {
  const UNKNOWN = 'holds a part this renderer does not know';
  const u = users();
  const p = posts();
  const one1 = compare('eq', column(u, 'id'), param(1));
  const on = compare('eq', column(p, 'user_id'), column(u, 'id'));
  const ordered = (part: object) =>
    select({ from: u, columns: one(u), order: [{ ...order(column(u, 'email'), 'asc'), ...part }] });
  const queries: [string, () => SelectNode][] = [
    ['a direction', () => ordered({ direction: 'asc, (select 1) --' })],
    [
      'a direction of a column that cannot be NULL',
      () => select({ from: u, columns: one(u), order: [order(column(u, 'id'), 'asc, (select 1) --' as never)] }),
    ],
    ['a NULL placement', () => ordered({ nulls: 'last, (select 1) --' })],
    ['a logic operator', () => select({ from: u, columns: one(u), where: logic('or 1=1 or' as never, [one1, one1]) })],
    ['a logic operator without a part', () => select({ from: u, columns: one(u), where: logic('toString' as never, []) })],
    [
      'a comparison',
      () => select({ from: u, columns: one(u), where: compare('constructor' as never, column(u, 'id'), param(1)) }),
    ],
    ['a join type', () => select({ from: u, columns: one(u), joins: [join('constructor' as never, p, on)] })],
  ];

  describe.each(drivers)('on %s', (driver) => {
    it.each(queries)('refuses %s that is none of its own', (_, query) => {
      expect(() => render(query(), metadataOn(driver))).toThrow(UNKNOWN);
    });
  });
});

describe('a word that is no string', () => {
  it('is refused: it would be read once to look it up and again to write it', () => {
    let read = 0;
    const operator = { toString: () => (read++ ? 'nothing' : 'eq') };

    expect(() => where('sqlite', (u) => compare(operator as never, column(u, 'id'), param(1)))).toThrow(
      'holds a part this renderer does not know',
    );
  });
});

describe('a time as it is read', () => {
  it('moves a day that does not exist only where a comparison does', () => {
    const read = (driver: Driver) =>
      decoding([{ name: 'at', type: { class: 'time' }, nullable: true }], DIALECTS[driver]).decode({ at: '2026-02-31 12:00:00' });

    expect(read('sqlite')).toEqual({ at: '2026-03-03T12:00:00.000Z' });
    // A MySQL server that allows invalid dates compares the day it stores.
    expect(read('mysql')).toEqual({ at: '2026-02-31T12:00:00.000Z' });
  });
});

describe('names Postgres may cut', () => {
  const on = (encoding: string | undefined) => {
    const metadata = metadataOn('pgsql');

    Object.defineProperty(metadata, 'serverEncoding', { get: () => encoding });

    return metadata;
  };
  const named = (name: string, encoding: string | undefined) => () => {
    const u = users();

    render(select({ from: u, columns: [output(name, column(u, 'id'))] }), on(encoding));
  };
  const long = 'ä'.repeat(22);
  const REFUSED = 'Postgres may cut';

  it('takes what UTF8 and an encoding of one byte per letter keep', () => {
    for (const encoding of ['UTF8', 'LATIN1', 'SQL_ASCII']) expect(named(long, encoding)).not.toThrow();
  });

  it('refuses a name that another encoding may make longer than 63 bytes', () => {
    expect(named(long, 'EUC_JP')).toThrow(REFUSED);
    expect(named('ä'.repeat(21), 'EUC_JP')).not.toThrow();
    expect(named('ä'.repeat(16), 'SOMETHING_ELSE')).toThrow(REFUSED);
    expect(named('a'.repeat(63), 'EUC_JP')).not.toThrow();
  });

  it('counts the longest letters any encoding has while the encoding is not known', () => {
    expect(named('ä'.repeat(15), undefined)).not.toThrow();
    expect(named('ä'.repeat(16), undefined)).toThrow(REFUSED);
    expect(named('a'.repeat(63), undefined)).not.toThrow();
  });
});

describe('NULL placement', () => {
  const written = (by: (u: Source) => ExpressionNode) => {
    const u = users();

    return render(select({ from: u, columns: one(u), order: [order(by(u), 'asc')] }), metadataOn('sqlite')).sql;
  };
  const one1 = (u: Source, name: string) => compare('eq', column(u, name), param(1));

  it.each([
    ['one part of a logic', (u: Source) => logic('or', [one1(u, 'id'), one1(u, 'age')])],
    ['the left side of an in', (u: Source) => inList(false, column(u, 'age'), [param(1)])],
    ['the right column of a comparison', (u: Source) => compare('lt', column(u, 'id'), column(u, 'age'))],
  ])('is written when %s can be NULL', (_, by) => {
    expect(written(by).endsWith(' asc nulls last')).toBe(true);
  });

  it.each([
    ['a logic', (u: Source) => logic('or', [one1(u, 'id'), one1(u, 'id')])],
    ['an in', (u: Source) => inList(false, column(u, 'id'), [param(1)])],
    ['a comparison of two columns', (u: Source) => compare('lt', column(u, 'id'), column(u, 'id'))],
  ])('is left out where %s cannot be NULL', (_, by) => {
    expect(written(by).endsWith(' asc')).toBe(true);
  });

  it.each([
    ['a time and a value', (s: Source) => compare('gt', column(s, 'at'), param('2026-10-01'))],
    ['a time in a list', (s: Source) => inList(false, column(s, 'at'), [param('2026-10-01')])],
    ['two times', (s: Source) => compare('lt', column(s, 'at'), column(s, 'at'))],
  ])('is written for a comparison of %s on SQLite, which gives NULL for a text that is no time', (_, by) => {
    const s = source('stamped', 's', true);
    const { sql } = render(select({ from: s, columns: one(s), order: [order(by(s), 'asc')] }), metadataOn('sqlite'));

    expect(sql.endsWith(' asc nulls last')).toBe(true);
  });

  it.each(['right', 'full'] as const)('is written for a NOT NULL column that a %s join can leave out', (type) => {
    const u = users();
    const p = posts();
    const on = compare('eq', column(p, 'user_id'), column(u, 'id'));
    const { sql } = render(
      select({
        from: u,
        columns: one(u),
        joins: [join(type, p, on)],
        order: [order(column(u, 'name'), 'asc'), order(column(p, 'title'), 'asc')],
      }),
      metadataOn('sqlite'),
    );

    expect(sql.slice(sql.indexOf('order by'))).toBe(
      `order by "u"."name" asc nulls last, "p"."title" asc${type === 'full' ? ' nulls last' : ''}`,
    );
  });
});

describe('what the renderer refuses or leaves alone', () => {
  it.each(['and', 'or'] as const)('refuses an "%s" without a part, also directly behind where', (operator) => {
    expect(() => where('sqlite', () => logic(operator, []))).toThrow('without a part');
  });

  it('refuses a query of every column as a value', () => {
    const p = posts();

    expect(() => where('sqlite', (u) => compare('eq', column(u, 'id'), select({ from: p })))).toThrow(
      'selects exactly one column',
    );
  });

  it('takes every column as a value of a table that has one, and writes it by name', () => {
    const only = source('single', 'single', false);

    expect(where('sqlite', (u) => compare('eq', column(u, 'id'), select({ from: only }))).sql).toContain(
      '(select "single"."id" as "id" from "single")',
    );
  });

  it('takes a condition for on, not a number', () => {
    const u = users();
    const p = posts();
    const query = select({ from: u, columns: one(u), joins: [join('inner', p, column(u, 'id'))] });

    expect(() => render(query, metadataOn('sqlite'))).toThrow(
      'innerJoin() takes a condition for on, and twin_users.id holds whole numbers.',
    );
  });

  it('checks the names of a select-all as output names', () => {
    const t = source('spaced', 'spaced', false);

    expect(() => render(select({ from: t }), metadataOn('sqlite'))).toThrow('cannot be the name of a selected value');
  });

  it('drops the parameters of the left side of an empty list', () => {
    const written = where('sqlite', (u) => inList(false, compare('gt', column(u, 'age'), param(5)), []));

    expect(written.sql.endsWith('where 1 = 0')).toBe(true);
    expect(written.parameters).toEqual([]);
  });

  it('leaves the conversion of a type it does not know to the adapter', () => {
    const p = posts();
    const { decoded } = render(select({ from: p, columns: [...one(p), ...one(p, 'address')] }), metadataOn('sqlite'));

    expect([...decoded]).toEqual(['id']);
  });
});

describe('names', () => {
  const metadata = () => metadataOn('sqlite');

  it.each([
    ['nope', 'id', 'There is no table "nope" in the schema'],
    ['Twin_Users', 'id', 'Did you mean "twin_users"?'],
    ['twin_users', 'nope', 'The table "twin_users" has no column "nope"'],
    ['twin_users', 'Name', 'Did you mean "name"?'],
  ])('refuses %s.%s', (table, name, message) => {
    const t = source(table, 't', true);

    expect(() => render(select({ from: t, columns: one(t, name) }), metadata())).toThrow(message);
  });

  it('refuses an unknown table that is only selected from', () => {
    expect(() => render(select({ from: source('nope', 'nope', false) }), metadata())).toThrow('There is no table "nope"');
  });

  it.each(['1a', 'a-b', 'a"b', 'a\0b', '__proto__', '__marmeon_x', '__Marmeon_x', '__MARMEON_x', 'a'.repeat(64), ''])(
    'refuses the alias %j',
    (alias) => {
      expect(() => checkAlias(alias)).toThrow('cannot be an alias');
    },
  );

  it('takes an alias of 63 characters', () => {
    expect(() => checkAlias(`_${'a'.repeat(62)}`)).not.toThrow();
  });

  it.each([
    '',
    'ä'.repeat(32),
    '__proto__',
    '__defineGetter__',
    '__marmeon_x',
    '__Marmeon_x',
    '__MARMEON_x',
    ' a',
    'a ',
    'a\0',
    '\ud800',
  ])('refuses the output name %j', (name) => {
    expect(() => checkOutputName(name)).toThrow('cannot be the name of a selected value');
  });

  it.each([0x01, 0x08, 0x09, 0x0a, 0x1f, 0x7f, 0x10000, 0x1f600])('refuses an output name with code point %i', (point) => {
    const special = String.fromCodePoint(point);

    for (const name of [`${special}id`, `i${special}d`, `id${special}`]) {
      let message = '';

      try {
        checkOutputName(name);
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain('cannot be the name of a selected value');
      if (point < 0x10000) expect(message).not.toContain(special);
    }
  });

  it('writes no control character into a message, the ones from U+007F on included', () => {
    const controls = [0x7f, 0x80, 0x85, 0x9f].map((point) => String.fromCodePoint(point)).join('');

    expect(quotedName(`a${controls}b`)).toBe('"a\\u007f\\u0080\\u0085\\u009fb"');
  });

  it('takes the last code point below U+10000', () => {
    expect(() => checkOutputName(String.fromCodePoint(0xfffd))).not.toThrow();
  });

  it('takes an output name of 63 bytes', () => {
    expect(() => checkOutputName(`${'ä'.repeat(31)}a`)).not.toThrow();
  });

  const nested = (outer: string, inner: string) => {
    const a = source('twin_users', outer, true);
    const b = source('twin_posts', inner, true);

    return select({
      from: a,
      columns: one(a),
      where: compare('eq', column(a, 'id'), select({ from: b, columns: one(b, 'user_id') })),
    });
  };

  it.each([
    ['u', 'U'],
    ['u', 'u'],
  ])('refuses the alias %s around %s', (outer, inner) => {
    expect(() => render(nested(outer, inner), metadata())).toThrow('is used twice');
  });

  it('refuses one alias twice in one query, and two levels apart', () => {
    const a = users();
    const b = source('twin_posts', 'u', true);
    const same = select({ from: a, columns: one(a), joins: [join('inner', b, compare('eq', column(a, 'id'), column(b, 'id')))] });
    const c = source('twin_posts', 'c', true);
    const d = source('twin_posts', 'U', true);
    const middle = select({
      from: c,
      columns: one(c),
      where: compare('eq', column(c, 'id'), select({ from: d, columns: one(d) })),
    });
    const outer = users();
    const deep = select({ from: outer, columns: one(outer), where: compare('eq', column(outer, 'id'), middle) });

    expect(() => render(same, metadata())).toThrow('is used twice');
    expect(() => render(deep, metadata())).toThrow('is used twice');
  });

  it('refuses a column of another query, also one with the same alias', () => {
    const u = users();
    const other = source('twin_posts', 'u', true);

    expect(() => render(select({ from: u, columns: one(other) }), metadata())).toThrow(
      'The column "twin_posts.id" belongs to a source that is not part of this query',
    );
  });

  it('refuses an on that names a later join', () => {
    const u = users();
    const p = posts();
    const q = source('twin_posts', 'q', true);
    const on = compare('eq', column(q, 'id'), column(u, 'id'));
    const query = select({ from: u, columns: one(u), joins: [join('inner', p, on), join('inner', q, on)] });

    expect(() => render(query, metadata())).toThrow('or is joined later');
  });

  it('lets a nested select read an outer column, and forgets its sources after it', () => {
    const u = users();
    const p = posts();
    const inner = select({ from: p, columns: one(p), where: compare('eq', column(p, 'user_id'), column(u, 'id')) });
    const query = (more: ExpressionNode[]) =>
      select({ from: u, columns: one(u), where: logic('and', [compare('eq', column(u, 'id'), inner), ...more]) });

    expect(render(query([]), metadata()).sql).toContain(
      '(select "p"."id" as "id" from "twin_posts" as "p" where "p"."user_id" = "u"."id")',
    );
    expect(() => render(query([compare('eq', column(p, 'id'), param(1))]), metadata())).toThrow('is not part of this query');
  });

  it('refuses a query of two columns as a value', () => {
    const u = users();
    const p = posts();
    const two = select({ from: p, columns: [...one(p), ...one(p, 'title')] });

    expect(() => render(select({ from: u, columns: one(u), where: compare('eq', column(u, 'id'), two) }), metadata())).toThrow(
      'selects exactly one column',
    );
  });
});

describe('classes and values', () => {
  const accepted: readonly [string, Bound, Bound, ColumnClass][] = [
    ['age', 3, 1.5, 'integer'],
    ['big', 9007199254740993n, 2n ** 63n, 'integer'],
    ['ratio', 1.5, 1n, 'float'],
    ['price', '12.50', '1e3', 'decimal'],
    ['name', 'x', 0, 'text'],
    ['active', false, 0, 'boolean'],
    ['seen_at', '2026-10-01', '2026-10-01T12:00:00', 'time'],
    ['born_on', '2026-10-01', new Date(0), 'date'],
    ['raw', new Uint8Array([1]), '01', 'bytes'],
    ['ref', '019A0000-0000-7000-8000-000000000001', 'x', 'uuid'],
  ];

  describe.each(drivers)('on %s', (driver) => {
    it.each(accepted)('%s takes %s and refuses %s', (name, good, bad) => {
      expect(() => where(driver, (u) => eq(u, name, good))).not.toThrow();
      expect(() => where(driver, (u) => eq(u, name, bad))).toThrow('so the query was not sent');
      expect(() => where(driver, (u) => inList(false, column(u, name), [param(good), param(bad)]))).toThrow(
        'so the query was not sent',
      );
    });

    it('refuses text = 0, which MySQL would answer with every text that starts with no number', () => {
      expect(() => where(driver, (u) => eq(u, 'name', 0))).toThrow(
        'twin_users.name holds text and cannot be compared with a number, so the query was not sent.',
      );
    });

    it('compares columns of one class only', () => {
      expect(() => where(driver, (u) => compare('eq', column(u, 'age'), column(u, 'id')))).not.toThrow();
      expect(() => where(driver, (u) => compare('eq', column(u, 'id'), column(u, 'name')))).toThrow(
        'twin_users.id (whole number) and twin_users.name (text) are of different kinds',
      );
      expect(() => where(driver, (u) => compare('eq', column(u, 'big'), column(u, 'ratio')))).toThrow('different kinds');
    });

    it.each(['eq', 'in', 'contains', 'order', 'column'] as const)(
      'neither compares nor sorts JSON or another type: %s',
      (kind) => {
        const attempt = (table: string, name: string) => () => {
          const t = source(table, 't', true);
          const of = column(t, name);
          const condition =
            kind === 'eq'
              ? compare('eq', of, param('{}'))
              : kind === 'in'
                ? inList(false, of, [])
                : kind === 'contains'
                  ? contains(of, 'a')
                  : kind === 'column'
                    ? compare('eq', column(t, 'id'), of)
                    : undefined;

          render(
            select({ from: t, columns: one(t), where: condition, order: kind === 'order' ? [order(of, 'asc')] : [] }),
            metadataOn(driver),
          );
        };

        expect(attempt('twin_users', 'data')).toThrow('holds JSON');
        expect(attempt('twin_posts', 'address')).toThrow('has the type "inet"');
      },
    );

    it('selects such a column and tests it for NULL', () => {
      expect(() => where(driver, (u) => nullCheck(false, column(u, 'data')))).not.toThrow();
    });

    it('takes a condition for where, not a number', () => {
      expect(() => where(driver, (u) => column(u, 'id'))).toThrow(
        'where() takes a condition, and twin_users.id holds whole numbers.',
      );
    });
  });

  // SQLite binds two day bounds in front of the instant.
  const bindsTime = (driver: Driver, value: Bound) => where(driver, (u) => eq(u, 'seen_at', value)).parameters.at(-1);

  it.each(['sqlite', 'pgsql'] as const)('binds a time as one ISO text on %s', (driver) => {
    for (const value of [
      new Date('2026-10-01T12:00:00Z'),
      '2026-10-01T12:00:00Z',
      '2026-10-01T14:00:00+02:00',
      '2026-10-01T12:00Z',
      '2026-10-01T12:00:00.000000Z',
    ])
      expect(bindsTime(driver, value)).toBe('2026-10-01T12:00:00.000Z');
    expect(bindsTime(driver, '2026-10-01')).toBe('2026-10-01T00:00:00.000Z');
  });

  it('binds a time as a Date on MySQL', () => {
    expect(bindsTime('mysql', '2026-10-01T14:00:00+02:00')).toEqual(new Date('2026-10-01T12:00:00Z'));
  });

  it.each([
    '2026-10-01T12:00:00',
    '2026-02-30',
    '2026-02-30T00:00:00Z',
    '2026-10-01T12:00:00.000001Z',
    '2026-10-01T24:00:00Z',
    '9999-12-31T23:00:00-02:00',
    'yesterday',
  ])('refuses the time %s', (value) => {
    expect(() => bindsTime('sqlite', value)).toThrow('so the query was not sent');
  });

  it('refuses a decimal past 15 digits on SQLite only', () => {
    const value = '9007199254740993.1234';

    expect(() => where('sqlite', (u) => eq(u, 'wide', value))).toThrow('significant digits');
    expect(where('pgsql', (u) => eq(u, 'wide', value)).parameters).toEqual([value]);
    expect(where('mysql', (u) => eq(u, 'wide', value)).parameters).toEqual([value]);
    expect(where('sqlite', (u) => eq(u, 'whole', 9007199254740993n)).parameters).toEqual(['9007199254740993']);
    expect(() => where('sqlite', (u) => eq(u, 'whole', 2n ** 63n))).toThrow('outside 64 bits');
  });

  const GIVEN = '019A0000-0000-7000-8000-00000000000a';
  const LOWER = GIVEN.toLowerCase();
  const UPPER = GIVEN.toUpperCase();
  const refs = (driver: Driver, condition: (u: Source) => ExpressionNode) => {
    const { sql, parameters } = where(driver, condition);

    return [
      sql
        .slice(sql.indexOf(' where ') + 7)
        .replaceAll('`', '"')
        .replace(/\$\d+/g, '?'),
      parameters,
    ];
  };
  const value = (operator: 'eq' | 'ne' | 'lt' | 'gte', given: string) => (u: Source) =>
    compare(operator, column(u, 'ref'), param(given));
  const listed =
    (not: boolean, ...given: string[]) =>
    (u: Source) =>
      inList(not, column(u, 'ref'), given.map(param));

  it.each(['sqlite', 'mysql'] as const)('looks for every written form of a UUID kept as text, on %s', (driver) => {
    expect(refs(driver, value('eq', GIVEN))).toEqual(['"u"."ref" in (?, ?, ?)', [GIVEN, LOWER, UPPER]]);
    expect(refs(driver, value('eq', LOWER))).toEqual(['"u"."ref" in (?, ?)', [LOWER, UPPER]]);
    const digits = '01900000-0000-7000-8000-000000000000';

    expect(refs(driver, value('eq', digits))).toEqual(['"u"."ref" = ?', [digits]]);
    expect(refs(driver, listed(false, LOWER, UPPER))).toEqual(['"u"."ref" in (?, ?)', [LOWER, UPPER]]);
    expect(refs(driver, value('ne', UPPER))).toEqual(['lower("u"."ref") <> ?', [LOWER]]);
    expect(refs(driver, listed(true, UPPER, LOWER))).toEqual(['lower("u"."ref") not in (?)', [LOWER]]);
    expect(refs(driver, value('lt', LOWER))).toEqual(['"u"."ref" < ?', [LOWER]]);
    expect(() => refs(driver, value('lt', UPPER))).toThrow('a UUID with capitals');
    expect(() => refs(driver, value('gte', GIVEN))).toThrow('a UUID with capitals');
    const column2 = (operator: 'eq' | 'ne') => (u: Source) => compare(operator, column(u, 'ref'), column(u, 'ref'));

    expect(refs(driver, column2('eq'))).toEqual(['"u"."ref" = "u"."ref"', []]);
    expect(refs(driver, column2('ne'))).toEqual(['lower("u"."ref") <> lower("u"."ref")', []]);
  });

  it('leaves a UUID of Postgres as a UUID', () => {
    expect(refs('pgsql', value('eq', GIVEN))).toEqual(['"u"."ref" = ?', [LOWER]]);
    expect(refs('pgsql', value('ne', GIVEN))).toEqual(['"u"."ref" <> ?', [LOWER]]);
    expect(refs('pgsql', value('lt', UPPER))).toEqual(['"u"."ref" < ?', [LOWER]]);
    expect(refs('pgsql', listed(true, GIVEN))).toEqual(['"u"."ref" not in (?)', [LOWER]]);
  });

  it.each([
    [undefined, 'whereIf'],
    [null, 'isNull'],
    [Number.NaN, 'NaN'],
    [Number.POSITIVE_INFINITY, 'infinities'],
    [new Date('x'), 'invalid Date'],
    ['a\0', 'NUL'],
    ['\udc00', 'surrogate'],
    [{}, 'something else'],
    [{ toOperationNode: () => undefined }, '@marmeon/database'],
  ])('takes no %s as a value', (value, message) => {
    expect(() => paramOf(value)).toThrow(message);
  });

  it.each([
    ['age', 2 ** 53 + 2, 'beyond 2^53'],
    ['born_on', '2026-02-30', 'no date'],
    ['seen_at', '0000-01-01', 'no time'],
    ['seen_at', '0000-01-01T00:00:00Z', 'does not exist'],
  ] as const)('refuses %s against %j', (name, value, message) => {
    expect(() => where('sqlite', (u) => eq(u, name, value))).toThrow(message);
  });

  it.each([
    ['2026-10-01T17:30:00+05:30', '2026-10-01T12:00:00.000Z'],
    ['2026-10-01T08:30:00-03:30', '2026-10-01T12:00:00.000Z'],
    ['2026-10-01T12:00:00.5Z', '2026-10-01T12:00:00.500Z'],
  ])('reads the time %s', (given, instant) => {
    expect(bindsTime('pgsql', given)).toBe(instant);
  });

  it('takes a decimal of 65 digits and none of 66', () => {
    expect(where('pgsql', (u) => eq(u, 'wide', '1'.repeat(65))).parameters).toEqual(['1'.repeat(65)]);
    expect(() => where('pgsql', (u) => eq(u, 'wide', '1'.repeat(66)))).toThrow('more than 65 digits');
  });

  it('takes a decimal of 15 significant digits on SQLite and none of 16', () => {
    expect(() => where('sqlite', (u) => eq(u, 'wide', '12345678901.2345'))).not.toThrow();
    expect(() => where('sqlite', (u) => eq(u, 'wide', '123456789012.3456'))).toThrow('significant digits');
  });

  it('keeps the value out of the message', () => {
    for (const attempt of [
      () => where('sqlite', (u) => eq(u, 'name', 987654321)),
      () => where('sqlite', (u) => eq(u, 'id', 'marker-987654321')),
      () => where('sqlite', (u) => eq(u, 'seen_at', 'marker-987654321')),
    ]) {
      let message = '';

      try {
        attempt();
      } catch (error) {
        message = (error as Error).message;
      }

      expect(message).toContain('so the query was not sent');
      expect(message).not.toContain('987654321');
    }
  });

  it.each([
    ['sqlite', 'int', 'integer'],
    ['sqlite', 'numeric', 'other'],
    ['sqlite', 'varchar', 'text'],
    ['sqlite', '', 'other'],
    ['pgsql', 'int8', 'integer'],
    ['pgsql', 'float4', 'other'],
    ['pgsql', 'numeric(0, 0)', 'other'],
    ['pgsql', 'time', 'other'],
    ['pgsql', 'timestamp_kind', 'other'],
    ['pgsql', '_text', 'other'],
    ['mysql', 'tinyint(1)', 'boolean'],
    ['mysql', 'tinyint', 'integer'],
    ['mysql', 'float', 'other'],
    ['mysql', 'char(36)', 'text'],
    ['mysql', 'decimal(10,2) unsigned', 'decimal'],
    ['mysql', "enum('a')", 'other'],
  ] as const)('reads the %s type %j as %s', (driver, type, expected) => {
    expect(columnTypeOf(type, driver).class).toBe(expected);
  });
});

describe('times on SQLite', () => {
  const F = "'%Y-%m-%dT%H:%M:%fZ'";
  /** The stored text without the digits finer than milliseconds, which `strftime` would round. */
  const C = (x: string) =>
    `(case when ${x} glob '????-??-??[ T]??:??:??.[0-9][0-9][0-9][0-9]*' then substr(${x}, 1, 23) || ltrim(substr(${x}, 24), '0123456789') else ${x} end)`;
  const I = (x: string) =>
    `case when ${x} glob '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]*' then coalesce(strftime(${F}, ${C(x)}), strftime(${F}, ${C(x)} || ':00'), strftime(${F}, substr(${C(x)}, 1, length(${C(x)}) - 2) || ':' || substr(${C(x)}, -2))) end`;
  const seen = '"u"."seen_at"';
  const AT = '2026-10-01T12:00:00.000Z';
  const text = (condition: (u: Source) => ExpressionNode) => {
    const { sql, parameters } = where('sqlite', condition);

    return [sql.slice(sql.indexOf(' where ') + 7), parameters];
  };
  const against = (operator: 'eq' | 'ne' | 'lt' | 'lte' | 'gt' | 'gte', value: Bound) => (u: Source) =>
    compare(operator, column(u, 'seen_at'), param(value));

  it('compares instants, behind a bound by the day on the bare column', () => {
    const from = `${seen} >= ?`;
    const until = `${seen} < ?`;

    for (const [operator, sign] of [
      ['gt', '>'],
      ['gte', '>='],
    ] as const)
      expect(text(against(operator, AT))).toEqual([`(${from} and ${I(seen)} ${sign} ?)`, ['2026-09-27', AT]]);
    for (const [operator, sign] of [
      ['lt', '<'],
      ['lte', '<='],
    ] as const)
      expect(text(against(operator, AT))).toEqual([`(${until} and ${I(seen)} ${sign} ?)`, ['2026-10-03', AT]]);
    expect(text(against('eq', AT))).toEqual([`(${from} and ${until} and ${I(seen)} = ?)`, ['2026-09-27', '2026-10-03', AT]]);
    expect(text(against('ne', AT))).toEqual([`(${I(seen)} <> ?)`, [AT]]);
    const later = '2027-01-01T00:00:00.000Z';
    const list = (not: boolean) => (u: Source) => inList(not, column(u, 'seen_at'), [param(later), param(AT)]);

    expect(text(list(false))).toEqual([
      `(${from} and ${until} and ${I(seen)} in (?, ?))`,
      ['2026-09-27', '2027-01-03', later, AT],
    ]);
    expect(text(list(true))).toEqual([`(${I(seen)} not in (?, ?))`, [later, AT]]);
  });

  it('leaves a bound out that no year from 1 to 9999 holds', () => {
    expect(text(against('gt', '0001-01-01'))).toEqual([`(${I(seen)} > ?)`, ['0001-01-01T00:00:00.000Z']]);
    expect(text(against('lt', '9999-12-31'))).toEqual([`(${I(seen)} < ?)`, ['9999-12-31T00:00:00.000Z']]);
  });

  it('does so in on, between columns and in the select list, and nowhere else', () => {
    const u = users();
    const p = posts();
    const at = column(u, 'seen_at');
    const flag = compare('gt', at, param(AT));
    const both = compare('lt', at, column(u, 'deleted_at'));
    const born = compare('gt', column(u, 'born_on'), param('2026-10-01'));
    const { sql, parameters } = render(
      select({
        from: u,
        columns: [output('flag', flag), output('at', at), output('born', born)],
        joins: [join('inner', p, both)],
        where: nullCheck(false, at),
        order: [order(at, 'asc')],
      }),
      metadataOn('sqlite'),
    );

    expect(sql).toBe(
      `select (${seen} >= ? and ${I(seen)} > ?) as "flag", ${seen} as "at", "u"."born_on" > ? as "born" from "twin_users" as "u" inner join "twin_posts" as "p" on ${I(seen)} < ${I('"u"."deleted_at"')} where ${seen} is null order by ${seen} asc nulls last`,
    );
    expect(parameters).toEqual(['2026-09-27', AT, '2026-10-01']);
  });

  it.each(['pgsql', 'mysql'] as const)('compares the bare column on %s', (driver) => {
    expect(where(driver, against('gt', AT)).sql).not.toContain('strftime');
    expect(where(driver, against('gt', AT)).parameters).toHaveLength(1);
  });
});

describe('contains', () => {
  it.each(drivers)('adds no condition for an empty text on %s', (driver) => {
    expect(where(driver, (u) => contains(column(u, 'name'), '')).sql).not.toContain('where');
    const beside = where(driver, (u) => logic('and', [contains(column(u, 'name'), ''), eq(u, 'id', 1)]));

    expect(beside.sql).not.toContain('1 = 1');
    expect(beside.parameters).toEqual([1]);
  });

  it('looks at the column of an empty text', () => {
    expect(() => where('sqlite', (u) => contains(column(u, 'nope'), ''))).toThrow('has no column "nope"');
    expect(() => where('sqlite', (u) => contains(column(u, 'active'), ''))).toThrow('contains() searches text');
  });

  it.each([
    [
      'sqlite',
      'where ((instr("u"."name", ?) > 0 or instr("u"."name", ?) > 0) and lower(replace("u"."name", ?, ?)) like ? escape \'!\')',
    ],
    [
      'pgsql',
      'where ((strpos(cast("u"."name" as text) collate "C", $1) > 0 or strpos(cast("u"."name" as text) collate "C", $2) > 0) and lower(replace(cast("u"."name" as text) collate "C", $3, $4)) like $5 escape \'!\')',
    ],
    [
      'mysql',
      "where ((locate(?, convert(`u`.`name` using utf8mb4) collate utf8mb4_0900_bin) > 0 or locate(?, convert(`u`.`name` using utf8mb4) collate utf8mb4_0900_bin) > 0) and lower(replace(replace(replace(convert(`u`.`name` using utf8mb4), ?, ?), ?, ?), ?, ?)) collate utf8mb4_0900_bin like ? escape '!')",
    ],
  ] as const)('folds capitals before lower() on %s', (driver, text) => {
    const written = where(driver, (u) => contains(column(u, 'name'), 'é_%!'));

    expect(written.sql.endsWith(text)).toBe(true);
    // On MySQL, two letters are replaced before `lower()` as well.
    const cuts = driver === 'mysql' ? ['\u023a', '\u2c65', '\u023e', '\u2c66'] : [];

    expect(written.parameters).toEqual(['é', 'É', 'É', 'é', ...cuts, '%é!_!%!!%']);
  });

  it('folds letter by letter', () => {
    expect(foldSearch('MÜLLER')).toEqual({ needle: 'müller', pairs: [['Ü', 'ü']] });
    expect(foldSearch('ẞ').needle).toBe('ß');
    expect(foldSearch('ẞ').pairs).toEqual([['ẞ', 'ß']]);
    expect(foldSearch('ΟΔΟΣ').needle).toBe('οδοσ');
    expect(foldSearch('ς')).toEqual({ needle: 'ς', pairs: [] });
    expect(foldSearch('İ')).toEqual({ needle: 'i', pairs: [['İ', 'i']] });
    expect(foldSearch('ü'.repeat(1000)).pairs).toEqual([['Ü', 'ü']]);
  });
});

describe('the builder before anything is sent', () => {
  // Nothing here gets as far as a connection.
  const db = readsOn<any>(() => {
    throw new Error('no connection');
  });
  const users = () => db.from('users') as any;
  const named = () => db.from({ u: 'users' }) as any;

  it.each([
    [-1, 'not a negative one'],
    [1.5, 'no whole number'],
    [Number.NaN, 'no whole number'],
    ['1', 'string'],
  ])('refuses limit and offset %j', (count, message) => {
    expect(() => users().limit(count)).toThrow(`limit() takes a whole number from 0`);
    expect(() => users().limit(count)).toThrow(message);
    expect(() => users().offset(count)).toThrow('offset() takes a whole number from 0');
  });

  it('refuses a direction that is not asc or desc', () => {
    expect(() => users().orderBy((u: any) => u.id, 'asc; drop table users')).toThrow("'asc' or 'desc'");
    expect(() => users().orderBy((u: any) => u.id, 'DESC')).toThrow("'asc' or 'desc'");
  });

  it.each([[{ u: 'users', p: 'posts' }], [{}], [{ u: 1 }], [[]], [1]])('refuses %j as a source', (given) => {
    expect(() => db.from(given as never)).toThrow('takes one alias for one table');
    expect(() => named().innerJoin(given, () => undefined)).toThrow('takes one alias for one table');
  });

  it('refuses an alias that is none', () => {
    expect(() => db.from({ 'u"': 'users' } as never)).toThrow('cannot be an alias');
  });

  it('refuses a callback that returns no condition, and a source for a column', () => {
    expect(() => users().where(() => undefined)).toThrow('where() takes a condition: the callback returned undefined.');
    expect(() => users().where((u: any) => u)).toThrow('"users" is a source: name one of its columns.');
    expect(() => named().where(({ u }: any) => u.id.eq(u))).toThrow('"u" is a source');
    expect(() => named().select(({ u }: any) => u)).toThrow('"u" is a source');
    expect(() => named().select(({ u }: any) => ({ id: u }))).toThrow('"u" is a source');
    expect(() => users().select((u: any) => u.id)).toThrow('select() takes an object');
    expect(() => users().select(() => ({ one: 1 }))).toThrow('"one" is no expression of this query.');
    expect(() => users().select(() => ({ one: undefined }))).toThrow('at least one column');
    expect(() => users().select((u: any) => ({ ...u }))).toThrow('A source is not a list of columns');
    expect(() => users().select((u: any) => ({ ['__proto__']: u.id }))).toThrow('the name is reserved');
  });

  it('refuses a query as a value, and lists that hold null, undefined, a hole or an expression', () => {
    expect(() => users().where((u: any) => u.id.eq(users()))).toThrow('A query cannot be used as a value');
    expect(() => users().where((u: any) => u.id.in([1, null]))).toThrow('cannot hold null');
    expect(() => users().where((u: any) => u.id.in([1, undefined]))).toThrow('undefined');
    const holes: number[] = [];

    holes.length = 2;
    expect(() => users().where((u: any) => u.id.notIn(holes))).toThrow('undefined');
    expect(() => users().where((u: any) => u.id.in([u.id]))).toThrow('holds values, not expressions');
    expect(() => users().where((u: any) => u.id.in(1))).toThrow('take a list');
    expect(() => users().where((u: any) => u.name.contains(1))).toThrow('contains() takes text');
    expect(() => users().where((u: any) => u.name.eq(null))).toThrow('isNull()');
  });

  it('takes no NUL or half a surrogate pair in contains()', () => {
    for (const text of ['a\0', '\ud800'])
      expect(() => users().where((u: any) => u.name.contains(text))).toThrow('NUL or half a surrogate pair');
  });

  it.each([
    ['set', (u: any) => (u.id = 1)],
    ['defined', (u: any) => Object.defineProperty(u, 'id', { value: 1 })],
    ['deleted', (u: any) => delete u.id],
  ])('lets no column of a source be %s', (_, change) => {
    expect(() => users().where(change)).toThrow('A source is not a list of columns');
  });

  it('cannot be awaited or returned from an async function', async () => {
    const query = users();

    await expect((async () => await query)()).rejects.toThrow('A query does not run by itself');
    await expect((async () => query)()).rejects.toThrow('A query does not run by itself');
    await expect((async () => await named())()).rejects.toThrow('A query does not run by itself');
  });

  it('leaves a query as it was when another is made from it', () => {
    const base = users();
    const limited = base.limit(1);

    expect(limited).not.toBe(base);
    expect(Object.isFrozen(limited)).toBe(true);
    expect(base.whereIf(undefined, () => undefined)).toBe(base);
    expect(base.whereIf(null, () => undefined)).toBe(base);
  });

  it('says what is missing where the builder is misused', async () => {
    expect(() => JSON.stringify(users())).toThrow('call rows() to get its rows');
    await expect((async () => await (named() as any))()).rejects.toThrow('call select() first');
    expect(() => users().limit(1e20)).toThrow('not one that is too large');
    expect(() => named().leftJoin({ p: 'posts' }, () => undefined)).toThrow(
      'leftJoin() takes a condition for on: the callback returned undefined.',
    );
    expect(() => checkAlias('é')).toThrow('ASCII letters');
    expect(() => checkAlias('__marmeon_a')).toThrow('reserved');
  });

  it('rejects instead of throwing from rows()', async () => {
    await expect(users().rows()).rejects.toThrow('no connection');
  });
});
