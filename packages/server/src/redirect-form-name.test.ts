import { Container } from '@marmeon/core';
import { RedirectResult } from '@marmeon/http';
import { Flasher, type FlashEntry } from '@marmeon/http/internal';
import { describe, expect, it } from 'vitest';
import { createResponseFactory } from './render.ts';

/** A session that holds what the redirect flashed and the records it queued. */
function recording() {
  const flashed: Record<string, unknown> = {};
  const records: FlashEntry[] = [];
  const flasher: Flasher = {
    flashData: (key, value) => void (flashed[key] = value),
    pull: () => undefined,
    queueFlash: () => {},
    queueSentBack: (record) => void records.push(record),
    takeFlash: () => [],
    hasFlash: () => false,
    flashed: (key) => flashed[key],
  };
  const scope = new Container();

  scope.instance(Flasher, flasher);

  return { scope, records };
}

const sentBack = (method: string, read: (() => Record<string, unknown> | undefined) | undefined) => {
  const { scope, records } = recording();
  const result = new RedirectResult('/form').withErrors({ email: ['Invalid.'] });

  return Promise.resolve(
    createResponseFactory()(
      result,
      { request: new Request('http://localhost/form', { method }), ...(read ? { inputRead: read } : {}) },
      scope,
    ),
  ).then(() => (records[0]?.data as { name?: string } | undefined) ?? null);
};

describe('the name of the form a redirect sends back', () => {
  it('comes from the body of a write request that was read', async () => {
    expect(await sentBack('POST', () => ({ _form: 'newsletter' }))).toEqual({
      errors: { email: ['Invalid.'] },
      name: 'newsletter',
    });
  });

  it('is none for a name a form encoding would change: LF, CR, NUL or an unpaired surrogate', async () => {
    for (const name of ['a\nb', 'a\rb', 'a\u0000b', 'x\ud800y', 'x'.repeat(129), '']) {
      const record = await sentBack('POST', () => ({ _form: name }));

      expect(record, JSON.stringify(name)).toEqual({ errors: { email: ['Invalid.'] } });
    }
  });

  it('is none when nothing was read, for a GET or a HEAD, and for a `_form` the body only inherits', async () => {
    const inherited = Object.create({ _form: 'inherited' }) as Record<string, unknown>;
    let asked = 0;

    for (const [method, read] of [
      ['POST', undefined],
      ['POST', () => undefined],
      ['POST', () => inherited],
      ['GET', () => ((asked += 1), { _form: 'newsletter' })],
      ['HEAD', () => ((asked += 1), { _form: 'newsletter' })],
    ] as const) {
      const record = await sentBack(method, read);

      expect(record, method).toEqual({ errors: { email: ['Invalid.'] } });
      expect(record).not.toHaveProperty('name');
    }

    // A GET never asks for the body at all.
    expect(asked).toBe(0);
  });
});
