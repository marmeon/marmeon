import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createApplication } from '@marmeon/core';
import { EncryptionServiceProvider, generateKey } from '@marmeon/encryption';
import { HttpServiceProvider } from '@marmeon/http';
import { SessionServiceProvider } from '@marmeon/session';
import { describe, expect, it } from 'vitest';
import { tempDir } from '../../../scripts/test/temp-dir.js';
import { Catalog, I18nServiceProvider, Locales, Translators } from './index.ts';

const PACKAGE_FILES = {
  'dist/lang/en.js': `export default { title: 'Status', saved: 'Saved {name}.' };`,
  'dist/lang/de.js': `export default { title: 'Zustand', saved: '{name} gespeichert.' };`,
};

const APP_FILES = {
  'lang/en.ts': `export default { hello: 'Hello', bye: 'Bye', only_en: 'Only English' };`,
  'lang/de.ts': `export default { hello: 'Hallo', bye: 'Tschüss' };`,
  'lang/DE-AT.ts': `export default { hello: 'Servus' };`,
  'lang/marmeon/De.ts': `export default { status: { '404': 'Seite weg' } };`,
  'lang/status/De.ts': `export default { title: 'Lage' };`,
  'lang/status/de-AT.ts': `export default { title: 'Lage (AT)' };`,
};

/** An app that spells its locales one way and its files another, with a package of texts installed, booted. */
async function boot() {
  const root = realpathSync(tempDir('marmeon-locale-identity-'));
  const dir = join(root, 'node_modules', '@acme', 'status-board');
  const put = (base: string, path: string, source: string) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), source);
  };

  put(root, 'package.json', JSON.stringify({ name: 'app', type: 'module', dependencies: { '@acme/status-board': '1.0.0' } }));
  put(
    dir,
    'package.json',
    JSON.stringify({
      name: '@acme/status-board',
      version: '1.0.0',
      type: 'module',
      exports: { './lang/*': './dist/lang/*.js' },
      marmeon: { namespace: 'status', lang: './lang' },
    }),
  );
  for (const [path, source] of Object.entries(PACKAGE_FILES)) put(dir, path, source);
  for (const [path, source] of Object.entries(APP_FILES)) put(root, path, source);
  const application = await createApplication(
    {
      root,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, I18nServiceProvider],
    },
    {
      env: {
        APP_KEY: generateKey(),
        SESSION_DRIVER: 'memory',
        APP_LOCALES: 'en,DE,de-at',
        APP_LOCALE: 'de',
        APP_FALLBACK_LOCALE: 'EN',
      },
    },
  );
  const translators = application.container.make(Translators);

  return {
    locales: application.container.make(Locales),
    catalog: application.container.make(Catalog),
    translators,
    text: (locale: string, key: string, params: Record<string, unknown> = {}) => {
      const translator: { get(key: string, params?: Record<string, unknown>): string } = translators.for(locale);

      return translator.get(key, params);
    },
  };
}

describe('one locale, whatever its spelling', () => {
  it('shows the configured spelling: supported, default, fallback and a translator’s locale', async () => {
    const { locales, translators } = await boot();

    expect(locales.supported).toEqual(['DE', 'en', 'de-at']);
    expect(locales.default).toBe('DE');
    expect(locales.fallback).toBe('en');
    expect(translators.for('DE-AT').locale).toBe('de-at');
    expect(translators.for('de').locale).toBe('DE');
  });

  it('finds the app’s, the framework’s and a package’s texts of a locale whatever the files’ spelling', async () => {
    const { text } = await boot();

    expect(text('DE', 'app.hello')).toBe('Hallo');
    expect(text('DE', 'marmeon.status.404')).toBe('Seite weg');
    expect(text('DE', 'marmeon.status.403')).toBe('Zugriff verweigert');
    expect(text('DE', 'status.title')).toBe('Lage');
    expect(text('DE', 'status.saved', { name: 'A' })).toBe('A gespeichert.');
  });

  it('falls back from the region to the language, then to the fallback locale', async () => {
    const { text } = await boot();

    expect(text('de-at', 'app.hello')).toBe('Servus');
    expect(text('de-at', 'app.bye')).toBe('Tschüss');
    expect(text('de-at', 'app.only_en')).toBe('Only English');
    expect(text('de-at', 'marmeon.status.403')).toBe('Zugriff verweigert');
    expect(text('de-at', 'status.title')).toBe('Lage (AT)');
    expect(text('de-at', 'status.saved', { name: 'A' })).toBe('A gespeichert.');
  });

  it('keeps one spelling per locale in the catalog', async () => {
    const { catalog } = await boot();
    const locales = catalog.locales();

    expect(new Set(locales.map((locale) => locale.toLowerCase())).size).toBe(locales.length);
    expect(locales).toContain('DE');
    expect(locales).toContain('de-at');
  });
});

/** An app without APP_LOCALES whose language files are `files` (path → source), booted. */
async function bootFiles(files: Record<string, string>, env: Record<string, string> = {}) {
  const root = realpathSync(tempDir('marmeon-locale-identity-'));

  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }

  const application = await createApplication(
    {
      root,
      discover: false,
      providers: [EncryptionServiceProvider, HttpServiceProvider, SessionServiceProvider, I18nServiceProvider],
    },
    { env: { APP_KEY: generateKey(), SESSION_DRIVER: 'memory', APP_LOCALES: '', APP_LOCALE: 'en', ...env } },
  );

  return { locales: application.container.make(Locales), catalog: application.container.make(Catalog) };
}

const FILE = `export default { a: 'x' };`;

describe('one locale without APP_LOCALES', () => {
  it('shows the spelling of Locales in the catalog without APP_LOCALES', async () => {
    const { locales, catalog } = await bootFiles({ 'lang/en.ts': FILE, 'lang/DE.ts': FILE });

    expect(locales.supported).toEqual(['en', 'DE']);
    expect(catalog.locales()).toEqual(['en', 'DE']);
    const named = await bootFiles({ 'lang/en.ts': FILE, 'lang/de.ts': FILE }, { APP_LOCALE: 'DE' });

    expect(named.catalog.locales()).toContain('DE');
    expect(named.catalog.locales()).not.toContain('de');
  });

  it('takes the spelling from the first language file: the app’s lang/ before modules/, modules by name', async () => {
    const modules = await bootFiles({ 'modules/b/lang/de.ts': FILE, 'modules/a/lang/DE.ts': FILE, 'modules/c/lang/de.ts': FILE });

    expect(modules.locales.supported).toEqual(['en', 'DE']);
    const both = await bootFiles({ 'modules/a/lang/DE.ts': FILE, 'lang/de.ts': FILE });

    expect(both.locales.supported).toEqual(['en', 'de']);
  });
});
