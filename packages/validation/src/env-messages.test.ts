import { defineConfig, resolveConfig, type StandardSchemaV1 } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { rules as r } from './index.ts';

describe('rules as the env of a config definition', () => {
  // A start prints the messages of `rules` as they are, so none of the built-in ones may quote what it refused.
  const value = 'hunter2-secret';
  const cases: [string, StandardSchemaV1, string?][] = [
    ['string', r.object({ A: r.string().min(100) })],
    ['max', r.object({ A: r.string().max(1) })],
    ['between', r.object({ A: r.string().between(1, 2) })],
    ['email', r.object({ A: r.email() })],
    ['url', r.object({ A: r.url() })],
    ['uuid', r.object({ A: r.string().uuid() })],
    ['regex', r.object({ A: r.string().regex(/^x$/) })],
    ['number', r.object({ A: r.number() })],
    ['integer', r.object({ A: r.integer() })],
    ['boolean', r.object({ A: r.boolean() })],
    ['accepted', r.object({ A: r.accepted() })],
    ['in', r.object({ A: r.in(['a', 'b']) })],
    ['object', r.object({ A: r.object({}) })],
    ['array', r.object({ A: r.array(r.string()) })],
    ['date', r.object({ A: r.date() })],
    ['time zone', r.object({ A: r.timeZone() })],
    ['ISO timestamp', r.object({ A: r.isoTimestamp() })],
    ['literal', r.object({ A: r.literal('a') })],
    ['union', r.object({ A: r.union([r.number(), r.boolean()]) })],
    ['list', r.object({ A: r.list(r.integer()) })],
    ['port', r.object({ A: r.port() })],
  ];

  it.each(cases)('%s: names the field, never the value', async (_rule, schema) => {
    const message = await resolveConfig([defineConfig('vendor', { env: schema, resolve: (e) => e })], { A: value }).then(
      () => '',
      (error: Error) => error.message,
    );

    expect(message).toMatch(/• vendor: A(\.0)? — The /);
    expect(message).not.toContain('hunter2');
  });
});
