import { join } from 'node:path';
import { createApplication, type Container, type ServiceProviderClass } from '@marmeon/core';
import { Router } from '@marmeon/router';
import { describe, expect, it, vi } from 'vitest';
import { fromHtml, html, MailError, MailServiceProvider, type Mailable, type PackageMailPreviews } from './index.ts';
import { MailPreviews } from './preview.ts';

const root = join(import.meta.dirname, '__fixtures__', 'preview-app');
const APP_KEY = 'shop/OrderShippedMail';

/** A mail of a package: its subject says which one is shown. */
const mail = (subject: string) =>
  class implements Mailable {
    static preview(): Mailable {
      return new this();
    }

    envelope() {
      return { to: 'ada@example.com', subject };
    }

    content() {
      return fromHtml(html`<p>${subject}</p>`);
    }
  };

const InviteMail = mail('You are invited');

/** A provider class with `static mailPreviews` of any form, as a JavaScript package could write it. */
function provider(name: string, mailPreviews: unknown): ServiceProviderClass {
  const Provider = class {
    register(): void {}
  };

  Object.defineProperty(Provider, 'name', { value: name, configurable: true });
  Object.defineProperty(Provider, 'mailPreviews', { value: mailPreviews });

  return Provider as unknown as ServiceProviderClass;
}

const offers = (packageName: string, mails: PackageMailPreviews['mails']): PackageMailPreviews => ({
  package: packageName,
  mails,
});

const boot = (providers: readonly ServiceProviderClass[], environment = 'development', appRoot = root) =>
  createApplication(
    { root: appRoot, discover: false, providers: [MailServiceProvider, ...providers] },
    {
      env: environment ? { NODE_ENV: environment } : {},
      override: (c: Container) => c.instance(Router, new Router()),
    },
  );

const previewsOf = async (...providers: ServiceProviderClass[]) => (await boot(providers)).container.make(MailPreviews);

const at = (query = '') => new URL(`http://localhost/x${query}`);
const list = async (previews: MailPreviews) => (await previews.index()).text();
const link = (name: string, path = name) => `<a href="/_marmeon/mail/${path}">${name}</a>`;
const packageLink = (key: string) => link(key, `packages/${key}`);
const subjectOf = async (response: Promise<Response>) =>
  (await (await response).text()).match(/<th>Subject<\/th><td>([^<]*)/)?.[1];

describe('mail previews a provider brings', () => {
  it('calls no loader at the start or for the list, and calls it when the preview is opened', async () => {
    let calls = 0;
    const load = async () => {
      calls++;

      return InviteMail;
    };
    const previews = await previewsOf(provider('Board', offers('@acme/board', { InviteMail: load })));

    expect(calls).toBe(0);
    expect(await list(previews)).toContain(packageLink('@acme/board/InviteMail'));
    expect(calls).toBe(0);
    expect(await subjectOf(previews.showPackage('@acme/board/InviteMail', at()))).toBe('You are invited');
    expect(calls).toBe(1);
  });

  it('registers one route for an unscoped and one for a scoped package', async () => {
    const application = await boot([]);
    const paths = application.container.make(Router).routes.map((route) => route.path);

    expect(paths).toEqual(
      expect.arrayContaining(['/_marmeon/mail/packages/:package/:mail', '/_marmeon/mail/packages/:scope/:package/:mail']),
    );
  });

  it.each([['production'], ['test'], ['']])('calls no loader and has no preview route with NODE_ENV=%j', async (environment) => {
    let calls = 0;
    const load = async () => {
      calls++;

      return InviteMail;
    };
    const application = await boot([provider('Board', offers('board', { InviteMail: load }))], environment);

    expect(application.container.make(Router).routes.filter((route) => route.path.startsWith('/_marmeon/mail'))).toEqual([]);
    expect(application.container.has(MailPreviews)).toBe(false);
    expect(calls).toBe(0);
  });

  it('names a preview by its key, not by the class', async () => {
    const Renamed = mail('Renamed');

    Object.defineProperty(Renamed, 'name', { value: 'a' });
    const previews = await previewsOf(provider('Board', offers('board', { InviteMail: async () => Renamed })));
    const body = await list(previews);

    expect(body).toContain(packageLink('board/InviteMail'));
    expect(body).not.toContain('board/a"');
    expect(await subjectOf(previews.showPackage('board/InviteMail', at()))).toBe('Renamed');
  });

  it('keeps a package apart from an app module of the same name', async () => {
    const previews = await previewsOf(
      provider('Shop', offers('shop', { OrderShippedMail: async () => mail('From the package') })),
    );
    const body = await list(previews);

    expect(body).toContain(link(APP_KEY));
    expect(body).toContain(packageLink(APP_KEY));
    expect(await subjectOf(previews.show(APP_KEY, at()))).toBe('Your order shipped');
    expect(await subjectOf(previews.showPackage(APP_KEY, at()))).toBe('From the package');
  });

  it('shows what a loader resolves to when it is a plain object with preview()', async () => {
    const sample = { preview: () => InviteMail.preview() };
    const previews = await previewsOf(provider('Board', offers('board', { InviteMail: async () => sample })));

    expect(await subjectOf(previews.showPackage('board/InviteMail', at()))).toBe('You are invited');
  });

  it('merges two providers of one package', async () => {
    const previews = await previewsOf(
      provider('First', offers('board', { InviteMail: async () => InviteMail })),
      provider('Second', offers('board', { DigestMail: async () => mail('Digest') })),
    );
    const body = await list(previews);

    expect(body).toContain(packageLink('board/DigestMail'));
    expect(body.indexOf('board/DigestMail')).toBeLessThan(body.indexOf('board/InviteMail'));
    expect(body).not.toContain('Problems');
    expect(await subjectOf(previews.showPackage('board/InviteMail', at()))).toBe('You are invited');
    expect(await subjectOf(previews.showPackage('board/DigestMail', at()))).toBe('Digest');
  });

  it('counts an inherited record once', async () => {
    class Base {
      static mailPreviews = offers('board', { InviteMail: async () => InviteMail });
    }
    class Child extends Base {}
    const previews = await previewsOf(Base as unknown as ServiceProviderClass, Child as unknown as ServiceProviderClass);
    const body = await list(previews);

    expect(body).toContain(packageLink('board/InviteMail'));
    expect(body).not.toContain('Problems');
    expect((await previews.showPackage('board/InviteMail', at())).status).toBe(200);
  });

  it('serves neither of two previews with one name and names both providers', async () => {
    const twice = (name: string) => provider(name, offers('board', { InviteMail: async () => InviteMail }));

    for (const owners of [
      ['First', 'Second'],
      ['First', 'Second', 'Third'],
    ]) {
      const previews = await previewsOf(...owners.map(twice));
      const body = await list(previews);

      expect((await previews.showPackage('board/InviteMail', at())).status).toBe(404);
      expect(body).not.toContain(packageLink('board/InviteMail'));
      expect(body).toContain('<h2>Problems</h2>');
      expect(body.match(/<li>&quot;board\/InviteMail&quot;/g)).toHaveLength(1);
      for (const owner of owners) expect(body).toContain(owner);
      expect(body).toContain(link(APP_KEY));
    }
  });

  const load = async () => InviteMail;
  const throwing = () => {
    const Provider = class Broken {
      register(): void {}

      static get mailPreviews(): never {
        throw new Error('getter');
      }
    };

    return Provider as unknown as ServiceProviderClass;
  };

  it.each<[string, () => ServiceProviderClass, string]>([
    ['a string', () => provider('Broken', 'mails'), 'must be an object'],
    ['no package', () => provider('Broken', { mails: { A: load } }), 'package must be the name'],
    ['../x as package', () => provider('Broken', offers('../x', { A: load })), 'package must be the name'],
    ['mails as an array', () => provider('Broken', { package: 'broken', mails: [load] }), 'mails must be an object'],
    ['mails as a string', () => provider('Broken', { package: 'broken', mails: 'x' }), 'mails must be an object'],
    ['mails as null', () => provider('Broken', { package: 'broken', mails: null }), 'mails must be an object'],
    ['mails as a Map', () => provider('Broken', { package: 'broken', mails: new Map([['A', load]]) }), 'mails must be an object'],
    [
      'mails as an instance with methods',
      () =>
        provider('Broken', {
          package: 'broken',
          mails: new (class {
            async A() {
              return InviteMail;
            }
          })(),
        }),
      'mails must be an object',
    ],
    ['empty mails', () => provider('Broken', { package: 'broken', mails: {} }), 'mails must be an object'],
    ['a record of null', () => provider('Broken', null), 'must be an object'],
    ['a name of 215 characters', () => provider('Broken', offers('a'.repeat(215), { A: load })), 'package must be the name'],
    [
      'a getter in mails that throws',
      () =>
        provider('Broken', {
          package: 'broken',
          mails: {
            get A(): never {
              throw new Error('getter');
            },
          },
        }),
      'cannot be read',
    ],
    [
      'a getter for package that throws',
      () =>
        provider('Broken', {
          get package(): never {
            throw new Error('getter');
          },
        }),
      'cannot be read',
    ],
    ['a name with a slash', () => provider('Broken', offers('broken', { 'a/b': load })), '&quot;a/b&quot;'],
    [
      'a promise instead of a function',
      () => provider('Broken', { package: 'broken', mails: { A: Promise.resolve(InviteMail) } }),
      '&quot;A&quot; must be a function',
    ],
    ['a getter that throws', throwing, 'cannot be read'],
  ])('lists a bad form as a problem and starts: %s', async (_form, broken, problem) => {
    const previews = await previewsOf(broken(), provider('Good', offers('good', { InviteMail: load })));
    const body = await list(previews);
    const problems = body.slice(body.indexOf('<h2>Problems</h2>'));

    expect(problems).toContain('<h2>Problems</h2>');
    expect(problems).toContain('Broken');
    expect(problems).toContain(problem);
    expect(problems).not.toContain('../x');
    expect(problems).not.toContain('a'.repeat(215));
    expect(body).toContain(link(APP_KEY));
    expect(body).toContain(packageLink('good/InviteMail'));
    expect(body.match(/href="\/_marmeon\/mail\/packages\//g)).toHaveLength(1);
    expect((await previews.showPackage('good/InviteMail', at())).status).toBe(200);
  });

  it('lists each of two providers that declare null', async () => {
    const body = await list(await previewsOf(provider('First', null), provider('Second', null)));

    expect(body).toContain('static mailPreviews of First must be an object');
    expect(body).toContain('static mailPreviews of Second must be an object');
  });

  it('drops only the bad entries of a record', async () => {
    const mails = { 'a/b': load, B: Promise.resolve(InviteMail), Good: load };
    const previews = await previewsOf(provider('Board', { package: 'board', mails }));
    const body = await list(previews);

    expect(body).toContain('&quot;a/b&quot;');
    expect(body).toContain('&quot;B&quot; must be a function');
    expect(body).toContain(packageLink('board/Good'));
    expect(await subjectOf(previews.showPackage('board/Good', at()))).toBe('You are invited');
  });

  it('adds nothing to the page of an app whose packages offer none', async () => {
    const body = await list(await previewsOf());

    expect(body).toContain(`<h1>Mail previews</h1><ul><li>${link(APP_KEY)}</li></ul></body>`);
  });

  it('says that no mail has a preview only when neither the app nor a package has one', async () => {
    const empty = async (...providers: ServiceProviderClass[]) =>
      list((await boot(providers, 'development', import.meta.dirname)).container.make(MailPreviews));

    expect(await empty()).toContain('No mail has a <code>static preview()</code> yet');
    const offered = await empty(provider('Board', offers('board', { InviteMail: load })));

    expect(offered).toContain(packageLink('board/InviteMail'));
    expect(offered).not.toContain('No mail has a');
  });

  it('opens a package preview without the app’s mails, and loads it again each time', async () => {
    let calls = 0;
    const counting = async () => {
      calls++;

      return InviteMail;
    };
    const previews = await previewsOf(provider('Board', offers('board', { InviteMail: counting })));

    // As when a mail of the app fails on import.
    vi.spyOn(previews, 'all').mockRejectedValue(new Error('an app mail is broken'));
    expect(await subjectOf(previews.showPackage('board/InviteMail', at()))).toBe('You are invited');
    expect(await subjectOf(previews.showPackage('board/InviteMail', at()))).toBe('You are invited');
    expect(calls).toBe(2);
  });

  it('gives one problem for a provider listed twice whose getter throws', async () => {
    const Broken = throwing();
    const body = await list(await previewsOf(Broken, Broken));

    expect(body.match(/cannot be read/g)).toHaveLength(1);
  });

  it.each([
    ['a symbol', { value: Symbol('board') }],
    [
      'a getter that throws',
      {
        get: (): never => {
          throw new Error('name');
        },
      },
    ],
  ])('keeps the page working when the name of a provider is %s', async (_case, name) => {
    const Odd = provider('Odd', 'mails');

    Object.defineProperty(Odd, 'name', name);
    const previews = await previewsOf(Odd, provider('Good', offers('good', { InviteMail: load })));
    const body = await list(previews);

    expect(body).toContain('static mailPreviews of a provider must be an object');
    expect(body).toContain(packageLink('good/InviteMail'));
    expect((await previews.showPackage('good/InviteMail', at())).status).toBe(200);
  });

  const failure = new Error('no such file');
  const RESOLVE = 'has no preview(). Its loader must resolve to the mail class';

  it.each<[string, () => unknown, string, Error | undefined]>([
    ['rejects', () => Promise.reject(failure), 'cannot be loaded.', failure],
    [
      'throws synchronously',
      () => {
        throw failure;
      },
      'cannot be loaded.',
      failure,
    ],
    ['resolves to the module instead of the class', async () => ({ InviteMail }), RESOLVE, undefined],
    ['resolves to undefined', async () => undefined, RESOLVE, undefined],
  ])('names the preview and the provider when a loader fails: it %s', async (_case, broken, message, cause) => {
    const previews = await previewsOf(
      provider('Board', offers('board', { BrokenMail: broken as PackageMailPreviews['mails'][string] })),
    );

    expect(await list(previews)).toContain(packageLink('board/BrokenMail'));
    const error = await previews.showPackage('board/BrokenMail', at()).then(
      () => undefined,
      (thrown: unknown) => thrown as Error,
    );

    expect(error).toBeInstanceOf(MailError);
    expect(error?.message).toContain(`The mail preview "board/BrokenMail" of Board ${message}`);
    expect(error?.cause).toBe(cause);
    expect(await subjectOf(previews.show(APP_KEY, at()))).toBe('Your order shipped');
  });

  it('escapes what a provider wrote', async () => {
    const previews = await previewsOf(provider('<i>Board', offers('board', { '<b>': async () => InviteMail })));
    const body = await list(previews);

    expect(body).toContain('&quot;&lt;b&gt;&quot;');
    expect(body).toContain('&lt;i&gt;Board');
    expect(body).not.toContain('<b>');
    expect(body).not.toContain('<i>');
  });
});
