import type { JsonSchema, JsonValue } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { rules as r, toJsonSchema, type Rule } from './index.ts';

const DIALECT = 'https://json-schema.org/draft/2020-12/schema';

/** The schema of `rule` without its `$schema`: what a field of an object would hold. */
function node(rule: Rule<any, any>, io: 'input' | 'output' = 'input'): JsonSchema {
  const { $schema, ...rest } = toJsonSchema(rule, { io });

  expect($schema).toBe(DIALECT);

  return rest;
}

/** Whether `rule` takes `value`, synchronously. */
function takes(rule: Rule<any, any>, value: unknown): boolean {
  const result = rule['~standard'].validate(value);

  if (result instanceof Promise) throw new Error('an async rule in a sync test');

  return result.issues === undefined;
}

/** Every node and value of a schema, with its path: a walk that finds an `undefined`, an empty `enum` or `anyOf`, wherever it is. */
function walk(value: JsonValue | undefined, path: string, visit: (value: JsonValue | undefined, path: string) => void): void {
  visit(value, path);
  if (Array.isArray(value)) value.forEach((item, index) => walk(item, `${path}[${index}]`, visit));
  else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`, visit);
  }
}

class Repository {
  query(): never {
    throw new Error('never run: a schema asks no database');
  }
}

describe('toJsonSchema(): the types', () => {
  it.each<[string, Rule<any, any>, JsonSchema]>([
    ['r.string()', r.string(), { type: 'string' }],
    ['r.number()', r.number(), { type: 'number' }],
    ['r.integer()', r.integer(), { type: 'integer' }],
    ['r.boolean()', r.boolean(), { type: 'boolean' }],
    ['r.accepted()', r.accepted(), { const: true }],
    ['r.port()', r.port(), { type: 'integer', minimum: 1, maximum: 65535 }],
    ['r.in([…])', r.in(['draft', 'published']), { enum: ['draft', 'published'] }],
    ['r.literal()', r.literal(25), { const: 25 }],
    ['r.array()', r.array(r.integer()), { type: 'array', items: { type: 'integer' } }],
    ['r.list()', r.list(r.email()), { type: 'array', items: node(r.email()) }],
  ])('%s', (_name, rule, expected) => {
    expect(node(rule)).toEqual(expected);
  });

  it('says what JSON sends: a form\'s spelling ("42", "on") is the rule\'s alone', () => {
    expect(takes(r.integer(), '42')).toBe(true);
    expect(node(r.integer())).toEqual({ type: 'integer' });
    expect(takes(r.boolean(), 'on')).toBe(true);
    expect(node(r.boolean())).toEqual({ type: 'boolean' });
    expect(takes(r.in([10, 25]), '25')).toBe(true);
    expect(node(r.in([10, 25]))).toEqual({ enum: [10, 25] });
    expect(takes(r.list(r.string()), 'a, b')).toBe(true);
    expect(node(r.list(r.string()))).toEqual({ type: 'array', items: { type: 'string' } });
  });

  it('writes each option of r.in() once, and none JSON cannot carry: no value left is a schema no value meets', () => {
    expect(node(r.in(['a', 'a', 'b']))).toEqual({ enum: ['a', 'b'] });
    expect(node(r.in([1, Number.NaN, Number.POSITIVE_INFINITY]))).toEqual({ const: 1 });
    expect(node(r.in([Number.NaN] as unknown as [number]))).toEqual({ not: {} });
  });

  it('a union is anyOf its options, each once; one option is that option', () => {
    expect(node(r.union([r.literal('all'), r.integer().min(1)]))).toEqual({
      anyOf: [{ const: 'all' }, { type: 'integer', minimum: 1 }],
    });
    expect(node(r.union([r.string(), r.string()]))).toEqual({ type: 'string' });
  });

  it('the output of a rule that converts is what it becomes', () => {
    expect(node(r.integer(), 'output')).toEqual({ type: 'integer' });
    expect(node(r.accepted(), 'output')).toEqual({ const: true });
    expect(node(r.localDateTime('Europe/Berlin'), 'output')).toEqual({ type: 'string', format: 'date-time' });
  });
});

describe('toJsonSchema(): the checks it can say', () => {
  it.each<[string, Rule<any, any>, JsonSchema]>([
    ['required() of a string', r.string().required(), { type: 'string', minLength: 1 }],
    ['between() of a string', r.string().between(2, 30), { type: 'string', minLength: 2, maxLength: 30 }],
    ['min() and max() of a number', r.number().min(-1.5).max(2.5), { type: 'number', minimum: -1.5, maximum: 2.5 }],
    ['required() of a list', r.array(r.string()).required(), { type: 'array', items: { type: 'string' }, minItems: 1 }],
    [
      'between() of a list',
      r.array(r.string()).between(1, 3),
      { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 3 },
    ],
    ['regex() with u', r.string().regex(/^[a-z0-9-]+$/u), { type: 'string', pattern: '^[a-z0-9-]+$' }],
    ['regex() with the flags the rule drops', r.string().regex(/^\d+$/guy), { type: 'string', pattern: '^\\d+$' }],
  ])('%s', (_name, rule, expected) => {
    expect(node(rule)).toEqual(expected);
  });

  it('a length between two whole numbers is the whole number inside; a negative maximum leaves no value', () => {
    expect(node(r.string().min(2.5).max(4.5))).toEqual({ type: 'string', minLength: 3, maxLength: 4 });
    expect(node(r.string().min(-3))).toEqual({ type: 'string' });
    expect(node(r.string().max(-1))).toEqual({ type: 'string', not: {} });
    expect(takes(r.string().max(-1), '')).toBe(false);
    expect(node(r.array(r.string()).max(1.5))).toEqual({ type: 'array', items: { type: 'string' }, maxItems: 1 });
  });

  it('two bounds of one kind keep the stricter; a second pattern goes into allOf', () => {
    expect(node(r.string().min(3).min(5).max(9).max(7))).toEqual({ type: 'string', minLength: 5, maxLength: 7 });
    expect(node(r.string().regex(/^a/u).regex(/b$/u))).toEqual({ type: 'string', pattern: '^a', allOf: [{ pattern: 'b$' }] });
    expect(node(r.string().regex(/^a/u).regex(/b$/u).regex(/b$/u))).toEqual({
      type: 'string',
      pattern: '^a',
      allOf: [{ pattern: 'b$' }],
    });
  });

  it('counts characters as JSON Schema does: code points', () => {
    expect(takes(r.string().max(1), '😀')).toBe(true);
    expect(node(r.string().max(1))).toEqual({ type: 'string', maxLength: 1 });
  });

  it('email(), uuid() and isoTimestamp() carry the pattern the rule checks', () => {
    for (const [rule, format] of [
      [r.email(), 'email'],
      [r.uuid(), 'uuid'],
      [r.isoTimestamp(), 'date-time'],
    ] as const) {
      const schema = node(rule);

      expect(schema).toEqual({ type: 'string', format, pattern: expect.any(String) });
      expect(schema['x-marmeon-checks']).toBeUndefined();
    }
  });
});

describe('toJsonSchema(): a pattern takes what the rule takes', () => {
  const agree = (rule: Rule<any, any>, values: readonly string[]) => {
    const pattern = new RegExp(node(rule).pattern as string, 'u');

    for (const value of values) expect([value, pattern.test(value)]).toEqual([value, takes(rule, value)]);
  };

  it('email()', () => {
    agree(r.email(), [
      'ada@example.com',
      'a.b+c-d_e@sub.example.co',
      'ADA@EXAMPLE.COM',
      'ada@localhost',
      'ada@@example.com',
      'ada@example.c',
      '.ada@example.com',
      'ädä@example.com',
      'ada@exämple.com',
      ' ada@example.com',
    ]);
  });

  it('uuid(), in either case and never with a prefix', () => {
    agree(r.uuid(), [
      '123e4567-e89b-12d3-a456-426614174000',
      '123E4567-E89B-12D3-A456-426614174000',
      'urn:uuid:123e4567-e89b-12d3-a456-426614174000',
      '123e4567e89b12d3a456426614174000',
      '123e4567-e89b-12d3-a456-42661417400g',
    ]);
  });

  it('isoTimestamp()', () => {
    agree(r.isoTimestamp(), [
      '2026-10-07T14:30:00Z',
      '2026-10-07T14:30:00.123456789+02:00',
      '2026-10-07 14:30:00 +0200',
      '2026-10-07T14:30Z',
      '2026-10-07T24:00:00Z',
      '2026-13-07T14:30:00Z',
      '2026-10-07t14:30:00z',
    ]);
  });

  it('date() and localDateTime() leave only what the pattern cannot say: whether the day exists', () => {
    const date = new RegExp(node(r.date()).pattern as string, 'u');
    const local = new RegExp(node(r.localDateTime('Europe/Berlin')).pattern as string, 'u');

    for (const value of ['2026-10-07', '2026-1-07', '2026-10-07T00:00', ''])
      expect(date.test(value)).toBe(takes(r.date(), value));
    expect([date.test('2026-02-30'), takes(r.date(), '2026-02-30')]).toEqual([true, false]);
    expect(node(r.date())['x-marmeon-checks']).toEqual(['date']);

    for (const value of ['2026-10-07T14:30', '2026-10-07T14:30:59', '2026-10-07T24:00', '2026-10-07 14:30']) {
      expect(local.test(value)).toBe(takes(r.localDateTime('Europe/Berlin'), value));
    }

    expect(node(r.localDateTime('Europe/Berlin'))['x-marmeon-checks']).toEqual(['localDateTime']);
  });

  it('regex(): a flag JSON Schema cannot say, or a source that does not compile with u, is left to the rule', () => {
    expect(node(r.string().regex(/^abc$/i))).toEqual({ type: 'string', 'x-marmeon-checks': ['regex'] });
    expect(node(r.string().regex(/^a.c$/s))).toEqual({ type: 'string', 'x-marmeon-checks': ['regex'] });
    // An identity escape: fine without `u`, a syntax error with it.
    const escaped = new RegExp('^\\-$');

    expect(() => new RegExp(escaped.source, 'u')).toThrow(SyntaxError);
    expect(node(r.string().regex(escaped))).toEqual({ type: 'string', 'x-marmeon-checks': ['regex'] });
    expect(takes(r.string().regex(escaped), '-')).toBe(true);
    expect(node(r.string().regex(/^\p{L}+$/u))).toEqual({ type: 'string', pattern: '^\\p{L}+$' });
  });

  it('regex() without u keeps its pattern as a hint and names itself: read with u, some patterns mean something else', () => {
    // `\u{2}` is "u twice" without the flag, the character U+0002 with it.
    const braces = new RegExp('^\\u{2}$');

    expect([takes(r.string().regex(braces), 'uu'), new RegExp(braces.source, 'u').test('uu')]).toEqual([true, false]);
    expect(node(r.string().regex(braces))).toEqual({ type: 'string', pattern: '^\\u{2}$', 'x-marmeon-checks': ['regex'] });
    expect(node(r.string().regex(/^.$/))).toEqual({ type: 'string', pattern: '^.$', 'x-marmeon-checks': ['regex'] });
  });
});

describe('toJsonSchema(): what it leaves to the rule is named', () => {
  it.each<[string, Rule<any, any>, JsonSchema]>([
    ['custom()', r.string().custom((value) => value !== 'admin'), { type: 'string', 'x-marmeon-checks': ['custom'] }],
    ['unique()', r.email().unique(Repository, 'email'), { ...node(r.email()), 'x-marmeon-checks': ['unique'] }],
    ['exists()', r.integer().exists(Repository, 'id'), { type: 'integer', 'x-marmeon-checks': ['exists'] }],
    ['url()', r.url(), { type: 'string', format: 'uri', 'x-marmeon-checks': ['url'] }],
    ['wellFormed()', r.string().wellFormed(), { type: 'string', 'x-marmeon-checks': ['wellFormed'] }],
    ['timeZone()', r.timeZone(), { type: 'string', 'x-marmeon-checks': ['timeZone'] }],
    ['r.value()', r.value<string>(() => undefined), { 'x-marmeon-checks': ['value'] }],
  ])('%s', (_name, rule, expected) => {
    expect(node(rule)).toEqual(expected);
  });

  it('a step that cleans the text is named once a check follows it: the check judges the cleaned text', () => {
    expect(node(r.string().trim())).toEqual({ type: 'string' });
    expect(node(r.string().trim().required())).toEqual({ type: 'string', minLength: 1, 'x-marmeon-checks': ['trim'] });
    expect(takes(r.string().trim().required(), '   ')).toBe(false);
    expect(node(r.string().lowercase().trim().email())['x-marmeon-checks']).toEqual(['lowercase', 'trim']);
    expect(
      node(
        r
          .string()
          .normalize((value) => value.normalize('NFC'))
          .max(3),
      )['x-marmeon-checks'],
    ).toEqual(['normalize']);
  });

  it('a cleaning step stays pending through optional(), nullable() and a union: the check after them judges the cleaned text', () => {
    const optional = r
      .string()
      .trim()
      .optional()
      .custom((value) => value !== 'admin');

    expect(takes(optional, '  admin  ')).toBe(false);
    expect(node(optional)['x-marmeon-checks']).toEqual(['trim', 'custom']);
    expect(node(r.string().trim().optional())['x-marmeon-checks']).toBeUndefined();

    const union = r.union([r.string().lowercase(), r.integer()]).custom(() => true);

    expect(node(union)['x-marmeon-checks']).toEqual(['lowercase', 'custom']);
  });

  it('the output is clean already: the cleaning steps are no mark there', () => {
    expect(node(r.string().trim().required(), 'output')).toEqual({ type: 'string', minLength: 1 });
  });

  it('a cleaning step after a check: its output no longer holds to the check, so the output drops it and names the step', () => {
    const short = r.string().min(3).trim();

    expect(short['~standard'].validate('   ')).toEqual({ value: '' });
    expect(node(short, 'output')).toEqual({ type: 'string', 'x-marmeon-checks': ['trim'] });
    expect(node(short)).toEqual({ type: 'string', minLength: 3 });
    expect(node(r.string().regex(/^ABC$/u).lowercase().max(5), 'output')).toEqual({
      type: 'string',
      maxLength: 5,
      'x-marmeon-checks': ['lowercase'],
    });
    expect(node(r.string().trim().max(5).trim(), 'output')).toEqual({ type: 'string', 'x-marmeon-checks': ['trim'] });
  });

  it('transform(): the input is the rule before it, the output can be anything', () => {
    const words = r
      .string()
      .max(200)
      .transform((text) => text.split(' '));

    expect(node(words)).toEqual({ type: 'string', maxLength: 200 });
    expect(node(words, 'output')).toEqual({ 'x-marmeon-checks': ['transform'] });
    expect(
      node(
        words.custom((list) => list.length < 5),
        'output',
      ),
    ).toEqual({ 'x-marmeon-checks': ['transform', 'custom'] });
  });

  it('names each part once, in the order of the rule', () => {
    expect(
      node(
        r
          .string()
          .custom(() => true)
          .custom(() => true)
          .unique(Repository, 'slug'),
      )['x-marmeon-checks'],
    ).toEqual(['custom', 'unique']);
  });
});

describe('toJsonSchema(): missing values and null', () => {
  const fields = r.object({
    plain: r.string(),
    optional: r.string().optional(),
    nullable: r.string().nullable(),
    nullish: r.string().nullable().optional(),
    filled: r.integer().default(1),
    accepted: r.accepted(),
    union: r.union([r.string().optional(), r.integer()]),
    value: r.value<string>((value) => (typeof value === 'string' ? undefined : 'Missing.')),
  });

  it('an object requires what its rule requires: the field missing is refused exactly where `required` names it', () => {
    const valid = { plain: 'a', optional: 'b', nullable: null, nullish: null, filled: 2, accepted: true, union: 3, value: 'c' };
    const input = toJsonSchema(fields);

    expect(takes(fields, valid)).toBe(true);
    expect(input.required).toEqual(['plain', 'nullable', 'accepted', 'union']);

    for (const key of Object.keys(valid).filter((key) => key !== 'value')) {
      const { [key]: _left, ...rest } = valid as Record<string, unknown>;

      expect([key, takes(fields, rest)]).toEqual([key, !(input.required as string[]).includes(key)]);
    }

    // r.value(): its check decides, so the schema never requires it and names the rule.
    expect(takes(fields, { ...valid, value: undefined })).toBe(false);
    expect((input.properties as JsonSchema).value).toEqual({ 'x-marmeon-checks': ['value'] });
  });

  it('the output has every field but an optional one without a default', () => {
    expect(toJsonSchema(fields, { io: 'output' }).required).toEqual(['plain', 'nullable', 'filled', 'accepted', 'union']);
    expect(fields['~standard'].validate({ plain: 'a', nullable: null, accepted: true, union: 3, value: 'c' })).toEqual({
      value: { plain: 'a', nullable: null, filled: 1, accepted: true, union: 3, value: 'c' },
    });
  });

  it('nullable() adds null to the type, the options or an anyOf', () => {
    expect(node(r.string().max(3).nullable())).toEqual({ type: ['string', 'null'], maxLength: 3 });
    expect(node(r.in(['a', 'b']).nullable())).toEqual({ enum: ['a', 'b', null] });
    expect(node(r.literal('a').nullable())).toEqual({ enum: ['a', null] });
    expect(node(r.union([r.string(), r.integer()]).nullable())).toEqual({
      anyOf: [{ anyOf: [{ type: 'string' }, { type: 'integer' }] }, { type: 'null' }],
    });
    expect(node(r.value(() => undefined).nullable())).toEqual({ 'x-marmeon-checks': ['value'] });
    expect(node(r.string().nullable().nullable())).toEqual({ type: ['string', 'null'] });
    expect(takes(r.string().max(3).nullable(), null)).toBe(true);
  });

  it('nullable() never puts null under a keyword that would refuse it: `not` and `allOf` hold for null too', () => {
    const none = r.string().max(-1).nullable();

    expect(takes(none, null)).toBe(true);
    expect(node(none)).toEqual({ anyOf: [{ type: 'string', not: {} }, { type: 'null' }] });
    expect(node(r.string().regex(/^a/u).regex(/b$/u).nullable())).toEqual({
      anyOf: [{ type: 'string', pattern: '^a', allOf: [{ pattern: 'b$' }] }, { type: 'null' }],
    });
    expect(node(r.in([Number.NaN] as unknown as [number]).nullable())).toEqual({ type: 'null' });
  });

  it('a mark stays with the value it belongs to, and a step after the modifier adds its own', () => {
    expect(node(r.date().nullable())).toEqual({
      type: ['string', 'null'],
      format: 'date',
      pattern: '^\\d{4}-\\d{2}-\\d{2}$',
      'x-marmeon-checks': ['date'],
    });
    expect(
      node(
        r
          .string()
          .optional()
          .custom(() => true),
      ),
    ).toEqual({ type: 'string', 'x-marmeon-checks': ['custom'] });
  });

  it('default() writes the default into the input, a copy of it', () => {
    const tags = r.array(r.string()).default(['news']);
    const schema = node(tags);

    expect(schema).toEqual({ type: 'array', items: { type: 'string' }, default: ['news'] });
    (schema.default as string[]).push('changed');
    expect(node(tags).default).toEqual(['news']);
    expect(tags['~standard'].validate(undefined)).toEqual({ value: ['news'] });
  });

  it("the output of default() is the rule's value or the default, which the rule never checks", () => {
    const page = r.integer().min(1).default(0);

    expect(page['~standard'].validate(undefined)).toEqual({ value: 0 });
    expect(node(page, 'output')).toEqual({ anyOf: [{ type: 'integer', minimum: 1 }, { const: 0 }] });
    expect(node(r.in(['all', 'mine']).default('all'), 'output')).toEqual({ enum: ['all', 'mine'] });
    expect(node(r.literal('all').default('all'), 'output')).toEqual({ const: 'all' });
    expect(node(r.value<Date>(() => undefined).default(new Date(0)), 'output')).toEqual({
      'x-marmeon-checks': ['value', 'default'],
    });
  });

  it('a default that is no JSON is left out', () => {
    const at = r.value<Date>(() => undefined).default(new Date(0));

    expect(node(at)).toEqual({ 'x-marmeon-checks': ['value'] });
  });

  const cyclic: Record<string, unknown> = {};
  const withHole = () => {
    const list = [1, 2, 3];

    delete list[1];

    return list;
  };

  cyclic.self = cyclic;

  it.each<[string, unknown]>([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['undefined in an object', { a: undefined }],
    ['undefined in a list', [undefined]],
    ['a list with a hole', withHole()],
    ['a symbol key', { [Symbol('s')]: 1 }],
    ['a getter', Object.defineProperty({}, 'a', { get: () => 1, enumerable: true })],
    ['a key that is not enumerable', Object.defineProperty({}, 'a', { value: 1, enumerable: false })],
    ['a cycle', cyclic],
    ['a class instance', new (class Point {})()],
    ['a function', () => 1],
  ])('a default that is no JSON is left out: %s', (_name, value) => {
    expect(Object.hasOwn(node(r.value(() => undefined).default(value as never)), 'default')).toBe(false);
  });

  it('a default of plain JSON is written, the same value twice in it too', () => {
    const shared = [1];

    expect(node(r.value(() => undefined).default({ x: shared, y: shared } as never)).default).toEqual({ x: [1], y: [1] });
    expect(node(r.value(() => undefined).default(Object.assign(Object.create(null), { a: 1 }) as never)).default).toEqual({
      a: 1,
    });
  });
});

describe('toJsonSchema(): objects', () => {
  it('no other key: the rule leaves it out', () => {
    const rule = r.object({ title: r.string() });

    expect(node(rule)).toEqual({
      type: 'object',
      properties: { title: { type: 'string' } },
      required: ['title'],
      additionalProperties: false,
    });
    expect(rule['~standard'].validate({ title: 'a', extra: 1 })).toEqual({ value: { title: 'a' } });
    expect(node(r.object({}))).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  });

  it('a field named __proto__ is a field of the schema, not its prototype', () => {
    const schema = toJsonSchema(r.object({ ['__proto__']: r.string() }));
    const properties = schema.properties as JsonSchema;

    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect(schema.required).toEqual(['__proto__']);
    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
  });

  it("a field of .when() is never required; the condition is the rule's", () => {
    const rule = r
      .object({ kind: r.in(['person', 'company']), name: r.string().max(10) })
      .when((data) => data.kind === 'company', { vat: r.string().required(), name: r.string().max(200) });

    expect(node(rule)).toEqual({
      type: 'object',
      properties: {
        kind: { enum: ['person', 'company'] },
        name: { type: 'string', maxLength: 10 },
        vat: { type: 'string', minLength: 1 },
      },
      required: ['kind', 'name'],
      additionalProperties: false,
      'x-marmeon-checks': ['when'],
    });
    // The output of a field in both may be either rule's.
    expect((node(rule, 'output').properties as JsonSchema).name).toEqual({
      anyOf: [
        { type: 'string', maxLength: 10 },
        { type: 'string', maxLength: 200 },
      ],
    });
  });

  it("a field only .when() blocks name is either block's rule, on both sides", () => {
    const rule = r
      .object({})
      .when(() => true, { k: r.string() })
      .when(() => false, { k: r.integer() });

    for (const io of ['input', 'output'] as const) {
      expect((node(rule, io).properties as JsonSchema).k).toEqual({ anyOf: [{ type: 'string' }, { type: 'integer' }] });
    }
  });

  it('confirmed(): the confirmation is required only where its field is, and named once', () => {
    const optional = r.object({ password: r.string().optional() }).confirmed('password');

    expect(node(optional).required).toBeUndefined();
    expect((node(optional).properties as JsonSchema).password_confirmation).toEqual({ type: 'string' });
    expect(takes(optional, {})).toBe(true);

    const declared = r.object({ password: r.string(), password_confirmation: r.string() }).confirmed('password');

    expect(node(declared).required).toEqual(['password', 'password_confirmation']);
  });

  it('confirmed(): the input has the confirmation field, the output does not', () => {
    const rule = r.object({ password: r.string().min(8) }).confirmed('password');

    expect(node(rule)).toEqual({
      type: 'object',
      properties: { password: { type: 'string', minLength: 8 }, password_confirmation: { type: 'string', minLength: 8 } },
      required: ['password', 'password_confirmation'],
      additionalProperties: false,
      'x-marmeon-checks': ['confirmed'],
    });
    expect(takes(rule, { password: 'long enough' })).toBe(false);
    expect(node(rule, 'output')).toEqual({
      type: 'object',
      properties: { password: { type: 'string', minLength: 8 } },
      required: ['password'],
      additionalProperties: false,
    });
  });

  it("an object check names itself on the object; a field's mark stays on the field", () => {
    const rule = r
      .object({ starts_at: r.isoTimestamp(), ends_at: r.isoTimestamp().custom(() => true) })
      .custom(() => true, { field: 'ends_at' });
    const schema = node(rule);

    expect(schema['x-marmeon-checks']).toEqual(['custom']);
    expect(((schema.properties as JsonSchema).ends_at as JsonSchema)['x-marmeon-checks']).toEqual(['custom']);
    expect(((schema.properties as JsonSchema).starts_at as JsonSchema)['x-marmeon-checks']).toBeUndefined();
  });

  it('r.localDateTime({ field }) takes the shape of the field, and gives back the instant', () => {
    const rule = r.object({ zone: r.timeZone(), at: r.localDateTime({ field: 'zone' }) });

    expect((node(rule).properties as JsonSchema).at).toEqual(node(r.localDateTime('UTC')));
    expect((node(rule, 'output').properties as JsonSchema).at).toEqual({ type: 'string', format: 'date-time' });
  });
});

describe('toJsonSchema(): the schema itself', () => {
  const everything = r
    .object({
      text: r.string().trim().required().max(120).regex(/x/i),
      maybe: r.email().nullable().optional(),
      picks: r.array(r.in(['a', 'b']).nullable()).between(0, 3),
      either: r.union([r.literal(1), r.boolean(), r.object({ deep: r.date().default('2026-01-01') })]),
      own: r.value(() => undefined).optional(),
      list: r.list(r.uuid()).default([]),
      zone: r.timeZone(),
      at: r.localDateTime({ field: 'zone' }),
      words: r.string().transform((text) => text.split(' ')),
    })
    .when(() => true, { extra: r.integer().optional() })
    .confirmed('text')
    .custom(() => true);

  it.each(['input', 'output'] as const)('%s: plain JSON, with no undefined, no empty enum, anyOf, allOf or required', (io) => {
    const schema = toJsonSchema(everything, { io });

    expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    walk(schema, '$', (value, path) => {
      expect(value, path).not.toBeUndefined();
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        for (const key of ['enum', 'anyOf', 'oneOf', 'allOf', 'required']) {
          if (Object.hasOwn(value, key))
            expect(((value as JsonSchema)[key] as unknown[]).length, `${path}.${key}`).toBeGreaterThan(0);
        }
      }
    });
  });

  it('is a copy on every call, shared with nothing: changing a nested value changes neither the rule, the next call nor a sibling', () => {
    const plans = r.in(['free', 'pro']);
    const rule = r.object({ plan: plans, none: r.string().max(-1), password: r.string().min(8) }).confirmed('password');
    const baseline = toJsonSchema(rule);
    const first = toJsonSchema(rule) as any;

    first.properties.plan.enum.push('enterprise');
    first.properties.none.not.type = 'number';
    first.properties.password.description = 'changed';

    expect(first.properties.password_confirmation.description).toBeUndefined();
    expect(toJsonSchema(rule)).toEqual(baseline);
    expect(toJsonSchema(r.object({ plan: plans.optional() })).properties).toEqual({ plan: { enum: ['free', 'pro'] } });
    expect(takes(plans, 'enterprise')).toBe(false);
  });

  it('describes a rule without running it: no check, no database, no condition', () => {
    let ran = 0;
    const count = () => {
      ran++;

      return true;
    };
    const rule = r
      .object({ email: r.email().unique(Repository, 'email'), own: r.value(() => (ran++, undefined)) })
      .when(count, { extra: r.string().custom(count) })
      .custom(count);

    expect(toJsonSchema(rule).properties).toEqual({
      email: { ...node(r.email()), 'x-marmeon-checks': ['unique'] },
      own: { 'x-marmeon-checks': ['value'] },
      extra: { type: 'string', 'x-marmeon-checks': ['custom'] },
    });
    expect(ran).toBe(0);
  });
});

describe('~standard.jsonSchema: Standard JSON Schema', () => {
  const rule = r.object({ page: r.integer().min(1).default(1) });

  it('writes draft-2020-12, and draft-07', () => {
    expect(rule['~standard'].jsonSchema.input({ target: 'draft-2020-12' })).toEqual(toJsonSchema(rule));
    expect(rule['~standard'].jsonSchema.output({ target: 'draft-2020-12' })).toEqual(toJsonSchema(rule, { io: 'output' }));

    const { $schema, ...rest } = rule['~standard'].jsonSchema.input({ target: 'draft-07' });
    const { $schema: _latest, ...same } = toJsonSchema(rule);

    expect($schema).toBe('http://json-schema.org/draft-07/schema#');
    expect(rest).toEqual(same);
  });

  it('throws for another target, or none, as the standard asks', () => {
    expect(() => rule['~standard'].jsonSchema.input({ target: 'openapi-3.0' })).toThrow(
      new RangeError(
        `A rule of @marmeon/validation writes JSON Schema for 'draft-2020-12' and 'draft-07', not for "openapi-3.0".`,
      ),
    );
    expect(() => rule['~standard'].jsonSchema.output(undefined as never)).toThrow(RangeError);
    expect(() => rule['~standard'].jsonSchema.input({ target: 'toString' })).toThrow(RangeError);
  });

  it('every rule has it, through every method that makes a new one', () => {
    for (const made of [
      r.string().max(3),
      r.integer().optional(),
      r.object({}).when(() => true, {}),
      r.string().transform(Number),
    ]) {
      expect(typeof made['~standard'].jsonSchema.input).toBe('function');
    }
  });
});

describe('toJsonSchema(): what it refuses', () => {
  it("another library's schema", () => {
    const foreign = { '~standard': { version: 1, vendor: 'other', validate: () => ({ value: 1 }) } };

    expect(() => toJsonSchema(foreign as never)).toThrow(/takes a rule of @marmeon\/validation/);
  });

  it('options it does not know, rather than the input in silence', () => {
    expect(() => toJsonSchema(r.string(), 'output' as never)).toThrow(
      new TypeError(`toJsonSchema() takes { io: 'input' } or { io: 'output' }, got no options object.`),
    );
    expect(() => toJsonSchema(r.string(), { target: 'draft-07' } as never)).toThrow(
      new TypeError(`toJsonSchema() takes { io: 'input' } or { io: 'output' }, got the option "target".`),
    );
    expect(() => toJsonSchema(r.string(), null as never)).toThrow(TypeError);
    expect(toJsonSchema(r.string(), undefined)).toEqual(toJsonSchema(r.string()));
  });

  it('an io it does not know', () => {
    expect(() => toJsonSchema(r.string(), { io: 'both' as never })).toThrow(
      new TypeError(`toJsonSchema() takes { io: 'input' } or { io: 'output' }, got "both".`),
    );
  });
});
