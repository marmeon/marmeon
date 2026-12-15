import { Container, type Resolver } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { AuthConfig } from './config.ts';
import { defineGuard, Guard, GuardRegistry, type GuardSettings, guardRegistry, hasPackageGuards } from './define-guard.ts';
import { MemoryUsers } from './test-helpers/users.ts';

class Users extends MemoryUsers<{ readonly id: number }> {}

const app = {
  rememberDays: 30,
  remember: true,
  sessionMaxSeconds: 86_400,
  rememberCookie: 'marmeon_remember',
  loginAttemptsPerMinute: 5,
  accountSignInsPerDay: 100,
  deviceCookieDays: 90,
  passwordTimeoutSeconds: 900,
  resetMinutes: 60,
  resetThrottleSeconds: 60,
} as unknown as AuthConfig;
const resolver = { make: (key: unknown) => (key === AuthConfig ? app : undefined) } as unknown as Resolver;

const settingsOf = (guard: unknown, given: Resolver = resolver) => (guard as Guard).settings(given);

describe('the settings of a guard', () => {
  it("are the app's where the guard says nothing", () => {
    expect(settingsOf(defineGuard('office', { users: Users, tablePrefix: 'office_' }))).toEqual(app);
  });

  it("lay over the app's, the units converted as the environment variables are", () => {
    const guard = defineGuard('office', {
      users: Users,
      tablePrefix: 'office_',
      settings: {
        rememberDays: 0,
        sessionMaxHours: 8,
        passwordTimeoutSeconds: 60,
        loginAttemptsPerMinute: 10,
        accountSignInsPerDay: 20,
        deviceCookieDays: 0,
        resetMinutes: 15,
        resetThrottleSeconds: 0,
      },
    });

    expect(settingsOf(guard)).toEqual({
      ...app,
      rememberDays: 0,
      remember: false,
      sessionMaxSeconds: 8 * 3600,
      passwordTimeoutSeconds: 60,
      loginAttemptsPerMinute: 10,
      accountSignInsPerDay: 20,
      deviceCookieDays: 0,
      resetMinutes: 15,
      resetThrottleSeconds: 0,
    });
    expect(app.rememberDays, "the app's own object is not written to").toBe(30);
  });

  it('may come from a function that reads the container, and are checked when it answers', () => {
    const seen: Resolver[] = [];
    const guard = defineGuard('office', {
      users: Users,
      tablePrefix: 'office_',
      settings: (given) => {
        seen.push(given);

        return { rememberDays: 3 };
      },
    });

    expect(settingsOf(guard).rememberDays).toBe(3);
    expect(seen).toEqual([resolver]);
    const bad = defineGuard('office', { users: Users, tablePrefix: 'office_', settings: () => ({ accountSignInsPerDay: 9 }) });

    expect(() => settingsOf(bad)).toThrow(/\[marmeon:A8\].*accountSignInsPerDay/);
    const notAnObject = defineGuard('office', { users: Users, tablePrefix: 'office_', settings: (() => 7) as never });

    expect(() => settingsOf(notAnObject)).toThrow(/\[marmeon:A8\]/);
  });

  it.each([
    ['rememberDays', -1],
    ['rememberDays', 31],
    ['sessionMaxHours', 0],
    ['sessionMaxHours', 721],
    ['passwordTimeoutSeconds', 0],
    ['loginAttemptsPerMinute', 61],
    ['accountSignInsPerDay', 100_001],
    ['deviceCookieDays', 366],
    ['resetMinutes', 1441],
    ['resetThrottleSeconds', -1],
    ['rememberDays', '3'],
    ['rememberDays', Number.NaN],
    ['rememberDays', Infinity],
  ])('refuse %s of %s', (key, value) => {
    expect(() => defineGuard('office', { users: Users, tablePrefix: 'office_', settings: { [key]: value } as never })).toThrow(
      /\[marmeon:A8\]/,
    );
  });
});

describe("a guard's tokens", () => {
  it('are its own: two guards never share a key, and neither is a key of the app', () => {
    const a = defineGuard('first', { users: Users, tablePrefix: 'first_' });
    const b = defineGuard('second', { users: Users, tablePrefix: 'second_' });

    expect(new Set([a.Auth, a.AccountSessions, a.PasswordBroker, b.Auth, b.AccountSessions, b.PasswordBroker]).size).toBe(6);
    expect(a.name).toBe('first');
    expect(a.tablePrefix).toBe('first_');
  });
});

describe('the guard registry', () => {
  it('is made once per container, by whoever asks first', () => {
    const container = new Container();

    expect(hasPackageGuards(container)).toBe(false);
    expect(guardRegistry(container)).toBe(guardRegistry(container));
    expect(container.make(GuardRegistry)).toBe(guardRegistry(container));
    expect(hasPackageGuards(container)).toBe(false);
    defineGuard('office', { users: Users, tablePrefix: 'office_' }).register(container);
    expect(hasPackageGuards(container)).toBe(true);
  });

  it('refuses a new guard once the auth provider booted, and still takes one registered before as a no-op', () => {
    const registry = new GuardRegistry();
    const before = defineGuard('before', { users: Users, tablePrefix: 'before_' }) as unknown as Guard;

    registry.add(before);
    registry.markBooted();
    registry.add(before);
    expect(() => registry.add(defineGuard('after', { users: Users, tablePrefix: 'after_' }) as unknown as Guard)).toThrow(
      /\[marmeon:A8\] The guard 'after' is registered after the auth provider has booted/,
    );
    expect(registry.all()).toEqual([before]);
  });

  it("binds the guard's services under its tokens and leaves the app's keys alone", () => {
    const container = new Container();
    const guard = defineGuard('office', { users: Users, tablePrefix: 'office_' });

    guard.register(container);
    for (const key of [guard.Auth, guard.AccountSessions, guard.PasswordBroker]) expect(container.has(key)).toBe(true);
    expect(container.has(AuthConfig)).toBe(false);
  });
});

describe("a guard's Settings", () => {
  const appSettings = {
    ...app,
    appName: 'Shop',
    tokenPrefix: 'mar_',
    privateRegistration: false,
    twoFactorIssuer: undefined,
  } as unknown as AuthConfig;
  const NAMES = [
    'accountSignInsPerDay',
    'deviceCookieDays',
    'loginAttemptsPerMinute',
    'passwordTimeoutSeconds',
    'rememberDays',
    'resetMinutes',
    'resetThrottleSeconds',
    'sessionMaxHours',
    'twoFactorIssuer',
  ];
  const registered = (settings?: GuardSettings | ((resolver: Resolver) => GuardSettings), config: AuthConfig = appSettings) => {
    const guard = defineGuard('office', {
      users: Users,
      tablePrefix: 'office_',
      ...(settings === undefined ? {} : { settings }),
    });
    const container = new Container();

    container.instance(AuthConfig, config);
    guard.register(container);

    return { guard, container };
  };

  it("is the guard's value over the app's", () => {
    const { guard, container } = registered({ resetMinutes: 15, sessionMaxHours: 8 });

    expect(container.make(guard.Settings)).toEqual({
      rememberDays: 30,
      sessionMaxHours: 8,
      passwordTimeoutSeconds: 900,
      loginAttemptsPerMinute: 5,
      accountSignInsPerDay: 100,
      deviceCookieDays: 90,
      resetMinutes: 15,
      resetThrottleSeconds: 60,
      twoFactorIssuer: 'Shop',
    });
    expect(container.make(AuthConfig).resetMinutes).toBe(60);
  });

  it("is the app's value where the guard sets none", () => {
    const { guard, container } = registered();

    expect(container.make(guard.Settings)).toMatchObject({ resetMinutes: 60, sessionMaxHours: 24 });
  });

  it("has exactly the keys of a guard's settings", () => {
    const { guard, container } = registered({ resetMinutes: 15 });

    expect(Object.keys(container.make(guard.Settings)).sort()).toEqual(NAMES);
  });

  it('is frozen, so assigning to it throws', () => {
    const { guard, container } = registered();
    const settings = container.make(guard.Settings);

    expect(Object.isFrozen(settings)).toBe(true);
    expect(() => {
      (settings as { loginAttemptsPerMinute: number }).loginAttemptsPerMinute = 60;
    }).toThrow(TypeError);
  });

  it("keeps two guards' settings apart in one container", () => {
    const office = registered({ resetMinutes: 15 });
    const shop = defineGuard('shop', { users: Users, tablePrefix: 'shop_', settings: { resetMinutes: 30 } });

    shop.register(office.container);
    expect(office.container.make(office.guard.Settings).resetMinutes).toBe(15);
    expect(office.container.make(shop.Settings).resetMinutes).toBe(30);
    expect(office.container.make(AuthConfig).resetMinutes).toBe(60);
  });

  it("reads the value the guard's services use, computing it once", () => {
    let calls = 0;
    const { guard, container } = registered(() => {
      calls += 1;

      return { resetMinutes: 20 };
    });

    expect(container.make((guard as unknown as Guard).tokens.settings).resetMinutes).toBe(20);
    expect(container.make(guard.Settings).resetMinutes).toBe(20);
    expect(container.make(guard.Settings).resetMinutes).toBe(20);
    expect(container.createScope().make(guard.Settings).resetMinutes).toBe(20);
    expect(calls).toBe(1);
  });

  it('takes the issuer an authenticator app shows', () => {
    const own = registered({ twoFactorIssuer: 'Back Office' });
    const app = registered();
    const neither = registered(undefined, { ...appSettings, appName: undefined } as unknown as AuthConfig);

    expect(own.container.make(own.guard.Settings).twoFactorIssuer).toBe('Back Office');
    expect(app.container.make(app.guard.Settings).twoFactorIssuer).toBe('Shop');
    expect(neither.container.make(neither.guard.Settings).twoFactorIssuer).toBeUndefined();
    const blankApp = registered(undefined, { ...appSettings, appName: '   ' } as unknown as AuthConfig);

    expect(blankApp.container.make(blankApp.guard.Settings).twoFactorIssuer).toBeUndefined();
  });

  it('is refused before the guard is registered', () => {
    const guard = defineGuard('office', { users: Users, tablePrefix: 'office_' });
    const container = new Container();

    container.instance(AuthConfig, appSettings);
    expect(() => container.make(guard.Settings)).toThrow(/\[marmeon:K1\]/);
  });

  it("never falls back to the app's value", () => {
    const { guard, container } = registered(() => ({ resetMinutes: 5000 }));

    expect(() => container.make(guard.Settings)).toThrow(/\[marmeon:A8\].*resetMinutes/);
  });
});

describe('the access tokens of a guard', () => {
  const wide = (value: unknown) => ({ users: Users, tablePrefix: 'office_', accessTokens: value }) as never;

  it('is refused unless it is true or false (error A8)', () => {
    expect(() => defineGuard('office', wide('yes'))).toThrow(/\[marmeon:A8\].*accessTokens is true or false/);
    expect(() => defineGuard('office', wide(1))).toThrow(/\[marmeon:A8\]/);
    expect(() => defineGuard('office', wide(null))).toThrow(/\[marmeon:A8\]/);
  });

  it('is off without the option: no table, and the store is not bound (error K1)', () => {
    const guard = defineGuard('office', { users: Users, tablePrefix: 'office_' }) as unknown as Guard;
    const off = defineGuard('office', { users: Users, tablePrefix: 'office_', accessTokens: false }) as unknown as Guard;

    for (const each of [guard, off]) {
      const container = new Container();

      expect(each.tables.accessTokens).toBeUndefined();
      container.instance(AuthConfig, app);
      each.register(container);
      expect(() => container.make(each.AccessTokens)).toThrow(/\[marmeon:K1\]/);
    }
  });

  it("is on with the option: the table carries the guard's prefix and the store is bound", () => {
    const guard = defineGuard('office', { users: Users, tablePrefix: 'office_', accessTokens: true }) as unknown as Guard;

    expect(guard.tables.accessTokens).toBe('office_personal_access_tokens');
    expect(guard.tables.passwordResets).toBe('office_password_reset_tokens');
    expect(guard.AccessTokens).not.toBe(
      (defineGuard('other', { users: Users, tablePrefix: 'other_', accessTokens: true }) as unknown as Guard).AccessTokens,
    );
  });
});
