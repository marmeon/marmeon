import type { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { appOf, drivers, freshConnections } from '../__fixtures__/databases.ts';
import type { Connections, QueryEvent } from '../connections.ts';
import { Migrator } from '../migrations/migrator.ts';
import { workspaceTempDir } from '../../../../scripts/test/temp-dir.js';
import { checkColumn, below, mayStand, type ExpressionKind, type Naming, type Position } from './guard.ts';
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
  type ExpressionNode,
  type SelectNode,
  type Source,
} from './nodes.ts';
import { render } from './render.ts';
import { runStatement } from './statement.ts';

// Every way to put a secret column into a tree, one level and two levels down. The cases on Postgres and MySQL run in
// `pnpm test:pgsql` and `pnpm test:mysql`, which set MARMEON_TEST_PGSQL_URL and MARMEON_TEST_MYSQL_URL.

const migrations = new URL('./__fixtures__/migrations/', import.meta.url);
const HASH = 'ab'.repeat(32);

// One source for every tree: the nodes of a column name it by identity.
const u = source('twin_users', 'u', true);
let aliases = 0;

/** A select of its own, used as a value. */
function nested(over: (from: Source) => Partial<SelectNode>): SelectNode {
  const from = source('twin_posts', `v${aliases++}`, true);

  return select({ from, columns: [output('id', column(from, 'id'))], ...over(from) });
}

/** What a wrapper takes and gives: the types have to fit, so that no tree is refused for its types. */
type Type = 'text' | 'boolean' | 'number';
interface Wrapper {
  takes: Type | 'any';
  /** `same`: what it is given. */
  gives: Type | 'same';
  /** The part stands in an order. */
  sorts?: true;
  make(part: ExpressionNode, boolean: boolean): ExpressionNode;
}

const value = (boolean: boolean) => param(boolean ? true : 'a');

/** Keyed by the kind, so that a new kind of expression is not left out. A column and the two that ask for one are leaves. */
const BY_KIND = {
  column: {},
  revealed: {},
  'equals-hash': {},
  compare: {
    'compare left': { takes: 'any', gives: 'boolean', make: (x, b) => compare('eq', x, value(b)) },
    'compare right': { takes: 'any', gives: 'boolean', make: (x, b) => compare('lt', column(u, b ? 'active' : 'name'), x) },
  },
  logic: {
    logic: { takes: 'boolean', gives: 'boolean', make: (x) => logic('or', [nullCheck(true, column(u, 'id')), x]) },
  },
  'null-check': {
    'null-check': { takes: 'any', gives: 'boolean', make: (x) => nullCheck(false, x) },
  },
  in: {
    in: { takes: 'any', gives: 'boolean', make: (x, b) => inList(false, x, [value(b)]) },
    'in []': { takes: 'any', gives: 'boolean', make: (x) => inList(false, x, []) },
  },
  contains: {
    "contains 'É'": { takes: 'text', gives: 'boolean', make: (x) => contains(x, 'É') },
    "contains ''": { takes: 'text', gives: 'boolean', make: (x) => contains(x, '') },
  },
  select: {
    'select output': { takes: 'any', gives: 'same', make: (x) => nested(() => ({ columns: [output('x', x)] })) },
    'select where': { takes: 'boolean', gives: 'number', make: (x) => nested(() => ({ where: x })) },
    'select on': {
      takes: 'boolean',
      gives: 'number',
      make: (x) => nested(() => ({ joins: [join('inner', source('twin_posts', `j${aliases++}`, true), x)] })),
    },
    'select order': { takes: 'any', gives: 'number', sorts: true, make: (x) => nested(() => ({ order: [order(x, 'asc')] })) },
  },
} satisfies Record<ExpressionKind, Record<string, Wrapper>>;
const WRAPPERS: [string, Wrapper][] = Object.values(BY_KIND).flatMap((of) => Object.entries(of) as [string, Wrapper][]);

/** What goes around a number without a parameter of another type. */
const OVER_A_NUMBER = ['null-check', 'in []', 'select output', 'select order'];
const fits = (name: string, wrapper: Wrapper, part: Type) =>
  part === 'number' ? OVER_A_NUMBER.includes(name) : wrapper.takes === 'any' || wrapper.takes === part;

type Place = 'output' | 'where' | 'on' | 'order';
const PLACES: Record<Place, (x: ExpressionNode) => SelectNode> = {
  output: (x) => select({ from: u, columns: [output('x', x)] }),
  where: (x) => select({ from: u, columns: [output('x', column(u, 'id'))], where: nullCheck(true, x) }),
  on: (x) =>
    select({
      from: u,
      columns: [output('x', column(u, 'id'))],
      joins: [join('left', source('twin_posts', 'p', true), nullCheck(true, x))],
    }),
  order: (x) => select({ from: u, columns: [output('x', column(u, 'id'))], order: [order(x, 'desc')] }),
};

type Leaf = 'naked' | 'revealed' | 'equals-hash' | 'plain';
const LEAVES: Record<Leaf, { type: Type; make(): ExpressionNode }> = {
  naked: { type: 'text', make: () => column(u, 'token') },
  revealed: { type: 'text', make: () => revealed(column(u, 'token')) },
  'equals-hash': { type: 'boolean', make: () => equalsHash(column(u, 'token'), param(HASH)) },
  // The control: the same tree has to render, so that no tree is refused for another reason.
  plain: { type: 'text', make: () => column(u, 'name') },
};

const NOT_SENT = 'The query was not sent.';
const SELECTED = `this query selects it without asking. Read it with reveal() where its value is needed, or compare a hash with equalsHash(). ${NOT_SENT}`;
const CONDITION = `this query has a condition on it without asking. Compare a hash with equalsHash(), or ask for the column with reveal(). ${NOT_SENT}`;
const SORTED = `this query sorts by it or by what is computed from it. The order of the rows tells what a secret holds, so reveal() and equalsHash() are refused here too: select the column with reveal() and sort in your code. ${NOT_SENT}`;
const NAKED = '[marmeon:D9] twin_users.token is a secret column, and ';

/** Where the column of a refused tree stands. */
type Stands = 'output' | 'condition' | 'order';
const REFUSALS: Record<Stands, Partial<Record<Leaf, string>>> = {
  output: { naked: NAKED + SELECTED },
  condition: { naked: NAKED + CONDITION },
  order: {
    naked: NAKED + SORTED,
    revealed: `[marmeon:D9] twin_users.token is asked for with reveal(), and ${SORTED}`,
    'equals-hash': `[marmeon:D9] twin_users.token is asked for with equalsHash(), and ${SORTED}`,
  },
};

interface Tree {
  path: string;
  place: Place;
  leaf: Leaf;
  /** The names of the wrappers, outermost first. */
  wrappers: readonly string[];
  query(): SelectNode;
}

/** An order anywhere holds for what is below it; else the innermost condition of a nested select decides. */
function standsAt(place: Place, wrappers: readonly string[]): Stands {
  let stands: Stands = place === 'output' ? 'output' : place === 'order' ? 'order' : 'condition';

  for (const name of wrappers) {
    if (name === 'select order') stands = 'order';
    else if (stands !== 'order' && (name === 'select where' || name === 'select on')) stands = 'condition';
  }

  return stands;
}

function treesOf(place: Place, leaf: Leaf, outer: [string, Wrapper]): Tree[] {
  const { type, make } = LEAVES[leaf];
  const [outerName, over] = outer;
  const found: Tree[] = [];
  const add = (wrappers: string[], part: () => ExpressionNode) =>
    found.push({
      path: `${place}: ${[...wrappers, leaf].join(' > ')}`,
      place,
      leaf,
      wrappers,
      query: () => PLACES[place](part()),
    });

  if (fits(outerName, over, type)) add([outerName], () => over.make(make(), type === 'boolean'));
  for (const [innerName, under] of WRAPPERS) {
    if (!fits(innerName, under, type)) continue;
    const between = under.gives === 'same' ? type : under.gives;

    if (!fits(outerName, over, between)) continue;
    add([outerName, innerName], () => over.make(under.make(make(), type === 'boolean'), between === 'boolean'));
  }

  return found;
}

const places = Object.keys(PLACES) as Place[];
const leaves = Object.keys(LEAVES) as Leaf[];
const bare: Tree[] = places.flatMap((place) =>
  leaves.map((leaf) => ({
    path: `${place}: ${leaf}`,
    place,
    leaf,
    wrappers: [],
    query: () => PLACES[place](LEAVES[leaf].make()),
  })),
);
const groups = places.flatMap((place) =>
  leaves.flatMap((leaf) =>
    WRAPPERS.map((outer) => ({ place, leaf, outer: outer[0], trees: treesOf(place, leaf, outer) })).filter(
      (group) => group.trees.length,
    ),
  ),
);

it('generates every tree of one and of two levels', () => {
  expect(WRAPPERS).toHaveLength(12);
  expect(bare.length + groups.reduce((sum, group) => sum + group.trees.length, 0)).toBe(1488);
});

describe.each(drivers)('a secret column in every part of a tree, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;
  let db: Kysely<any>;
  let log: QueryEvent[];
  let stop: () => void;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const app = appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-guard-paths-'));

    await new Migrator(app, connections).migrate();
    db = connections.get();
  });
  afterAll(() => close());
  beforeEach(() => {
    stop?.();
    log = [];
    stop = connections.onQuery((event) => void log.push(event));
  });

  const run = (query: SelectNode) => runStatement(db, 'select', (metadata) => render(query, metadata));

  async function judge({ path, place, leaf, wrappers, query }: Tree): Promise<void> {
    const sorted = place === 'order' || wrappers.includes('select order');

    if (leaf === 'naked' || (leaf !== 'plain' && sorted)) {
      log.length = 0;
      await expect(run(query()), path).rejects.toThrow(new TypeError(REFUSALS[standsAt(place, wrappers)][leaf]!));
      expect(log, path).toEqual([]);

      return;
    }

    const { secrets } = render(query(), connections.metadata());

    // `on` is that of a left join here: a revealed column in it marks every output.
    expect([...secrets], path).toEqual(leaf === 'revealed' && (place === 'output' || place === 'on') ? ['x'] : []);
  }

  it('logs an allowed tree that is run, so an empty log means that nothing was sent', async () => {
    await run(PLACES.where(revealed(column(u, 'token'))));

    expect(log).toHaveLength(1);
  });

  it.each(bare)('$path', judge);

  // Without a null check around it: only what is a condition can stand so.
  const alone: [string, (x: ExpressionNode) => SelectNode][] = [
    ['where', (x) => select({ from: u, columns: [output('x', column(u, 'id'))], where: x })],
    [
      'one part of an `and` in where',
      (x) =>
        select({ from: u, columns: [output('x', column(u, 'id'))], where: logic('and', [nullCheck(true, column(u, 'id')), x]) }),
    ],
    [
      'on',
      (x) =>
        select({ from: u, columns: [output('x', column(u, 'id'))], joins: [join('left', source('twin_posts', 'p', true), x)] }),
    ],
  ];

  it.each(alone)('a bare condition in %s', async (path, put) => {
    log.length = 0;
    await expect(run(put(LEAVES.naked.make())), path).rejects.toThrow(new TypeError(REFUSALS.condition.naked!));
    expect(log).toEqual([]);

    expect([...render(put(LEAVES['equals-hash'].make()), connections.metadata()).secrets]).toEqual([]);
  });

  it.each(groups)('$place: $outer around $leaf', async ({ trees }) => {
    for (const tree of trees) await judge(tree);
  });
});

describe('the table of what may stand where', () => {
  const PLAIN: ExpressionKind[] = ['column', 'compare', 'logic', 'null-check', 'in', 'contains', 'select'];
  const ALL: ExpressionKind[] = [...PLAIN, 'revealed', 'equals-hash'];
  const TABLE = {
    output: ALL,
    condition: ALL,
    order: PLAIN,
    group: PLAIN,
    distinct: PLAIN,
    relation: [],
    'assign-secret': [],
    'assign-plain': [],
  } satisfies Record<Position, ExpressionKind[]>;

  it('the table is this', () => {
    const found = Object.fromEntries(
      (Object.keys(TABLE) as Position[]).map((position) => [
        position,
        (Object.keys(BY_KIND) as ExpressionKind[]).filter((kind) => mayStand(position, kind)).sort(),
      ]),
    );

    expect(found).toEqual(Object.fromEntries(Object.entries(TABLE).map(([position, kinds]) => [position, [...kinds].sort()])));
  });
});

describe.each(drivers)('a position nothing in a tree sets yet, on %s', (driver) => {
  let connections: Connections;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ connections, close } = await freshConnections(driver));
    const app = appOf([{ name: 'twins', migrations }], workspaceTempDir('marmeon-query-guard-positions-'));

    await new Migrator(app, connections).migrate();
    await connections.get<any>().selectFrom('twin_posts').select('id').execute();
  });
  afterAll(() => close());

  const namings: Naming[] = ['column', 'revealed', 'equals-hash'];
  const ASKED: Record<Naming, string> = {
    column: ' is a secret column',
    revealed: ' is asked for with reveal()',
    'equals-hash': ' is asked for with equalsHash()',
  };
  const refusal = (of: string) => new TypeError(`[marmeon:D9] ${of}, and it cannot stand here. ${NOT_SENT}`);

  it('`group`, `distinct`, `relation` and the assignments refuse', () => {
    const check = (name: string, naming: Naming, position: Position) => () =>
      checkColumn(connections.metadata(), 'twin_users', name, naming, position);

    for (const position of ['group', 'distinct', 'relation', 'assign-secret', 'assign-plain'] as const) {
      for (const naming of namings)
        expect(check('token', naming, position), `${position} ${naming}`).toThrow(refusal(`twin_users.token${ASKED[naming]}`));
      expect(below(position, 'condition'), position).toBe(position);
      expect(below(position, 'order'), position).toBe(position);
    }

    for (const position of ['group', 'distinct'] as const) {
      expect(check('name', 'column', position), position).not.toThrow();
      for (const naming of ['revealed', 'equals-hash'] as const)
        expect(check('name', naming, position), `${position} ${naming}`).toThrow(
          refusal(`twin_users.name${ASKED[naming].replace(' is a secret column', '')}`),
        );
    }

    for (const position of ['relation', 'assign-secret', 'assign-plain'] as const)
      expect(check('name', 'column', position), position).toThrow(refusal('twin_users.name'));
  });
});
