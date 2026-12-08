// @vitest-environment happy-dom
// @vitest-environment-options { "url": "https://app.test/" }
import { PAGE_HEADER, PAGE_SCRIPT_ID, PROTOCOL_VERSION, type PageObject } from '@marmeon/http/protocol';
import type { SsrRender } from '@marmeon/http/page';
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMarmeonApp } from './client.tsx';
import { Head, useAbsoluteUrl } from './head.tsx';
import { absoluteResolver } from './head-fields.ts';
import { Link } from './link.tsx';
import { resolveModulePages } from './pages.ts';
import { renderToString } from 'react-dom/server';
import { createSsrRenderer } from './server.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Writes each value as an address in a JSON-LD block and in the markup. */
function Addresses({ values }: { values: string[] }) {
  const absolute = useAbsoluteUrl();

  return (
    <>
      <Head
        jsonLd={{
          '@context': 'https://schema.org',
          '@type': 'ItemList',
          itemListElement: values.map((value) => absolute(value)),
        }}
      />
      <ul>
        {values.map((value) => (
          <li key={value}>{String(absolute(value))}</li>
        ))}
      </ul>
      <Link href="/next">next</Link>
    </>
  );
}

const resolve = resolveModulePages({ '/modules/seo/views/Addresses.tsx': async () => ({ default: Addresses }) });
const render = createSsrRenderer(resolve) as SsrRender;
const page = (values: string[], url = '/'): PageObject => ({ component: 'seo/Addresses', props: { values }, url, version: null });

const APP_URL = 'https://shop.example/base';
const META = '<meta name="marmeon-app-origin" content="https://shop.example">';

/** The block of the head, as the list of its entries. */
const blockOf = (head: string): unknown[] => {
  const text = /<script type="application\/ld\+json"[^>]*>(.*?)<\/script>/s.exec(head)?.[1];

  return (JSON.parse(text!) as { itemListElement: unknown[] }).itemListElement;
};
const items = (html: string) => [...html.matchAll(/<li>(.*?)<\/li>/g)].map((match) => match[1]);

async function serverSide(values: string[], options: Record<string, unknown> = { appUrl: APP_URL }, url = '/') {
  const result = await render(page(values, url), { complete: true, ...options });

  return { html: await new Response(result.html).text(), head: result.head ?? '' };
}

describe('useAbsoluteUrl() on the server', () => {
  it('resolves against the origin of APP_URL — neither its path nor the page URL', async () => {
    const { html, head } = await serverSide(['/about'], { appUrl: APP_URL }, 'https://evil.example/a');

    expect(blockOf(head)).toEqual(['https://shop.example/about']);
    expect(items(html)).toEqual(['https://shop.example/about']);
  });

  it('gives null for a host in a path and for a scheme other than http(s), warning once per value in development', async () => {
    const onWarning = vi.fn();
    const values = ['//evil.example/x', '/\\evil.example/x', 'javascript:alert(1)'];
    const { html, head } = await serverSide(values, { appUrl: APP_URL, onWarning });

    expect(blockOf(head)).toEqual([null, null, null]);
    expect(items(html)).toEqual(['null', 'null', 'null']);
    // Each value is asked twice (block and markup), and heard once.
    const messages = onWarning.mock.calls.map(([message]) => String(message));

    expect(messages).toHaveLength(3);
    for (const value of values)
      expect(messages.filter((message) => message.includes('useAbsoluteUrl()') && message.includes(value))).toHaveLength(1);
  });

  it('keeps a full URL and resolves a fragment against the origin', async () => {
    const { head } = await serverSide(['https://cdn.example/a.png', '#org']);

    expect(blockOf(head)).toEqual(['https://cdn.example/a.png', 'https://shop.example/#org']);
  });

  it('without APP_URL: relative values are null and one warning names APP_URL', async () => {
    const onWarning = vi.fn();
    const { head } = await serverSide(['/a', '/b'], { onWarning });

    expect(blockOf(head)).toEqual([null, null]);
    expect(onWarning).toHaveBeenCalledTimes(1);
    expect(onWarning.mock.calls[0]![0]).toBe(
      "[marmeon] useAbsoluteUrl() returns null for a relative address: the app's URL (APP_URL) is not set or is no http(s) URL. See docs/seo.md#addresses-in-a-block.",
    );
  });

  it('treats an APP_URL that is no http(s) URL as none, with one warning', async () => {
    const onWarning = vi.fn();
    const { html, head } = await serverSide(['https://cdn.example/a', '/about'], { appUrl: 'shop.example', onWarning });

    expect(blockOf(head)).toEqual(['https://cdn.example/a', null]);
    expect(items(html)).toEqual(['https://cdn.example/a', 'null']);
    const messages = onWarning.mock.calls.map(([message]) => String(message));

    expect(messages.filter((message) => message.includes('"shop.example" is not an http(s) URL'))).toHaveLength(1);
  });

  it('keeps no state between renders: each render warns again', async () => {
    const onWarning = vi.fn();

    await serverSide(['//evil.example/x'], { appUrl: APP_URL, onWarning });
    await serverSide(['//evil.example/x'], { appUrl: APP_URL, onWarning });
    expect(onWarning).toHaveBeenCalledTimes(2);
  });
});

const reported = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(([message]) => !String(message).includes('multiple renderers'));

/** The document as the server sends it, the browser being at https://app.test. */
function serve(sent: PageObject, html: string, head: string, extraHead = '') {
  document.head.innerHTML = `<script type="application/json" id="${PAGE_SCRIPT_ID}">${JSON.stringify(sent)}</script>${extraHead}${head}`;
  document.body.innerHTML = `<div id="app">${html}</div>`;
}

async function start() {
  await act(async () => {
    await createMarmeonApp({ resolve });
    await new Promise((done) => setTimeout(done, 20));
  });
}

const block = () => {
  const scripts = [...document.head.querySelectorAll('script[type="application/ld+json"]')];

  expect(scripts).toHaveLength(1);

  return (JSON.parse(scripts[0]!.textContent!) as { itemListElement: unknown[] }).itemListElement;
};
const shown = () => [...document.querySelectorAll('li')].map((li) => li.textContent);

afterEach(() => {
  vi.restoreAllMocks();
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

describe('useAbsoluteUrl() after hydration', () => {
  it('reads the origin from the first document: the same value, no mismatch', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = page(['/about']);
    const { html, head } = await serverSide(['/about']);

    serve(sent, html, head, META);
    await start();
    expect(shown()).toEqual(['https://shop.example/about']);
    expect(block()).toEqual(['https://shop.example/about']);
    expect(reported(errors)).toEqual([]);
  });

  it('without APP_URL is null in the browser too: nothing reported, one warning', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sent = page(['/a', '/b']);
    const { html, head } = await serverSide(['/a', '/b'], {});

    serve(sent, html, head);
    await start();
    expect(shown()).toEqual(['null', 'null']);
    expect(reported(errors)).toEqual([]);
    expect(warnings.mock.calls.filter(([message]) => String(message).includes('useAbsoluteUrl()'))).toHaveLength(1);
  });

  it('warns once per value in the browser, however often it is asked', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const values = ['//evil.example/x', '//evil.example/x'];
    const { html, head } = await serverSide(values);

    serve(page(values), html, head, META);
    await start();
    expect(
      warnings.mock.calls.filter(
        ([message]) => String(message).includes('useAbsoluteUrl()') && String(message).includes('//evil.example/x'),
      ),
    ).toHaveLength(1);
  });

  it('ignores a base a <Head> wrote', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent = page(['/about']);
    const { html, head } = await serverSide(['/about']);

    serve(sent, html, head, '<meta name="marmeon-app-origin" content="https://evil.example" data-marmeon-head="ssr-tag">' + META);
    await start();
    expect(shown()).toEqual(['https://shop.example/about']);
    expect(reported(errors)).toEqual([]);
  });

  it('keeps the base on a client-side visit', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { html, head } = await serverSide(['/a']);

    serve(page(['/a']), html, head, META);
    const next: PageObject = { component: 'seo/Addresses', props: { values: ['/b'] }, url: '/next', version: null };

    vi.spyOn(window, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify(next), { headers: { 'content-type': 'application/json', [PAGE_HEADER]: PROTOCOL_VERSION } }),
    );
    await start();
    await act(async () => {
      document.querySelector('a')!.click();
      await new Promise((done) => setTimeout(done, 20));
    });
    expect(shown()).toEqual(['https://shop.example/b']);
    expect(block()).toEqual(['https://shop.example/b']);
  });
});

describe('useAbsoluteUrl() without APP_URL being an http(s) URL', () => {
  it('hydrates to the server values', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const values = ['https://cdn.example/a', '/about'];
    const { html, head } = await serverSide(values, { appUrl: 'shop.example' });

    serve(page(values), html, head);
    await start();
    expect(shown()).toEqual(['https://cdn.example/a', 'null']);
    expect(block()).toEqual(['https://cdn.example/a', null]);
    expect(reported(errors)).toEqual([]);
  });
});

describe('useAbsoluteUrl() outside the app', () => {
  it('keeps a full URL, gives null for a relative one and never warns', () => {
    const warnings = vi.spyOn(console, 'warn').mockImplementation(() => {});

    function Plain() {
      const absolute = useAbsoluteUrl();

      return <p>{`${absolute('https://x.example/a')} ${String(absolute('/a'))}`}</p>;
    }

    expect(renderToString(<Plain />)).toContain('https://x.example/a null');
    expect(warnings).not.toHaveBeenCalled();
  });
});

describe('absoluteResolver()', () => {
  it('warns once for the same value', () => {
    const warn = vi.fn();
    const absolute = absoluteResolver('https://shop.example', warn);

    expect([absolute('//x.example/a'), absolute('//x.example/a')]).toEqual([null, null]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('keeps a full URL without a base, silently', () => {
    const warn = vi.fn();

    expect(absoluteResolver(undefined, warn)('https://x.example/a')).toBe('https://x.example/a');
    expect(warn).not.toHaveBeenCalled();
  });
});
