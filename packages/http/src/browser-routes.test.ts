import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineRoutes, Router } from '@marmeon/router';
import { describe, expect, it } from 'vitest';
import { BROWSER_ROUTES_FILE, browserRoutes, pageNamesRoute, writeBrowserRoutes } from './browser-routes.ts';
import { tempDir } from '../../../scripts/test/temp-dir.js';

const web = defineRoutes((Route) => {
  Route.get('/users/:user', () => 'profile').name('users.show');
  Route.get('/email/verify/:id/:hash', () => 'verified')
    .name('verification.verify')
    .internal();
  Route.get('/admin/secret', () => 'secret').name('admin.secret');
  Route.internal()
    .prefix('/ops')
    .name('ops.')
    .group((Route) => {
      Route.get('/health', () => 'ok').name('health');
      Route.post('/flush', () => 'flushed').name('flush');
    });
  Route.get('/unnamed', () => 'no name');
});

const api = defineRoutes((Route) => {
  Route.get('/users', () => []).name('api.users.index');
});

const router = new Router().load({ group: 'web' }, web).load({ group: 'api', prefix: '/api' }, api);

describe('browserRoutes', () => {
  it('lets the browser learn the named web routes — never .internal() ones, alone or by group', () => {
    expect(router.routes.filter((route) => route.isInternal).map((route) => route.routeName)).toEqual([
      'verification.verify',
      'ops.health',
      'ops.flush',
    ]);
    expect(browserRoutes(router.routes)).toEqual({
      version: 1,
      routes: { 'admin.secret': { method: 'get', path: '/admin/secret' }, 'users.show': { method: 'get', path: '/users/:user' } },
      hidden: { 'api.users.index': 'api', 'ops.flush': 'internal', 'ops.health': 'internal', 'verification.verify': 'internal' },
    });
  });

  it('keeps .internal() routes out even when clientRoutes.include matches everything; except wins over include', () => {
    const everything = browserRoutes(router.routes, { include: ['*'] });

    expect(Object.keys(everything.routes)).toEqual(['admin.secret', 'api.users.index', 'users.show']);
    expect(everything.hidden).toEqual({ 'ops.flush': 'internal', 'ops.health': 'internal', 'verification.verify': 'internal' });

    const without = browserRoutes(router.routes, { include: ['api.*'], except: ['admin.*', 'api.users.index'] });

    expect(Object.keys(without.routes)).toEqual(['users.show']);
    expect(without.hidden['admin.secret']).toBe('except');
    expect(without.hidden['api.users.index']).toBe('except');
  });

  it('pageNamesRoute agrees with the browser’s table for every route', () => {
    for (const options of [undefined, { include: ['*'] }, { except: ['admin.*'] }, { include: ['*'], except: ['admin.*'] }]) {
      const { routes, hidden } = browserRoutes(router.routes, options);

      for (const route of router.routes) {
        const name = route.routeName;
        const expected = name !== undefined && (Object.hasOwn(routes, name) || hidden[name] === 'api');

        expect(pageNamesRoute(route, options), `${route.path} ${JSON.stringify(options)}`).toBe(expected);
      }
    }

    const named = (name: string | undefined, options?: Parameters<typeof pageNamesRoute>[1]) =>
      pageNamesRoute(
        router.routes.find((route) => route.routeName === name)!,
        options,
      );

    expect(named('users.show')).toBe(true);
    expect(named('api.users.index')).toBe(true);
    expect(named('api.users.index', { except: ['api.*'] })).toBe(false);
    expect(named('admin.secret')).toBe(true);
    expect(named('admin.secret', { include: ['*'], except: ['admin.*'] })).toBe(false);
    expect(named('verification.verify', { include: ['*'] })).toBe(false);
    expect(named(undefined)).toBe(false);
  });

  it('is written to .marmeon/routes.json only when it changed', () => {
    const root = tempDir('marmeon-browser-routes-');
    const routes = browserRoutes(router.routes);

    expect(writeBrowserRoutes(root, routes)).toBe(true);
    expect(writeBrowserRoutes(root, routes)).toBe(false);
    expect(JSON.parse(readFileSync(join(root, BROWSER_ROUTES_FILE), 'utf8'))).toEqual(routes);
    expect(writeBrowserRoutes(root, browserRoutes(router.routes, { include: ['*'] }))).toBe(true);
  });

  it('refuses a .marmeon that links out of the app, and writes nothing there', () => {
    const root = tempDir('marmeon-browser-routes-');
    const outside = tempDir('marmeon-browser-routes-outside-');

    symlinkSync(outside, join(root, '.marmeon'), 'dir');
    expect(() => writeBrowserRoutes(root, browserRoutes(router.routes))).toThrow(
      /^\.marmeon leads out of the app.*Nothing was written\.$/,
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it('does not skip the refusal because the file behind the link is current', () => {
    const root = tempDir('marmeon-browser-routes-');
    const outside = tempDir('marmeon-browser-routes-outside-');
    const routes = browserRoutes(router.routes);

    writeFileSync(join(outside, 'routes.json'), `${JSON.stringify(routes, null, 2)}\n`);
    symlinkSync(outside, join(root, '.marmeon'), 'dir');
    expect(() => writeBrowserRoutes(root, routes)).toThrow(/^\.marmeon leads out of the app.*Nothing was written\.$/);
    expect(readdirSync(outside)).toEqual(['routes.json']);
  });

  it('replaces a routes.json that links to an outside file with a regular file, and leaves the outside one alone', () => {
    const root = tempDir('marmeon-browser-routes-');
    const outside = tempDir('marmeon-browser-routes-outside-');
    const routes = browserRoutes(router.routes);
    const text = `${JSON.stringify(routes, null, 2)}\n`;

    writeFileSync(join(outside, 'routes.json'), text);
    mkdirSync(join(root, '.marmeon'));
    symlinkSync(join(outside, 'routes.json'), join(root, '.marmeon', 'routes.json'));
    expect(writeBrowserRoutes(root, routes)).toBe(true);
    expect(lstatSync(join(root, BROWSER_ROUTES_FILE)).isFile()).toBe(true);
    expect(readFileSync(join(root, BROWSER_ROUTES_FILE), 'utf8')).toBe(text);
    expect(readFileSync(join(outside, 'routes.json'), 'utf8')).toBe(text);
    expect(readdirSync(outside)).toEqual(['routes.json']);
  });

  it('writes through a .marmeon that links to a directory inside the app', () => {
    const root = tempDir('marmeon-browser-routes-');

    mkdirSync(join(root, 'cache'));
    symlinkSync(join(root, 'cache'), join(root, '.marmeon'), 'dir');
    expect(writeBrowserRoutes(root, browserRoutes(router.routes))).toBe(true);
    expect(readdirSync(join(root, 'cache'))).toEqual(['routes.json']);
  });
});
