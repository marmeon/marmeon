import { createApplication, type Container, type ServiceProvider } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { fromMjml, html, MailLayout, MailServiceProvider, mjml, type MailFrame } from './index.ts';
import { plainMailLayout } from './layout.ts';

const frame = (overrides: Partial<MailFrame> = {}): MailFrame => ({
  locale: 'en',
  preview: 'A preview',
  body: mjml`<mj-text>Hello body</mj-text>`,
  ...overrides,
});

const source = async (value: MailFrame) => String(await plainMailLayout.frame(value));

describe('MailLayout', () => {
  const boot = (providers: (new () => ServiceProvider)[] = []) =>
    createApplication(
      { root: import.meta.dirname, discover: false, providers: [MailServiceProvider, ...providers] },
      { env: { LOG_LEVEL: 'silent' } },
    );

  it('resolves to the default frame when the app binds none', async () => {
    const app = await boot();

    expect(app.container.make(MailLayout)).toBe(plainMailLayout);
  });

  it('resolves to the frame a provider registered after the mail provider binds', async () => {
    const own: MailLayout = { frame: ({ body }) => body };

    class AppProvider implements ServiceProvider {
      register(container: Container): void {
        container.instance(MailLayout, own);
      }
    }
    const app = await boot([AppProvider]);

    expect(app.container.make(MailLayout)).toBe(own);
  });

  it('compiles the default frame with the body and the language', async () => {
    const content = await fromMjml(await plainMailLayout.frame(frame({ locale: 'de' })));

    expect(content.html).toContain('Hello body');
    expect(content.html).toContain('lang="de"');
    expect(content.html).toContain('A preview');
  });

  it('escapes the preview and the locale', async () => {
    const markup = await source(frame({ preview: '"><mj-raw><script>x</script></mj-raw>', locale: 'de"><x' }));

    expect(markup).toContain('&lt;mj-raw&gt;&lt;script&gt;x&lt;/script&gt;&lt;/mj-raw&gt;');
    expect(markup).toContain('lang="de&quot;&gt;&lt;x"');
    expect(markup).not.toContain('<script');
    expect(markup).not.toContain('<mj-raw');

    const content = await fromMjml(await plainMailLayout.frame(frame({ preview: '"><mj-raw><script>x</script></mj-raw>' })));

    expect(content.html).not.toContain('<script');
    expect(content.html).toContain('&lt;script&gt;x&lt;/script&gt;');
  });

  it('refuses a body that is not an Mjml', () => {
    for (const body of [html`<p>x</p>`, '<mj-text>x</mj-text>']) {
      const call = () => plainMailLayout.frame(frame({ body: body as unknown as MailFrame['body'] }));

      expect(call).toThrow(TypeError);
      expect(call).toThrow(/mjml/);
    }
  });

  it('compiles a frame of the app that is asynchronous and binds through a factory', async () => {
    class AppProvider implements ServiceProvider {
      register(container: Container): void {
        container.singleton(MailLayout, () => ({
          frame: async ({ locale, preview, body }) =>
            mjml`<mjml lang="${locale}"><mj-head><mj-preview>${preview}</mj-preview></mj-head><mj-body><mj-section><mj-column>${body}</mj-column></mj-section></mj-body></mjml>`,
        }));
      }
    }
    const app = await boot([AppProvider]);
    const layout = app.container.make(MailLayout);
    const content = await fromMjml(await layout.frame(frame({ locale: 'fr' })));

    expect(layout).not.toBe(plainMailLayout);
    expect(content.html).toContain('Hello body');
    expect(content.html).toContain('lang="fr"');
  });

  it('compiles without loading anything from another host', async () => {
    const supplied = 'https://app.test/own.png';
    const { html: compiled } = await fromMjml(
      await plainMailLayout.frame(frame({ body: mjml`<mj-image src="${supplied}" /><mj-text>Hello body</mj-text>` })),
    );
    const urls = compiled.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];

    expect(urls).toContain(supplied);
    for (const url of urls) expect([supplied, 'http://www.w3.org/1999/xhtml']).toContain(url);
    expect(compiled).not.toContain('@import');
    expect(compiled).not.toMatch(/<link/i);
  });
});
