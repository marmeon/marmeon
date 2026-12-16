// Type guarantees of toJsonSchema() and ~standard.jsonSchema — checked by `tsc`, never run.
import type { JsonSchema, StandardJSONSchemaV1 } from '@marmeon/core';
import { rules as r, toJsonSchema, type Rule } from './index.ts';

/** What a tool of @marmeon/mcp takes as its `inputSchema`: an object's schema. */
type ObjectSchema = JsonSchema & { readonly type: 'object' };

// An object rule's schema describes an object, on either side: it fits where an object's schema is asked for.
const input: ObjectSchema = toJsonSchema(r.object({ number: r.integer().min(1) }));
const output: ObjectSchema = toJsonSchema(
  r.object({ number: r.integer() }).when(() => true, { note: r.string() }),
  {
    io: 'output',
  },
);
const queried: ObjectSchema = toJsonSchema(r.query({ page: r.integer().min(1).default(1) }));

// Type 'JsonSchema' is not assignable to type 'ObjectSchema'.
// @ts-expect-error — a rule that is no object rule may describe anything
const notAnObject: ObjectSchema = toJsonSchema(r.object({ number: r.integer() }).nullable());
const anyRule: JsonSchema = toJsonSchema(r.string().max(3) as Rule<string>);

// A union of object rules is an object rule: its schema still describes an object.
declare const flag: boolean;
const either: ObjectSchema = toJsonSchema(flag ? r.object({ a: r.string() }) : r.object({ b: r.integer() }));
// @ts-expect-error — an object rule or a string rule may describe anything
const mixed: ObjectSchema = toJsonSchema(flag ? r.object({ a: r.string() }) : r.string());

// @ts-expect-error — io is 'input' or 'output'
toJsonSchema(r.string(), { io: 'both' });
// @ts-expect-error — a JSON Schema is written from a rule, not from a plain object
toJsonSchema({ type: 'string' });

// Every rule is a Standard JSON Schema, with the types of its Standard Schema.
const standard: StandardJSONSchemaV1<number | `${number}`, number> = r.integer();

void [input, output, queried, notAnObject, anyRule, either, mixed, standard];
