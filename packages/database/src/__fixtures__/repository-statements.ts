import type { TestDriver } from './databases.ts';

/** A statement as the server gets it: its text and its parameters. */
export type Statement = readonly [sql: string, parameters: readonly unknown[]];

/**
 * What each case of `repository-statements.test.ts` sends, per driver. An app sees these statements in its query log and its query plans: a line
 * changes only with a statement that is meant to change.
 */
export const statements: Readonly<Record<TestDriver, Readonly<Record<string, readonly Statement[]>>>> = {
  sqlite: {
    'find()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)',
        [1],
      ],
    ],
    'find() while the schema is not known': [
      ['select 1', []],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)',
        [1],
      ],
    ],
    'find() by a UUID': [
      ['select "ports"."id", "ports"."name" from "ports" where ("id" = ?)', ['01890a5d-ac96-774b-bcce-b302099a8057']],
    ],
    'find() by no UUID': [],
    'find() by a decimal': [['select "tariffs"."code", "tariffs"."label" from "tariffs" where ("code" = ?)', ['12.5']]],
    'find() by a secret key': [['select "lockers"."note" from "lockers" where ("token" = ?)', ['tok-1']]],
    'findOrFail()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)',
        [1],
      ],
    ],
    'findOrFail() with a relation': [
      [
        `select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at", (select json_object('id', "obj"."id", 'name', "obj"."name", 'deleted_at', "obj"."deleted_at") from (select "crews"."id", "crews"."name", "crews"."deleted_at" from "crews" where "crews"."id" = "sailors"."crew_id" and "crews"."deleted_at" is null limit 1) as obj) as "crew" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)`,
        [1],
      ],
    ],
    'exists()': [['select 1 as "found" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)', [1]]],
    'exists() by a decimal': [['select 1 as "found" from "tariffs" where ("code" = ?)', ['12.5']]],
    'exactComparison() by a decimal': [['select "code" from "tariffs" where "code" = ?', ['12.50']]],
    'count()': [['select count(*) as "count" from "sailors" where "sailors"."deleted_at" is null', []]],
    'count() while the schema is not known': [
      ['select count(*) as "count" from "sailors" where "sailors"."deleted_at" is null', []],
    ],
    'findBy()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = ?) limit ?',
        ['Ada', 1],
      ],
    ],
    'findBy() null': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("share" is null) limit ?',
        [1],
      ],
    ],
    'firstWhere()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("crew_id" = ? and "name" = ? and "aboard" = ? and "share" = ? and "badge" = ? and "deleted_at" is null) limit ?',
        [1, 'Ada', true, '12.5', new Uint8Array([1, 2]), 1],
      ],
    ],
    'firstWhere() with a value of another class': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = ? and "aboard" = ?) limit ?',
        ['Ada', 1, 1],
      ],
    ],
    'pluck()': [['select "name" from "sailors" where "sailors"."deleted_at" is null', []]],
    'pluck() while the schema is not known': [['select "name" from "sailors" where "sailors"."deleted_at" is null', []]],
    'chunk()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null order by "sailors"."id" asc limit ?',
        [2],
      ],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("sailors"."id" > ?) order by "sailors"."id" asc limit ?',
        [2, 2],
      ],
    ],
    'chunk() narrowed': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("aboard" = ?) order by "sailors"."id" asc limit ?',
        [true, 2],
      ],
    ],
    'paginate()': [
      [
        'select count(*) as "count" from (select 1 as "row" from "sailors" where "sailors"."deleted_at" is null) as "paginated"',
        [],
      ],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null order by "id" limit ? offset ?',
        [2, 2],
      ],
    ],
    'relation()': [
      ['begin immediate', []],
      ['select "id" from "crews" where "crews"."deleted_at" is null and ("id" = ?)', [1]],
      ['commit', []],
    ],
    'resolveRouteBinding()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)',
        [1],
      ],
    ],
    'resolveRouteBinding() by no key': [],
    'resolveRouteBinding() by a text column': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = ?)',
        ['Ada'],
      ],
    ],
    'resolveRouteBinding() by a decimal column': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("share" = ?)',
        ['12.50'],
      ],
    ],
    'resolveRouteBinding() scoped, with a relation': [
      [
        `select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at", (select json_object('id', "obj"."id", 'name', "obj"."name", 'deleted_at', "obj"."deleted_at") from (select "crews"."id", "crews"."name", "crews"."deleted_at" from "crews" where "crews"."id" = "sailors"."crew_id" and "crews"."deleted_at" is null limit 1) as obj) as "crew" from "sailors" where "sailors"."deleted_at" is null and ("id" = ? and "crew_id" = ?)`,
        [1, 1],
      ],
    ],
    'findByRouteKey()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = ?)',
        [1],
      ],
    ],
    'update()': [
      [
        'update "sailors" set "name" = ? where "sailors"."deleted_at" is null and ("id" = ?) returning "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at"',
        ['Ada L.', 1],
      ],
    ],
    'update() by a decimal': [
      ['update "tariffs" set "label" = ? where ("code" = ?) returning "tariffs"."code", "tariffs"."label"', ['dawn', '12.5']],
    ],
    'delete()': [
      [
        'update "sailors" set "deleted_at" = ? where ("id" = ? and "sailors"."deleted_at" is null)',
        [new Date('2026-01-02T03:04:05Z'), 3],
      ],
    ],
    'restore()': [['update "crews" set "deleted_at" = ? where "id" = ? and "deleted_at" is not null', [null, 10]]],
    'forceDelete()': [['delete from "sailors" where "id" = ?', [11]]],
    'delete() by a decimal': [['delete from "tariffs" where ("code" = ?)', ['7.25']]],
    'forceDelete() by a decimal': [['delete from "tariffs" where "code" = ?', ['99.5']]],
    'restore() by a decimal': [
      ['update "berths" set "deleted_at" = ? where "code" = ? and "deleted_at" is not null', [null, '1.5']],
    ],
  },
  pgsql: {
    'find()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'find() while the schema is not known': [
      ['select 1', []],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'find() by a UUID': [
      ['select "ports"."id", "ports"."name" from "ports" where ("id" = $1)', ['01890a5d-ac96-774b-bcce-b302099a8057']],
    ],
    'find() by no UUID': [],
    'find() by a decimal': [['select "tariffs"."code", "tariffs"."label" from "tariffs" where ("code" = $1)', ['12.5']]],
    'find() by a secret key': [['select "lockers"."note" from "lockers" where ("token" = $1)', ['tok-1']]],
    'findOrFail()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'findOrFail() with a relation': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at", (select to_json(obj) from (select "crews"."id", "crews"."name", "crews"."deleted_at" from "crews" where "crews"."id" = "sailors"."crew_id" and "crews"."deleted_at" is null limit 1) as obj) as "crew" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'exists()': [['select 1 as "found" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)', [1]]],
    'exists() by a decimal': [['select 1 as "found" from "tariffs" where ("code" = $1)', ['12.5']]],
    'exactComparison() by a decimal': [['select "code" from "tariffs" where "code" = $1', ['12.50']]],
    'count()': [['select count(*) as "count" from "sailors" where "sailors"."deleted_at" is null', []]],
    'count() while the schema is not known': [
      ['select count(*) as "count" from "sailors" where "sailors"."deleted_at" is null', []],
    ],
    'findBy()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = $1) limit $2',
        ['Ada', 1],
      ],
    ],
    'findBy() null': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("share" is null) limit $1',
        [1],
      ],
    ],
    'firstWhere()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("crew_id" = $1 and "name" = $2 and "aboard" = $3 and "share" = $4 and "badge" = $5 and "deleted_at" is null) limit $6',
        [1, 'Ada', true, '12.5', new Uint8Array([1, 2]), 1],
      ],
    ],
    'firstWhere() with a value of another class': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = $1 and "aboard" = $2) limit $3',
        ['Ada', 1, 1],
      ],
    ],
    'pluck()': [['select "name" from "sailors" where "sailors"."deleted_at" is null', []]],
    'pluck() while the schema is not known': [['select "name" from "sailors" where "sailors"."deleted_at" is null', []]],
    'chunk()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null order by "sailors"."id" asc limit $1',
        [2],
      ],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("sailors"."id" > $1) order by "sailors"."id" asc limit $2',
        [2, 2],
      ],
    ],
    'chunk() narrowed': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("aboard" = $1) order by "sailors"."id" asc limit $2',
        [true, 2],
      ],
    ],
    'paginate()': [
      [
        'select count(*) as "count" from (select 1 as "row" from "sailors" where "sailors"."deleted_at" is null) as "paginated"',
        [],
      ],
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null order by "id" limit $1 offset $2',
        [2, 2],
      ],
    ],
    'relation()': [
      ['begin', []],
      ['select "id" from "crews" where "crews"."deleted_at" is null and ("id" = $1) for update', [1]],
      ['commit', []],
    ],
    'resolveRouteBinding()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'resolveRouteBinding() by no key': [],
    'resolveRouteBinding() by a text column': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("name" = $1)',
        ['Ada'],
      ],
    ],
    'resolveRouteBinding() by a decimal column': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("share" = $1)',
        ['12.50'],
      ],
    ],
    'resolveRouteBinding() scoped, with a relation': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at", (select to_json(obj) from (select "crews"."id", "crews"."name", "crews"."deleted_at" from "crews" where "crews"."id" = "sailors"."crew_id" and "crews"."deleted_at" is null limit 1) as obj) as "crew" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1 and "crew_id" = $2)',
        [1, 1],
      ],
    ],
    'resolveRouteBinding() scoped by a decimal': [
      [
        'select "tolls"."id", "tolls"."tariff_id", "tolls"."label" from "tolls" where ("id" = $1 and "tariff_id" = $2)',
        [1, '12.50'],
      ],
    ],
    'findByRouteKey()': [
      [
        'select "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at" from "sailors" where "sailors"."deleted_at" is null and ("id" = $1)',
        [1],
      ],
    ],
    'update()': [
      [
        'update "sailors" set "name" = $1 where "sailors"."deleted_at" is null and ("id" = $2) returning "sailors"."id", "sailors"."crew_id", "sailors"."name", "sailors"."aboard", "sailors"."share", "sailors"."badge", "sailors"."deleted_at"',
        ['Ada L.', 1],
      ],
    ],
    'update() by a decimal': [
      ['update "tariffs" set "label" = $1 where ("code" = $2) returning "tariffs"."code", "tariffs"."label"', ['dawn', '12.5']],
    ],
    'delete()': [
      [
        'update "sailors" set "deleted_at" = $1 where ("id" = $2 and "sailors"."deleted_at" is null)',
        [new Date('2026-01-02T03:04:05Z'), 3],
      ],
    ],
    'restore()': [['update "crews" set "deleted_at" = $1 where "id" = $2 and "deleted_at" is not null', [null, 10]]],
    'forceDelete()': [['delete from "sailors" where "id" = $1', [11]]],
    'delete() by a decimal': [['delete from "tariffs" where ("code" = $1)', ['7.25']]],
    'forceDelete() by a decimal': [['delete from "tariffs" where "code" = $1', ['99.5']]],
    'restore() by a decimal': [
      ['update "berths" set "deleted_at" = $1 where "code" = $2 and "deleted_at" is not null', [null, '1.5']],
    ],
  },
  mysql: {
    'find()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'find() while the schema is not known': [
      ['select 1', []],
      ['select 1', []],
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'find() by a UUID': [
      [
        'select `ports`.`id`, `ports`.`name`, /* secret() */ `id` as `__marmeon_key` from `ports` where (`id` = ?) limit ?',
        ['01890a5d-ac96-774b-bcce-b302099a8057', 2],
      ],
    ],
    'find() by no UUID': [],
    'find() by a decimal': [
      [
        'select `tariffs`.`code`, `tariffs`.`label`, /* secret() */ `code` as `__marmeon_key` from `tariffs` where (`code` = cast(? as decimal(8, 2))) limit ?',
        ['12.5', 2],
      ],
    ],
    'find() by a secret key': [
      [
        'select `lockers`.`note`, /* secret() */ `token` as `__marmeon_key` from `lockers` where (`token` = ?) limit ?',
        ['tok-1', 2],
      ],
    ],
    'findOrFail()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'findOrFail() with a relation': [
      [
        "select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, (select json_object('id', `obj`.`id`, 'name', `obj`.`name`, 'deleted_at', `obj`.`deleted_at`) from (select `crews`.`id`, `crews`.`name`, `crews`.`deleted_at` from `crews` where `crews`.`id` = `sailors`.`crew_id` and `crews`.`deleted_at` is null limit 1) as obj) as `crew`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?",
        [1, 2],
      ],
    ],
    'exists()': [
      [
        'select /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'exists() by a decimal': [
      [
        'select /* secret() */ `code` as `__marmeon_key` from `tariffs` where (`code` = cast(? as decimal(8, 2))) limit ?',
        ['12.5', 2],
      ],
    ],
    'exactComparison() by a decimal': [['select `code` from `tariffs` where `code` = cast(? as decimal(8, 2))', ['12.5']]],
    'count()': [['select count(*) as `count` from `sailors` where `sailors`.`deleted_at` is null', []]],
    'count() while the schema is not known': [
      ['select count(*) as `count` from `sailors` where `sailors`.`deleted_at` is null', []],
    ],
    'findBy()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `name` as `__marmeon_key0` from `sailors` where `sailors`.`deleted_at` is null and (`name` = ? and cast(convert(`sailors`.`name` using utf8mb4) as binary) = cast(? as binary)) limit ?',
        ['Ada', 'Ada', 1],
      ],
    ],
    'findBy() null': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `sailors`.`deleted_at` is null and (`share` is null) limit ?',
        [1],
      ],
    ],
    'firstWhere()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `crew_id` as `__marmeon_key0`, /* secret() */ `name` as `__marmeon_key1`, /* secret() */ `aboard` as `__marmeon_key2`, /* secret() */ `share` as `__marmeon_key3`, /* secret() */ `badge` as `__marmeon_key4` from `sailors` where `sailors`.`deleted_at` is null and (`crew_id` = ? and `name` = ? and cast(convert(`sailors`.`name` using utf8mb4) as binary) = cast(? as binary) and `aboard` = ? and `share` = cast(? as decimal(8, 2)) and `badge` = ? and `deleted_at` is null) limit ?',
        [1, 'Ada', 'Ada', true, '12.5', new Uint8Array([1, 2]), 1],
      ],
    ],
    'firstWhere() with a value of another class': [],
    'pluck()': [['select `name` from `sailors` where `sailors`.`deleted_at` is null', []]],
    'pluck() while the schema is not known': [['select `name` from `sailors` where `sailors`.`deleted_at` is null', []]],
    'chunk()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `sailors`.`deleted_at` is null order by `sailors`.`id` asc limit ?',
        [2],
      ],
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `sailors`.`deleted_at` is null and (`sailors`.`id` > ?) order by `sailors`.`id` asc limit ?',
        [2, 2],
      ],
    ],
    'chunk() narrowed': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `sailors`.`deleted_at` is null and (`aboard` = ?) order by `sailors`.`id` asc limit ?',
        [true, 2],
      ],
    ],
    'paginate()': [
      [
        'select count(*) as `count` from (select 1 as `row` from `sailors` where `sailors`.`deleted_at` is null) as `paginated`',
        [],
      ],
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `sailors`.`deleted_at` is null order by `id` limit ? offset ?',
        [2, 2],
      ],
    ],
    'relation()': [
      ['begin', []],
      [
        'select `id`, /* secret() */ `id` as `__marmeon_key` from `crews` where `crews`.`deleted_at` is null and (`id` = ?) limit ? for update',
        [1, 2],
      ],
      ['commit', []],
    ],
    'resolveRouteBinding()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'resolveRouteBinding() by no key': [],
    'resolveRouteBinding() by a text column': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `name` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`name` = ?) limit ?',
        ['Ada', 2],
      ],
    ],
    'resolveRouteBinding() by a decimal column': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `share` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`share` = cast(? as decimal(8, 2))) limit ?',
        ['12.5', 2],
      ],
    ],
    'resolveRouteBinding() scoped, with a relation': [
      [
        "select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, (select json_object('id', `obj`.`id`, 'name', `obj`.`name`, 'deleted_at', `obj`.`deleted_at`) from (select `crews`.`id`, `crews`.`name`, `crews`.`deleted_at` from `crews` where `crews`.`id` = `sailors`.`crew_id` and `crews`.`deleted_at` is null limit 1) as obj) as `crew`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ? and `crew_id` = ?) limit ?",
        [1, 1, 2],
      ],
    ],
    'resolveRouteBinding() scoped by a decimal': [
      [
        'select `tolls`.`id`, `tolls`.`tariff_id`, `tolls`.`label`, /* secret() */ `id` as `__marmeon_key` from `tolls` where (`id` = ? and `tariff_id` = cast(? as decimal(8, 2))) limit ?',
        [1, '12.50', 2],
      ],
    ],
    'findByRouteKey()': [
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at`, /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ?',
        [1, 2],
      ],
    ],
    'update()': [
      ['begin', []],
      [
        'select /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ? for update',
        [1, 2],
      ],
      ['update `sailors` set `name` = ? where `sailors`.`deleted_at` is null and (`id` = ?)', ['Ada L.', 1]],
      [
        'select `sailors`.`id`, `sailors`.`crew_id`, `sailors`.`name`, `sailors`.`aboard`, `sailors`.`share`, `sailors`.`badge`, `sailors`.`deleted_at` from `sailors` where `id` = ?',
        [1],
      ],
      ['commit', []],
    ],
    'update() by a decimal': [
      ['begin', []],
      [
        'select /* secret() */ `code` as `__marmeon_key` from `tariffs` where (`code` = cast(? as decimal(8, 2))) limit ? for update',
        ['12.5', 2],
      ],
      ['update `tariffs` set `label` = ? where (`code` = cast(? as decimal(8, 2)))', ['dawn', '12.50']],
      ['select `tariffs`.`code`, `tariffs`.`label` from `tariffs` where `code` = cast(? as decimal(8, 2))', ['12.50']],
      ['commit', []],
    ],
    'delete()': [
      ['begin', []],
      [
        'select /* secret() */ `id` as `__marmeon_key` from `sailors` where `sailors`.`deleted_at` is null and (`id` = ?) limit ? for update',
        [3, 2],
      ],
      [
        'update `sailors` set `deleted_at` = ? where (`id` = ? and `sailors`.`deleted_at` is null)',
        [new Date('2026-01-02T03:04:05Z'), 3],
      ],
      ['commit', []],
    ],
    'restore()': [
      ['begin', []],
      [
        'select /* secret() */ `id` as `__marmeon_key` from `crews` where `id` = ? and `deleted_at` is not null limit ? for update',
        [10, 2],
      ],
      ['update `crews` set `deleted_at` = ? where `id` = ? and `deleted_at` is not null', [null, 10]],
      ['commit', []],
    ],
    'forceDelete()': [
      ['begin', []],
      ['select /* secret() */ `id` as `__marmeon_key` from `sailors` where `id` = ? limit ? for update', [11, 2]],
      ['delete from `sailors` where `id` = ?', [11]],
      ['commit', []],
    ],
    'delete() by a decimal': [
      ['begin', []],
      [
        'select /* secret() */ `code` as `__marmeon_key` from `tariffs` where (`code` = cast(? as decimal(8, 2))) limit ? for update',
        ['7.25', 2],
      ],
      ['delete from `tariffs` where (`code` = cast(? as decimal(8, 2)))', ['7.25']],
      ['commit', []],
    ],
    'forceDelete() by a decimal': [
      ['begin', []],
      [
        'select /* secret() */ `code` as `__marmeon_key` from `tariffs` where `code` = cast(? as decimal(8, 2)) limit ? for update',
        ['99.5', 2],
      ],
      ['delete from `tariffs` where `code` = cast(? as decimal(8, 2))', ['99.50']],
      ['commit', []],
    ],
    'restore() by a decimal': [
      ['begin', []],
      [
        'select /* secret() */ `code` as `__marmeon_key` from `berths` where `code` = cast(? as decimal(8, 2)) and `deleted_at` is not null limit ? for update',
        ['1.5', 2],
      ],
      [
        'update `berths` set `deleted_at` = ? where `code` = cast(? as decimal(8, 2)) and `deleted_at` is not null',
        [null, '1.50'],
      ],
      ['commit', []],
    ],
  },
};
