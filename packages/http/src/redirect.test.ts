import { defineRoutes, Router, type HttpContext } from '@marmeon/router';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { Controller } from './controller.ts';
import { flashableInput, INTENDED_KEY, isLocalPath, isRedirectResult, RedirectResult } from './redirect.ts';
import { usedHeap } from './test-helpers/used-heap.ts';
import type { PageProps } from './view.ts';

const router = new Router().load(
  defineRoutes((Route) => {
    Route.get('/users/:id', () => 'user').name('user-profile.show');
    Route.localized()
      .get('/about/:feature?', () => 'about')
      .name('about');
  }),
);

function request(method = 'GET', headers: Record<string, string> = {}): Request {
  return new Request('http://app.test/profile/edit', { method, headers });
}

describe('RedirectResult', () => {
  it('redirects to a URL or a named route', () => {
    expect(new RedirectResult('/login').toResponse(request(), { routes: router }).headers.get('location')).toBe('/login');
    const toRoute = new RedirectResult().route('user-profile.show', { id: 7 }).toResponse(request(), { routes: router });

    expect(toRoute.headers.get('location')).toBe('/users/7');
  });

  it('takes the request’s locale for a localized route that is given none — and keeps one it is given', () => {
    const to = (params: Record<string, string>, locale?: string) =>
      new RedirectResult()
        .route('about' as never, params as never)
        .toResponse(request(), { routes: router, locale: locale })
        .headers.get('location');

    expect(to({}, 'de')).toBe('/de/about');
    expect(to({ feature: 'x y' }, 'de')).toBe('/de/about/x%20y');
    expect(to({ locale: 'en' }, 'de')).toBe('/en/about');
    expect(() => to({}, undefined)).toThrow('Missing required parameter [locale]');
    // A route that is not localized takes no locale.
    expect(
      new RedirectResult()
        .route('user-profile.show', { id: 7 })
        .toResponse(request(), { routes: router, locale: 'de' })
        .headers.get('location'),
    ).toBe('/users/7');
  });

  it('answers GET with 302 and other methods with 303, unless told otherwise', () => {
    expect(new RedirectResult('/').toResponse(request('GET'), { routes: router }).status).toBe(302);
    expect(new RedirectResult('/').toResponse(request('PUT'), { routes: router }).status).toBe(303);
    expect(new RedirectResult('/').toResponse(request('POST'), { routes: router }).status).toBe(303);
    expect(new RedirectResult('/').status(301).toResponse(request('POST'), { routes: router }).status).toBe(301);
    expect(new RedirectResult('/').status(307).toResponse(request('DELETE'), { routes: router }).status).toBe(307);
  });

  it('goes back to the referring page of this site only — never to another host', () => {
    const back = (referer?: string) =>
      new RedirectResult()
        .back('/dashboard')
        .toResponse(request('POST', referer ? { referer } : {}), { routes: router })
        .headers.get('location');

    expect(back('http://app.test/users/1?tab=bio')).toBe('/users/1?tab=bio');
    expect(back('https://evil.test/phish')).toBe('/dashboard');
    expect(back('not a url')).toBe('/dashboard');
    expect(back()).toBe('/dashboard');
  });

  it('never turns the referring page into a location on another host', () => {
    const back = (referer: string) =>
      new RedirectResult()
        .back('/dashboard')
        .toResponse(request('POST', { referer }), { routes: router })
        .headers.get('location');

    for (const referer of [
      'https://app.test//evil.example',
      'http://app.test/\\evil.example',
      'http://app.test\\\\evil.example',
      'http://app.test/\t/evil.example',
    ]) {
      expect(back(referer), referer).toBe('/evil.example');
    }

    expect(back('http://app.test///evil.example/x?a=1')).toBe('/evil.example/x?a=1');
    expect(back('http://app.test//%2f/evil.example')).toBe('/%2f/evil.example');
    expect(back('http://app.test/%2f/evil.example')).toBe('/%2f/evil.example');
  });

  describe('backFrom() — a refused form goes back to the page its _back field names', () => {
    const SAME = { 'sec-fetch-site': 'same-origin' };
    const backFrom = (input: Record<string, unknown>, referer?: string, headers: Record<string, string> = SAME) =>
      new RedirectResult()
        .backFrom(input)
        .toResponse(request('POST', { ...(referer ? { referer } : {}), ...headers }), { routes: router })
        .headers.get('location');

    it('prefers a path of this site over the Referer', () => {
      expect(backFrom({ _back: '/notes/7?tab=links' }, 'http://app.test/other')).toBe('/notes/7?tab=links');
      expect(backFrom({ _back: '/notes/7' })).toBe('/notes/7');
    });

    it('ignores a value that is not a path of this site and falls back to the Referer, else to /', () => {
      const BS = String.fromCharCode(92);
      const huge = '/' + 'a'.repeat(2048);
      const inherited = Object.create({ _back: '/x' }) as Record<string, unknown>;
      const bad: unknown[] = [
        '//evil.example',
        '/' + BS + 'evil.example',
        BS + BS + 'evil.example',
        'https://evil.example/x',
        'http:/evil.example',
        'javascript:alert(1)',
        '/a/..//evil.example',
        '/x\r\nSet-Cookie: a=b',
        '/x\tfoo',
        '',
        'notes',
        ['/a', '/b'],
        { x: '/a' },
        42,
        new File(['x'], '/a'),
        huge,
      ];

      for (const value of bad) {
        expect(backFrom({ _back: value }, 'http://app.test/form'), String(value)).toBe('/form');
        expect(backFrom({ _back: value }), String(value)).toBe('/');
      }

      expect(backFrom(inherited, 'http://app.test/form'), 'inherited').toBe('/form');
      expect(backFrom(inherited), 'inherited').toBe('/');
    });

    it('normalises to an ASCII path and query without a fragment, and keeps the bound inclusive', () => {
      expect(backFrom({ _back: '/über?q=ä#frag' })).toBe('/%C3%BCber?q=%C3%A4');
      expect(backFrom({ _back: '/€' })).toBe('/%E2%82%AC');
      expect(backFrom({ _back: '/%2F%2Fevil.example' })).toBe('/%2F%2Fevil.example');
      const edge = '/' + 'a'.repeat(2047);

      expect(backFrom({ _back: edge })).toBe(edge);
      expect(backFrom({ _back: edge + 'a' }), 'one over').toBe('/');
    });

    it('measures the bound after the encoding: a short value that encodes to more than 2048 characters is ignored', () => {
      // 700 euro signs are 700 characters raw and 6300 encoded.
      expect(backFrom({ _back: '/' + '€'.repeat(700) }, 'http://app.test/form')).toBe('/form');
      // 600 characters of `ä` are 3600 encoded: over. 200 are 1200 encoded: under.
      expect(backFrom({ _back: '/' + 'ä'.repeat(200) })).toBe('/' + '%C3%A4'.repeat(200));
      expect(backFrom({ _back: '/' + 'ä'.repeat(342) }), '2053 encoded').toBe('/');
    });

    it('counts only for a request from this site’s own origin', () => {
      const own = { _back: '/notes/7' };
      const via = (headers: Record<string, string>) => backFrom(own, 'http://app.test/form', headers);

      expect(via({ 'sec-fetch-site': 'same-origin' })).toBe('/notes/7');
      for (const site of ['cross-site', 'same-site', 'none', 'unknown']) {
        expect(via({ 'sec-fetch-site': site }), site).toBe('/form');
      }

      expect(via({ origin: 'http://app.test' }), 'no Fetch Metadata, matching Origin').toBe('/notes/7');
      expect(via({ origin: 'http://evil.test' }), 'other Origin').toBe('/form');
      expect(via({ origin: 'null' }), 'Origin: null').toBe('/form');
      expect(via({}), 'neither header').toBe('/form');
      expect(via({ 'sec-fetch-site': 'cross-site', origin: 'http://app.test' }), 'Fetch Metadata wins').toBe('/form');
      expect(backFrom(own, undefined, { 'sec-fetch-site': 'cross-site' })).toBe('/');
    });

    it('is the only way a _back field counts: back() ignores it', () => {
      const response = new RedirectResult().back().toResponse(request('POST', { referer: 'http://app.test/form' }), {
        routes: router,
      });

      expect(response.headers.get('location')).toBe('/form');
    });
  });

  it('leaves a top-level _back out of the old input, and keeps a nested one', () => {
    expect(flashableInput({ _back: '/x', name: 'Ada', address: { _back: 'kept' } })).toEqual({
      name: 'Ada',
      address: { _back: 'kept' },
    });
  });

  it('carries extra headers and fails loudly without a target', () => {
    expect(
      new RedirectResult('/').header('x-reason', 'moved').toResponse(request(), { routes: router }).headers.get('x-reason'),
    ).toBe('moved');
    expect(() => new RedirectResult().toResponse(request(), { routes: router })).toThrow('redirect() needs a target');
    expect(() => new RedirectResult().route('nope').toResponse(request(), { routes: router })).toThrow(
      'Route [nope] is not defined.',
    );
  });

  it('flashes with() data through the Flasher — and refuses to drop it silently without one', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };

    new RedirectResult('/')
      .with('status', 'Saved.')
      .with({ count: 2 })
      .toResponse(request(), { routes: router, flasher: flasher });
    expect(flashed).toEqual({ status: 'Saved.', count: 2 });

    expect(() => new RedirectResult('/').with('status', 'x').toResponse(request(), { routes: router })).toThrow(
      'redirect().with() needs a session: install @marmeon/session and start it for this route.',
    );
  });

  it('queues flash() messages — each with an id of its own, the same message twice is two — and needs a session for them', () => {
    const queued: { id: string; key: string; data: unknown }[] = [];
    const flasher = {
      flashData: () => {},
      pull: () => undefined,
      queueFlash: (message: { id: string; key: string; data: unknown }) => void queued.push(message),
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
      flashed: () => undefined,
    };
    const saved = { kind: 'success', message: 'Saved.' };

    new RedirectResult('/')
      .flash('toast', saved)
      .flash('toast', saved)
      .toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(queued.map(({ key, data }) => ({ key, data }))).toEqual([
      { key: 'toast', data: saved },
      { key: 'toast', data: saved },
    ]);
    expect(new Set(queued.map((message) => message.id)).size).toBe(2);
    expect(() => new RedirectResult('/').flash('toast', saved).toResponse(request(), { routes: router })).toThrow(
      'redirect().flash() needs a session',
    );
  });

  it('goes to the intended page once (authenticate() stored it), else to the fallback target', () => {
    const stored: Record<string, unknown> = { [INTENDED_KEY]: '/users/7/edit?tab=links' };
    const flasher = {
      flashData: () => {},
      pull: (key: string) => {
        const value = stored[key];

        delete stored[key];

        return value;
      },
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
      flashed: () => undefined,
    };
    const intended = () =>
      new RedirectResult()
        .intended()
        .route('user-profile.show', { id: 1 })
        .toResponse(request('POST'), { routes: router, flasher: flasher });

    expect(intended().headers.get('location')).toBe('/users/7/edit?tab=links');
    expect(intended().headers.get('location')).toBe('/users/1'); // pulled: used once
    expect(new RedirectResult('/home').intended().toResponse(request(), { routes: router }).headers.get('location')).toBe(
      '/home',
    ); // no session
  });

  it('reads the key of the context, and the default key without one', () => {
    const stored: Record<string, unknown> = { [INTENDED_KEY]: '/app-page', '_auth:office:intended': '/office-page' };
    const flasher = {
      flashData: () => {},
      pull: (key: string) => {
        const value = stored[key];

        delete stored[key];

        return value;
      },
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
      flashed: () => undefined,
    };
    const intended = (intendedKey?: string | null) =>
      new RedirectResult('/home')
        .intended()
        .toResponse(request(), { routes: router, flasher: flasher, intendedKey })
        .headers.get('location');

    expect(intended('_auth:office:intended')).toBe('/office-page');
    expect(intended('_auth:office:intended')).toBe('/home'); // pulled: used once, and the app's page was never read
    expect(intended(null)).toBe('/home'); // null: no key is read
    expect(intended()).toBe('/app-page'); // still there: null read nothing
    expect(INTENDED_KEY).toBe('_intended_url');
  });

  it('an intended URL pointing elsewhere is never followed (open redirect)', () => {
    for (const evil of ['//evil.test/phish', '/\\evil.test', 'https://evil.test/', '/\tevil', 'javascript:alert(1)', '', 42]) {
      expect(isLocalPath(evil), String(evil)).toBe(false);
      const flasher = {
        flashData: () => {},
        pull: () => evil,
        queueFlash: () => {},
        queueSentBack: () => {},
        takeFlash: () => [],
        hasFlash: () => false,
        flashed: () => undefined,
      };

      expect(
        new RedirectResult('/home')
          .intended()
          .toResponse(request(), { routes: router, flasher: flasher })
          .headers.get('location'),
      ).toBe('/home');
    }

    expect(isLocalPath('/users/1?q=a//b')).toBe(true);
    expect(isLocalPath('/a/..//evil.example')).toBe(false);
    expect(isLocalPath('/a/%2e%2e//evil.example')).toBe(false);
    expect(isLocalPath('/.//evil.example')).toBe(false);
    expect(isLocalPath('/a/../b')).toBe(true);
  });

  it('never flashes a field with "password" in its name, files or the CSRF token', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = {
      email: 'ada@example.com',
      password: 'secret',
      password_confirmation: 'secret',
      current_password: 'old',
      new_password: 'new',
      Password: 'x',
      _token: 'csrf',
      avatar: new File(['x'], 'a.png'),
      nested: { password: 'deep', name: 'n' },
    };

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({ email: 'ada@example.com', nested: { name: 'n' } });
  });

  it('never flashes a field whose brackets cut a term: the form parser keeps such a name literal', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = { email: 'ada@example.com', 'user[api]_key': 'hidden' };

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({ email: 'ada@example.com' });
  });

  it('drops a `__proto__` input and keeps one named like another Object member', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = JSON.parse('{"__proto__":{"admin":"yes"},"toString":"x"}') as Record<string, unknown>;

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    const old = flashed._old_input as Record<string, unknown>;

    expect(Object.keys(old)).toEqual(['toString']);
    expect(JSON.parse(JSON.stringify(old))).toEqual({ toString: 'x' });
  });

  it('flashes no one-time code, token, recovery code or card detail — but a zip code', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = {
      email: 'ada@example.com',
      otp: '123456',
      api_token: 'x',
      code: '1',
      recovery_code: 'r',
      smsCode: 's',
      card_number: '4242',
      cvv: '1',
      iban: 'DE00',
      client_secret: 'c',
      zip_code: '10115',
      footprint: 'f',
      rootPath: '/',
      language_code: 'de',
      promoCode: 'P',
      recovery_codes: ['a'],
      postalCode: '10115',
      country_code: 'DE',
      coupon_code: 'SAVE',
      payment: { card_number: '4242', city: 'Berlin' },
    };

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({
      email: 'ada@example.com',
      zip_code: '10115',
      footprint: 'f',
      rootPath: '/',
      language_code: 'de',
      promoCode: 'P',
      postalCode: '10115',
      country_code: 'DE',
      coupon_code: 'SAVE',
      payment: { city: 'Berlin' },
    });
  });

  it('keeps a long field and the short ones — and leaves out only a string that alone cannot fit in 64 KiB', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const long = 'x'.repeat(5000);
    const input = {
      email: 'ada@example.com',
      message: long,
      list: ['a', 'z'.repeat(1024 * 1024)],
      nested: { note: 'n', big: 'b'.repeat(70_000) },
      body: 'x'.repeat(8 * 1024 * 1024),
    };

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({ email: 'ada@example.com', message: long, list: ['a'], nested: { note: 'n' } });
  });

  it('leaves out a multi-byte string that alone exceeds 64 KiB as JSON, and keeps the short fields', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = { email: 'ada@example.com', euros: '€'.repeat(30_000), controls: '\u0001'.repeat(12_000) };

    new RedirectResult('/').withInput(input).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({ email: 'ada@example.com' });
  });

  it('bounds the flashed errors to 64 KiB: all while they fit, else the first message per field, else the first fields', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const flash = (errors: Record<string, string[]>) => {
      new RedirectResult('/').withErrors(errors).toResponse(request('POST'), { routes: router, flasher: flasher });

      return flashed.errors as Record<string, string[]>;
    };
    const normal = { email: ['Required.', 'Must be an email.'], name: ['Required.'] };

    expect(flash(normal)).toEqual(normal);
    // 30,000 invalid items of one list: one field with thousands of messages.
    const list = {
      tags: Array.from({ length: 30_000 }, (_, index) => `Item ${index} must be a string.`),
      other: ['Bad.', 'Worse.'],
    };

    expect(flash(list)).toEqual({ tags: ['Item 0 must be a string.'], other: ['Bad.'] });
    // Thousands of fields: the first ones stay, in order, within the cap.
    const wide = Object.fromEntries(
      Array.from({ length: 5000 }, (_, index) => [`items.${index}`, ['Must be a string.', 'Again.']]),
    );
    const kept = flash(wide);

    expect(Object.keys(kept).length).toBeGreaterThan(0);
    expect(Object.keys(kept).length).toBeLessThan(5000);
    expect(Object.keys(kept)[0]).toBe('items.0');
    expect(JSON.stringify(kept).length).toBeLessThanOrEqual(65_536);
  });

  it('flashes no input at all above 64 KiB — and keeps the errors', () => {
    const flashed: Record<string, unknown> = {};
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: () => {},
      takeFlash: () => [],
      hasFlash: () => false,
    };
    const input = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`field${index}`, 'v'.repeat(1000)]));

    new RedirectResult('/')
      .withInput(input)
      .withErrors({ field0: ['Required.'] })
      .toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({});
    expect(flashed.errors).toEqual({ field0: ['Required.'] });
    // Just below the cap everything stays; multi-byte text counts by its bytes.
    const small = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`f${index}`, 'v'.repeat(1000)]));

    new RedirectResult('/').withInput(small).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual(small);
    const wide = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`f${index}`, '€'.repeat(1500)]));

    new RedirectResult('/').withInput(wide).toResponse(request('POST'), { routes: router, flasher: flasher });
    expect(flashed._old_input).toEqual({});
  });

  it('is recognised by brand, not by class identity', () => {
    expect(isRedirectResult(new RedirectResult('/'))).toBe(true);
    expect(isRedirectResult({ location: '/' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Type guarantees
// ---------------------------------------------------------------------------

class UpdateThingController extends Controller {
  async handle(ctx: HttpContext) {
    const input = await ctx.input();

    if (!input.name) return this.back();
    if (input.name === 'x') return this.redirect().route('things.show', { id: 1 });

    return this.view('things/Edit', { saved: true });
  }
}

class OnlyRedirectsController extends Controller {
  handle() {
    return this.redirect('/elsewhere');
  }
}

describe('RedirectResult: the name of the form sent back', () => {
  /** A Flasher over the data the redirect flashed, recording the sent-back records it queues. */
  function recording() {
    const flashed: Record<string, unknown> = {};
    const records: { data: unknown }[] = [];
    const flasher = {
      flashData: (key: string, value: unknown) => (flashed[key] = value),
      flashed: (key: string) => flashed[key],
      pull: () => undefined,
      queueFlash: () => {},
      queueSentBack: (record: { data: unknown }) => void records.push(record),
      takeFlash: () => [],
      hasFlash: () => false,
    };

    return { flasher, records };
  }

  const errors = { email: ['Invalid.'] };
  const input = { email: 'bad' };
  // The submit the input belongs to, beside it.
  const action = `POST ${new URL(request('POST').url).pathname}`;

  it('keeps the name beside the errors and the input of the record', () => {
    const { flasher, records } = recording();

    new RedirectResult().back().withErrors(errors).withInput(input).toResponse(request('POST'), {
      routes: router,
      flasher,
      formName: 'newsletter',
    });
    expect(records.map((record) => record.data)).toEqual([{ errors, input, action, name: 'newsletter' }]);
  });

  it('leaves the `name` key out of a record that is sent without a name', () => {
    const { flasher, records } = recording();

    new RedirectResult().back().withErrors(errors).withInput(input).toResponse(request('POST'), { routes: router, flasher });
    expect(records).toHaveLength(1);
    expect(records[0]!.data).toEqual({ errors, input, action });
    expect(Object.hasOwn(records[0]!.data as object, 'name')).toBe(false);
  });

  it.each([
    ['empty', ''],
    ['over 128 characters', 'x'.repeat(129)],
    ['an array', ['a']],
    ['a number', 42],
  ])('drops a name that is %s', (_label, formName) => {
    const { flasher, records } = recording();

    new RedirectResult()
      .back()
      .withErrors(errors)
      .toResponse(request('POST'), { routes: router, flasher, formName: formName as string });
    expect(Object.hasOwn(records[0]!.data as object, 'name')).toBe(false);
  });

  it('queues nothing for a name alone', () => {
    const { flasher, records } = recording();

    new RedirectResult().back().toResponse(request('POST'), { routes: router, flasher, formName: 'newsletter' });
    expect(records).toEqual([]);
  });
});

describe('flashableInput: what a refused form keeps', () => {
  const MAX = 64 * 1024;
  const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

  class Account {
    name = 'Ada';
    #secret = 'private';
    get display(): string {
      return this.#secret;
    }
  }

  const twice = { a: 1 };

  it.each<[string, () => Record<string, unknown>, unknown]>([
    [
      'the order of the keys',
      () => Object.fromEntries(['b', '1000', 'a', '7', '01', '-1', '4294967294', '4294967295', '5000'].map((key) => [key, 0])),
      Object.fromEntries(['7', '1000', '5000', '4294967294', 'b', 'a', '01', '-1', '4294967295'].map((key) => [key, 0])),
    ],
    [
      'no own __proto__ at any depth',
      () => JSON.parse('{"__proto__":1,"a":{"__proto__":2,"3":4},"b":[{"__proto__":5}]}') as Record<string, unknown>,
      { a: { '3': 4 }, b: [{}] },
    ],
    [
      'objects without a prototype as plain ones',
      () => ({ a: Object.assign(Object.create(null), { '1': 2 }) }),
      { a: { '1': 2 } },
    ],
    [
      'lists without their holes, undefined and files',
      // Index 1 is a hole.
      () => ({ a: Object.assign([1], { 2: undefined, 3: new File(['x'], 'a'), 4: null, 5: [], 6: [[]] }) }),
      { a: [1, null, [], [[]]] },
    ],
    [
      'no undefined, file or too long field',
      () => ({ a: undefined, b: new File(['x'], 'b'), c: 'x'.repeat(MAX + 1), d: 1 }),
      { d: 1 },
    ],
    [
      'what toJSON() answers, cleaned too',
      () => ({
        date: new Date(0),
        url: new URL('http://app.test/'),
        none: { toJSON: () => undefined },
        own: { toJSON: () => ({ password: 'x', ok: 1 }) },
      }),
      { date: '1970-01-01T00:00:00.000Z', url: 'http://app.test/', own: { ok: 1 } },
    ],
    ['no call of toJSON() on the input itself', () => ({ a: 1, toJSON: 'field' }), { a: 1, toJSON: 'field' }],
    [
      'Map, Set, RegExp and Blob as empty objects',
      () => ({ m: new Map([[1, 2]]), s: new Set([1]), r: /a/, b: new Blob(['x']) }),
      { m: {}, s: {}, r: {}, b: {} },
    ],
    ['the own enumerable fields of an instance', () => ({ account: new Account() }), { account: { name: 'Ada' } }],
    [
      'an Uint8Array and a String object by index',
      () => ({ bytes: new Uint8Array([5, 6]), text: new String('ab') }),
      { bytes: { '0': 5, '1': 6 }, text: { '0': 'a', '1': 'b' } },
    ],
    ['no symbol key', () => ({ a: 1, [Symbol('b')]: 2 }), { a: 1 }],
    ['NaN, -0 and Infinity as they are', () => ({ a: NaN, b: -0, c: Infinity }), { a: NaN, b: -0, c: Infinity }],
    ['the same object twice', () => ({ a: twice, b: twice }), { a: { a: 1 }, b: { a: 1 } }],
    ['a nested _back', () => ({ a: { _back: 1, _form: 2 }, _form: 'f' }), { a: { _back: 1, _form: 2 } }],
  ])('keeps %s', (_name, input, expected) => {
    const kept = flashableInput(input());

    expect(kept).toStrictEqual(expected);
    expect(Object.keys(kept)).toEqual(Object.keys(expected as object));
  });

  it('keeps a function and a symbol as values, reads a getter once and throws on a BigInt', () => {
    const run = () => 1;
    const mark = Symbol('mark');
    let reads = 0;
    const kept = flashableInput({
      run,
      mark,
      get once() {
        reads++;

        return 'x';
      },
    });

    expect(kept).toEqual({ run, mark, once: 'x' });
    expect(reads).toBe(1);
    expect(() => flashableInput({ a: 1n })).toThrow(TypeError);
  });

  it.each<[string, unknown, number]>([
    ['numbers', 0, 30_000],
    ['empty texts', '', 20_000],
    ['texts of € signs', '€'.repeat(10), 1_900],
    ['nested objects with numeric keys', { '1': 0 }, 8_000],
  ])('keeps input of exactly 64 KiB as JSON and none of one byte more: a list of %s', (_name, item, count) => {
    const list = Array.from({ length: count }, () => item);
    const pad = MAX - bytes({ list, pad: '' });

    expect(pad).toBeGreaterThanOrEqual(0);
    const exact = { list, pad: 'x'.repeat(pad) };

    expect(bytes(exact)).toBe(MAX);
    expect(flashableInput(exact)).toEqual(exact);
    expect(flashableInput({ list, pad: 'x'.repeat(pad + 1) })).toEqual({});
  });

  it('does not count what it removes: secrets, a too long text and files', () => {
    const files = Array.from({ length: 2000 }, () => new File(['x'], 'a'));
    const kept = flashableInput({
      token: 'x'.repeat(60_000),
      big: 'y'.repeat(70_000),
      files,
      nested: { api_token: 'x'.repeat(60_000), ok: 'a'.repeat(5_000) },
      last: 'z'.repeat(60_000),
    });

    expect(kept).toEqual({ files: [], nested: { ok: 'a'.repeat(5_000) }, last: 'z'.repeat(60_000) });
  });

  it('stops reading once more than 64 KiB would be kept', () => {
    let calls = 0;
    const item = { toJSON: () => (calls++, 0) };

    expect(flashableInput({ rows: Array.from({ length: 200_000 }, () => item) })).toEqual({});
    expect(calls).toBeLessThanOrEqual(MAX);
  });

  it('stops reading the keys of an object once more than 64 KiB would be kept', () => {
    let calls = 0;
    const item = { toJSON: () => (calls++, 0) };

    expect(flashableInput({ rows: Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, item])) })).toEqual({});
    expect(calls).toBeLessThanOrEqual(MAX);
  });

  it('does not count the keys of functions, which JSON leaves out', () => {
    const run = () => 1;
    const actions = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`action_number_${i}`, run]));

    expect(Object.keys((flashableInput({ actions }).actions ?? {}) as object)).toHaveLength(5_000);
  });

  it('reserves no room for the indexes the rows do not have', () => {
    const input = JSON.parse(`{"rows":[${Array(2000).fill('{"1000":0}').join(',')}]}`) as Record<string, unknown>;
    const before = usedHeap();
    const kept = flashableInput(input);

    expect(usedHeap() - before).toBeLessThan(4 * 1024 * 1024);
    expect(kept.rows).toHaveLength(2000);
  });
});

describe('types', () => {
  it('keeps page props free of redirect branches', () => {
    // Only `saved` is checked: PageProps also carries the shared props, and test files augment those.
    expectTypeOf<PageProps<UpdateThingController>['saved']>().toEqualTypeOf<true>();
    expectTypeOf<PageProps<OnlyRedirectsController>>().toBeNever();
  });

  it('guards input, cookies and redirects', () => {
    const check = async (ctx: HttpContext) => {
      const input = await ctx.input();

      // @ts-expect-error -- input values are unknown until validated, not any
      input.name.toUpperCase();
      // @ts-expect-error -- cookie values are strings
      ctx.cookies.set('count', 1);
      // @ts-expect-error -- route parameters are strings or numbers
      new RedirectResult().route('users.show', { id: { nested: true } });
      // @ts-expect-error -- 304 is not a redirect status
      new RedirectResult('/').status(304);
    };

    expect(check).toBeTypeOf('function');
  });
});

describe('RedirectResult.keepsData', () => {
  it('is true for what needs a session — with(), withErrors(), flash(), a conflict — and false for a plain redirect', () => {
    expect(new RedirectResult('/').keepsData()).toBe(false);
    expect(new RedirectResult('/').with('status', 'Sent.').keepsData()).toBe(true);
    expect(new RedirectResult('/').withErrors({ title: ['Required.'] }).keepsData()).toBe(true);
    expect(new RedirectResult('/').flash('toast' as never, { message: 'Saved.' } as never).keepsData()).toBe(true);
    expect(new RedirectResult('/').withConflict({ message: 'Changed.', current: {} }).keepsData()).toBe(true);
  });
});
