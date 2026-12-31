import { OfficeNotices, OfficeSecurityMail } from '@fixtures/back-office';
import type { Container } from '@marmeon/core';
import { Connections } from '@marmeon/database';
import { Translators } from '@marmeon/i18n';
import { MailLayout, mjml } from '@marmeon/mail';
import { createTestApp, type TestApp } from '@marmeon/testing';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import application from '../../bootstrap/app.ts';
import { WARM_UP_TIMEOUT, warmUpDatabase } from '../auth/warm-up.ts';

beforeAll(warmUpDatabase, WARM_UP_TIMEOUT);

// The package's mail in the app's frame (mode `own`): the body is a mail view of the package, the frame the one the app binds as `MailLayout`.
const NAME = '<b>Eve</b> Editor';
let app: TestApp;
let userId: number;

async function start(override?: (container: Container) => void) {
  app = await createTestApp(application, { database: 'refresh', ...(override ? { override } : {}) });
  const row = await app
    .make(Connections)
    .get<any>()
    .insertInto('office_users')
    .values({ name: NAME, email: 'frame-eve@office.example.com', role: 'editor', password: 'x' })
    .returning('id')
    .executeTakeFirstOrThrow();

  userId = row.id;
}
afterEach(() => app.close());

const queued = async () => {
  await app.queue.work();
  return app.mail.queued(OfficeSecurityMail).map((mail) => mail.message);
};

describe('the back office’s mail to an editor, in the app’s frame', () => {
  beforeEach(() => start());

  it('wraps the package’s body in the app’s layout and escapes the editor’s name', async () => {
    await app.make(OfficeNotices).send({ guard: 'office', userId }, { kind: 'twoFactorEnabled' });
    const [message] = await queued();

    expect(message!.html).toContain(app.make(Translators).for(null).get('app.name'));
    expect(message!.html).toContain('#f4f5f7');
    expect(message!.html).toContain('&lt;b&gt;Eve');
    expect(message!.html).not.toContain('<b>Eve');
    expect(message!.subject).toBe('Two-factor authentication is on');
    expect(message!.html).toContain('Two-factor authentication is on');
    expect(message!.text).toContain('Hello <b>Eve</b> Editor');
    expect(message!.text).toContain('A second factor was turned on for your account in the back office.');
    expect(message!.text).toContain('If this was not you, tell whoever runs the back office.');
  });

  it('puts the time of a sign-in into the body', async () => {
    await app.make(OfficeNotices).send({ guard: 'office', userId }, { kind: 'signedIn', at: '2031-02-03 04:05 UTC' });
    const [message] = await queued();

    expect(message!.subject).toBe('New sign-in to the back office');
    expect(message!.text).toContain('Someone signed in to the back office with your account at 2031-02-03 04:05 UTC.');
  });
});

describe('the frame the app binds', () => {
  beforeEach(() =>
    start((container) =>
      container.instance(MailLayout, {
        frame: ({ body }) =>
          mjml`<mjml><mj-body><mj-section><mj-column><mj-text>FRAME-MARKER</mj-text>${body}</mj-column></mj-section></mj-body></mjml>`,
      }),
    ),
  );

  it('is the one the package takes', async () => {
    await app.make(OfficeNotices).send({ guard: 'office', userId }, { kind: 'twoFactorEnabled' });
    const [message] = await queued();

    expect(message!.html).toContain('FRAME-MARKER');
    expect(message!.html).not.toContain('#f4f5f7');
  });
});

describe('the package’s mail in the development preview', () => {
  const LIST = '/_marmeon/mail';
  const PAGE = `${LIST}/packages/@fixtures/back-office/OfficeSecurityMail`;
  const development = async (definition = application, override?: (container: Container) => void) => {
    app = await createTestApp(definition, {
      database: 'refresh',
      env: { NODE_ENV: 'development' },
      ...(override ? { override } : {}),
    });
  };

  it('is listed and comes in the app’s frame', async () => {
    await development();
    const list = (await app.get(LIST)).body;

    expect(list).toContain(`href="${PAGE}"`);
    expect(list).toContain(`href="${LIST}/auth/WelcomeMail"`);
    const page = await app.get(`${PAGE}?raw&locale=de`);
    const html = page.body;

    expect(page.status).toBe(200);
    expect(html).toContain(app.make(Translators).for('de').get('app.name'));
    expect(html).toContain('#f4f5f7');
    expect(html).toContain('lang="de"');
    expect(html).toContain(app.make(Translators).for('de').get('office.mail.twoFactorEnabled.subject'));
    expect(html).toContain(app.make(Translators).for('de').get('office.mail.twoFactorEnabled.body'));
  });

  it('takes the frame the app binds', async () => {
    await development(application, (container) =>
      container.instance(MailLayout, {
        frame: ({ body }) =>
          mjml`<mjml><mj-body><mj-section><mj-column><mj-text>FRAME-MARKER</mj-text>${body}</mj-column></mj-section></mj-body></mjml>`,
      }),
    );
    const html = (await app.get(`${PAGE}?raw`)).body;

    expect(html).toContain('FRAME-MARKER');
    expect(html).not.toContain('#f4f5f7');
  });

  it('answers 403 for another host, on the URL of a scoped and of an unscoped package', async () => {
    let calls = 0;
    const Counting = class Counting {
      static mailPreviews = {
        package: 'counting',
        mails: {
          Mail: () => {
            calls++;
            return import('@fixtures/back-office').then((module) => module.OfficeSecurityMail);
          },
        },
      };
    };

    await development({ ...application, providers: [...(application.providers ?? []), Counting] });

    for (const url of [PAGE, `${LIST}/packages/counting/Mail`]) {
      const response = await app.get(url, { headers: { host: 'evil.example' } });

      expect(response.status, url).toBe(403);
      expect(response.headers.get('cache-control'), url).toBe('no-store');
      expect(response.body, url).not.toContain('<th>Subject</th>');
    }

    expect(calls).toBe(0);
  });

  it('shows what is wrong on the page of a broken preview only', async () => {
    const Broken = class Broken {
      static mailPreviews = {
        package: 'broken',
        mails: {
          Good: () => import('@fixtures/back-office').then((module) => module.OfficeSecurityMail),
          Failing: () => Promise.reject(new Error('the file is gone')),
        },
      };
    };

    await development({ ...application, providers: [...(application.providers ?? []), Broken] });
    const good = await app.get(`${LIST}/packages/broken/Good`);
    const failing = await app.get(`${LIST}/packages/broken/Failing`, { headers: { accept: 'text/html' } });

    expect(good.status).toBe(200);
    expect(failing.status).toBe(500);
    expect(failing.body).toContain('The mail preview &quot;broken/Failing&quot; of Broken cannot be loaded.');
    expect((await app.get(`${LIST}/auth/WelcomeMail`)).status).toBe(200);
  });

  it('is not there in a test app', async () => {
    app = await createTestApp(application, { database: 'refresh' });

    expect((await app.get(PAGE)).status).toBe(404);
  });
});

describe('the package’s mail view, run from its sources', () => {
  it('compiles in a Node process with the load hook, because the package declares its folder', () => {
    const view = pathToFileURL(
      new URL('../../../../fixtures/back-office/src/mail/OfficeSecurityBody.tsx', import.meta.url).pathname,
    ).href;
    const script = `
      const { toMjml } = await import('@marmeon/react/mail');
      const { OfficeSecurityBody } = await import(${JSON.stringify(view)});
      const t = { locale: 'en', get: (key) => key };
      console.log(String(toMjml(OfficeSecurityBody, { t, name: 'Eve', notice: { kind: 'twoFactorEnabled' } })));
    `;
    const root = new URL('../../', import.meta.url).pathname;
    const env: Record<string, string | undefined> = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('VITEST') || key === 'TEST' || key === 'NODE_OPTIONS') delete env[key];
    const run = spawnSync(
      process.execPath,
      ['--conditions=@marmeon/source', '--import', '@marmeon/core/register', '--input-type=module', '--eval', script],
      { cwd: root, env, encoding: 'utf8', timeout: 60_000 },
    );

    expect(run.stderr).toBe('');
    expect(run.stdout).toContain('<mj-text');
    expect(run.status).toBe(0);
  });
});
