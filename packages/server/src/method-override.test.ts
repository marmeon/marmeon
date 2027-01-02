import { describe, expect, it, vi } from 'vitest';
import { METHOD_FIELD_WINDOW, overrideMethod } from './method-override.ts';

const post = (body: string) =>
  new Request('http://app.test/', { method: 'POST', body, headers: { 'content-type': 'application/x-www-form-urlencoded' } });

describe('overrideMethod() on a urlencoded body', () => {
  it('takes the first `_method` field', async () => {
    const request = await overrideMethod(post('a=1&_method=PUT&_method=DELETE'));

    expect(request.method).toBe('PUT');
  });

  it('reads a percent-encoded field name', async () => {
    const request = await overrideMethod(post('%5Fmethod=PATCH'));

    expect(request.method).toBe('PATCH');
  });

  it('does not count a field the window cuts off', async () => {
    // The window ends right after `_method=PUT`, in the middle of the value `PUTCH`.
    const before = `a=${'x'.repeat(METHOD_FIELD_WINDOW - 'a=&_method=PUT'.length)}`;
    const request = await overrideMethod(post(`${before}&_method=PUTCH`));

    expect(request.method).toBe('POST');
  });

  it('passes the body on as it came', async () => {
    const body = `_method=DELETE&a=${'x'.repeat(METHOD_FIELD_WINDOW)}&&b&c=%26`;
    const request = await overrideMethod(post(body));

    expect(request.method).toBe('DELETE');
    expect(await request.text()).toBe(body);
  });

  it('hands the parser one field at a time', async () => {
    const count = METHOD_FIELD_WINDOW / 'a&&'.length;
    const body = `${'a&&'.repeat(Math.floor(count) - 10)}_method=PUT`;
    const fields = body.split('&').filter((field) => field !== '').length;
    const handed: string[] = [];

    vi.stubGlobal(
      'URLSearchParams',
      class extends URLSearchParams {
        constructor(text: string) {
          handed.push(text);
          super(text);
        }
      },
    );

    let method: string;

    try {
      method = (await overrideMethod(post(body))).method;
    } finally {
      vi.unstubAllGlobals();
    }

    expect(method).toBe('PUT');
    expect(handed.filter((text) => text.includes('&')).length).toBe(0);
    expect(handed.length).toBeLessThanOrEqual(fields);
    expect(handed).not.toEqual([]);
  });
});

describe('overrideMethod() on a multipart body', () => {
  const multipart = (boundary: string, parameter = `; boundary=${boundary}`) => {
    const body = `--${boundary}\r\nContent-Disposition: form-data; name="_method"\r\n\r\nPUT\r\n--${boundary}--\r\n`;
    const headers = { 'content-type': `multipart/form-data${parameter}` };

    return { body, request: new Request('http://app.test/', { method: 'POST', body, headers }) };
  };

  it.each([
    ['as it is', 'x'.repeat(70), undefined],
    ['in quotes', 'x'.repeat(70), `; boundary="${'x'.repeat(70)}"`],
  ])('reads `_method` behind a boundary of 70 characters, %s', async (_name, boundary, parameter) => {
    const { request } = multipart(boundary, parameter);

    expect((await overrideMethod(request)).method).toBe('PUT');
  });

  it('leaves a request with a longer boundary a POST and passes its body on as it came', async () => {
    const { body, request } = multipart('x'.repeat(71));
    const result = await overrideMethod(request);

    expect(result.method).toBe('POST');
    expect(await result.text()).toBe(body);
  });

  it('does not search the body for a longer boundary', async () => {
    const searches = async (length: number) => {
      const boundary = 'x'.repeat(length);
      const { request } = multipart(boundary);
      const indexOf = vi.spyOn(String.prototype, 'indexOf');

      try {
        await overrideMethod(request);

        return indexOf.mock.calls.filter(([searched]) => searched.includes(boundary)).length;
      } finally {
        indexOf.mockRestore();
      }
    };

    expect(await searches(70)).toBeGreaterThan(0);
    expect(await searches(71)).toBe(0);
  });

  it('leaves a request without a boundary a POST', async () => {
    const { request } = multipart('', '');

    expect((await overrideMethod(request)).method).toBe('POST');
  });
});
