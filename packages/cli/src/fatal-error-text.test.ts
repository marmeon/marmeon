import { Redactor } from '@marmeon/core';
import { showInstead } from '@marmeon/core/internal';
import { describe, expect, it } from 'vitest';
import { fatalErrorText } from './fatal-error.ts';

// Joined at run time: a literal would also stand in a source line a stack could quote.
const marker = ['ROW', 'MARKER'].join('');
const token = `token=${marker}`;

function postgresError(fields: Record<string, unknown> = {}, cause?: unknown): Error {
  const error = new Error('duplicate key value violates unique constraint "users_email"', { cause });

  error.name = 'error';

  return Object.assign(error, {
    severity: 'ERROR',
    code: '23505',
    detail: `Failing row contains (1, ada, ${marker}).`,
    routine: '_bt_check_unique',
    constraint: 'users_email',
    ...fields,
  });
}

const text = (thrown: unknown, redactor = new Redactor()) => fatalErrorText(thrown, redactor);

describe('the text of a fatal error', () => {
  it('hides the row a Postgres error quotes and keeps its code, constraint and stack', () => {
    const shown = text(postgresError());

    expect(shown).not.toContain(marker);
    expect(shown).toContain('"detail":"[redacted]"');
    expect(shown).toContain('"code":"23505"');
    expect(shown).toContain('users_email');
    expect(shown).toMatch(/\n\s+at /);
  });

  it('hides the row when routine is a key without a value', () => {
    const shown = text(postgresError({ routine: undefined }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('"detail":"[redacted]"');
  });

  it('masks the fields and the message of a cause', () => {
    const cause = Object.assign(new Error(`inner ${token}`), { password: marker });
    const shown = text(new Error('outer', { cause }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('Caused by: Error: inner token=[redacted]');
    expect(shown).toContain('"password":"[redacted]"');
  });

  it('masks the value under a name with brackets, in a message, a field, a code and a cause', () => {
    const cause = Object.assign(new Error(`inner user[password]=${marker}`), { code: `user[api]_key=${marker}` });
    const shown = text(Object.assign(new Error('outer', { cause }), { 'user[session]_id': marker, code: 'EAUTH' }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('Caused by: Error: inner user[password]=[redacted]');
    expect(shown).toContain('"code":"user[api]_key=[redacted]"');
    expect(shown).toContain('"user[session]_id":"[redacted]"');
    expect(shown).toContain('"code":"EAUTH"');
  });

  it('prints the errors of an AggregateError, also one that is a cause', () => {
    const refused = (address: string) => new Error(`connect ECONNREFUSED ${address}`);
    const aggregate = new AggregateError([refused('::1'), refused('127.0.0.1')], 'no address');

    for (const thrown of [aggregate, new Error('outer', { cause: aggregate })]) {
      const shown = text(thrown);

      expect(shown).toContain('Aggregated: Error: connect ECONNREFUSED ::1');
      expect(shown).toContain('Aggregated: Error: connect ECONNREFUSED 127.0.0.1');
    }
  });

  it('prints both errors of a SuppressedError', () => {
    const shown = text(new SuppressedError(new Error('from disposal'), new Error('from the body'), 'both'));

    expect(shown).toContain('error: Error: from disposal');
    expect(shown).toContain('suppressed: Error: from the body');
  });

  it('ends at a cause that leads back', () => {
    const first = new Error('first');

    first.cause = new Error('second', { cause: first });
    const shown = text(first);

    expect(shown).toContain('Caused by: Error: second');
    expect(shown.split('Error: first')).toHaveLength(2);
  });

  it('keeps error, suppressed and errors as fields when they are not followed', () => {
    const shown = text(Object.assign(new Error('grant'), { error: 'invalid_grant', suppressed: 2, errors: { deep: marker } }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('{"error":"invalid_grant","suppressed":2,"errors":"[…]"}');
  });

  it('keeps the stack of an error whose cause cannot be described', () => {
    const revocable = Proxy.revocable(new Error(marker), {});

    revocable.revoke();
    const shown = text(new Error('outer', { cause: revocable.proxy }));

    expect(shown).toMatch(/^Error: outer\n\s+at /);
    expect(shown.endsWith('\nCaused by: an error: an error')).toBe(true);
  });

  it('follows a chain of causes five deep and says once that it cut', () => {
    let error = new Error('cause 11');

    for (let index = 10; index >= 0; index--) error = new Error(`cause ${index}`, { cause: error });
    const shown = text(error);

    expect(shown).toContain('Caused by: Error: cause 5');
    expect(shown).not.toContain('cause 6');
    expect(shown.split('…')).toHaveLength(2);
    expect(shown.endsWith('\n…')).toBe(true);
  });

  it('keeps the other fields beside a bigint', () => {
    expect(text(Object.assign(new Error('big'), { total: 7n, code: 'EBIG' }))).toContain('{"total":"7","code":"EBIG"}');
  });

  it('names a message that changed after the stack was read', () => {
    const error = new Error('before');

    expect(error.stack).toContain('before');
    error.message = `after ${token}`;
    const shown = text(error);

    expect(shown).toMatch(/^Error: after token=\[redacted\]\nError: before\n/);
  });

  it('keeps its stack with an own __proto__ field', () => {
    const error = Object.defineProperty(postgresError(), '__proto__', { value: null, enumerable: true });
    const shown = text(error);

    expect(shown).toMatch(/\n\s+at /);
    expect(shown).toContain('"code":"23505"');
  });

  it('writes a function in a field as […]', () => {
    expect(text(Object.assign(new Error('boom'), { handler: () => marker }))).toContain('{"handler":"[…]"}');
  });

  it('writes an object in a field as […]', () => {
    const shown = text(Object.assign(new Error('boom'), { config: { nested: { harmless: marker } } }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('"config":"[…]"');
  });

  it('reads the other fields when a getter throws', () => {
    const error = postgresError();

    Object.defineProperty(error, 'broken', {
      enumerable: true,
      get() {
        throw new Error(`getter ${marker}`);
      },
    });
    const shown = text(error);

    expect(shown).not.toContain(marker);
    expect(shown).toContain('"broken":"[…]"');
    expect(shown).toContain('"code":"23505"');
    expect(shown).toMatch(/\n\s+at /);
  });

  it('names a revoked proxy without throwing', () => {
    const revocable = Proxy.revocable(postgresError(), {});

    revocable.revoke();
    expect(text(revocable.proxy)).toBe('an error: an error');
  });

  it.each<[string, unknown, string]>([
    ['a string with a token', token, 'token=[redacted]'],
    ['undefined', undefined, 'undefined'],
    ['null', null, 'null'],
    ['a symbol', Symbol('lost'), 'Symbol(lost)'],
    ['a bigint', 7n, '7'],
    ['a plain object', { password: marker, status: 502 }, '{"password":"[redacted]","status":502}'],
  ])('describes %s', (_name, thrown, expected) => {
    expect(text(thrown)).toBe(expected);
  });

  it("uses the app's own patterns and added keys", () => {
    const redactor = new Redactor({ keys: ['ownname'], patterns: [/\bacme_live_\d+\b/] });
    const partner = ['acme', 'live', '0123'].join('_');
    const shown = text(Object.assign(new Error(`partner ${partner}`), { ownname: marker }), redactor);

    expect(shown).not.toContain(marker);
    expect(shown).not.toContain(partner);
    expect(shown).toContain('partner [redacted]');
  });

  it("shows the stand-in of an encrypted job's error", () => {
    const original = new Error(`the payload ${marker}`);

    showInstead(original, new Error('the job failed'));
    const shown = text(original);

    expect(shown).not.toContain(marker);
    expect(shown).toContain('the job failed');
  });

  it('says only the class when the redactor throws', () => {
    const fail = () => {
      throw new Error('redactor');
    };
    const redactor = { text: fail, log: fail } as unknown as Redactor;

    expect(text(new TypeError(marker), redactor)).toBe('TypeError (its text could not be masked)');
  });

  it('writes a control character of a message as text', () => {
    expect(text('a\u001b]0;title\u0007b')).toBe('a\\u001b]0;title\\u0007b');
  });

  it('writes a colour of a message as text, so that it cannot hide what follows', () => {
    const esc = String.fromCharCode(27);

    expect(text(`a${esc}[30;40mb`)).toBe('a\\u001b[30;40mb');
  });

  it('bounds an object graph that refers to itself', () => {
    const nodes: Record<string, unknown>[] = Array.from({ length: 30 }, () => ({}));

    for (const node of nodes) nodes.forEach((other, index) => (node[`k${index}`] = other));
    // A short stack: the length below counts what the graph adds, not the paths of the frames.
    const shown = text(Object.assign(new Error('dense'), { graph: nodes[0], stack: 'Error: dense' }));

    expect(shown.length).toBeLessThan(2000);
    expect(shown).toContain('"graph":"[…]"');
  });

  it('writes at most 20 errors of an aggregate and says that it cut', () => {
    const errors = Array.from({ length: 50 }, (_, index) => new Error(`number ${index}`));
    const shown = text(new AggregateError(errors, 'many'));

    expect(shown.split('Aggregated: ')).toHaveLength(20);
    expect(shown.split('\n…')).toHaveLength(2);
    expect(shown.endsWith('\n…')).toBe(true);
  });

  it('keeps the error when the list of its errors cannot be read', () => {
    const errors = new Proxy([] as Error[], {
      get: () => {
        throw new Error(marker);
      },
    });
    const shown = text(Object.assign(new Error('outer'), { errors, code: 'E_OUTER' }));

    expect(shown).not.toContain(marker);
    expect(shown).toContain('"code":"E_OUTER"');
    expect(shown).toMatch(/Error: outer\n\s+at /);
  });
});
