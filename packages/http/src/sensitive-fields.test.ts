import { readFileSync } from 'node:fs';
import { Redactor } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { isPasswordField, isSensitiveField } from './sensitive-fields.ts';

describe('isSensitiveField', () => {
  it('writes no modifier group in its regular expressions: older browsers refuse a module that has one', () => {
    expect(readFileSync(new URL('./sensitive-fields.ts', import.meta.url), 'utf8')).not.toMatch(/\(\?[-ims]+:/);
  });

  it.each([
    'password',
    'userOtp',
    'user_totp',
    'otpCode',
    'smsCode',
    'api_key',
    'session-id',
    'code',
    'payment.userTotp',
    'items[0].secret',
    'authCode',
    'AUTH',
  ])('%s is sensitive', (field) => {
    expect(isSensitiveField(field)).toBe(true);
  });

  it.each(['footprint', 'rootPath', 'zip_code', 'promoCode', 'name', 'email', 'notebook', 'items[0].title'])(
    '%s is not',
    (field) => {
      expect(isSensitiveField(field)).toBe(false);
    },
  );

  it.each(['links[0][url]', 'user[zip_code]', 'a[api][key]'])('%s, a well-formed name, is not', (field) => {
    expect(isSensitiveField(field)).toBe(false);
  });

  it('tells a camel-case boundary by its capital: only a lower-case letter before it counts', () => {
    expect(isSensitiveField('xOtp')).toBe(true);
    expect(isSensitiveField('xTotp')).toBe(true);
    expect(isSensitiveField('1Otp')).toBe(false);
  });

  it('knows the acronym in capitals after a lower-case letter: userOTP, userTOTP, xOTP', () => {
    for (const field of ['userOTP', 'userTOTP', 'xOTP', 'account.userOTP']) expect(isSensitiveField(field), field).toBe(true);
    for (const field of ['FOOTPRINT', 'ROOTPATH']) expect(isSensitiveField(field), field).toBe(false);
  });
});

describe('a name whose brackets cut a term', () => {
  it('is sensitive, and a password stays one', () => {
    expect(isSensitiveField('x[pa]ss]y')).toBe(true);
    expect(isPasswordField('user[pass]]word')).toBe(true);
  });
});

describe('isPasswordField', () => {
  it('is a password, whatever its case', () => {
    expect(isPasswordField('Password')).toBe(true);
    expect(isPasswordField('pass')).toBe(true);
    expect(isPasswordField('passage')).toBe(false);
  });
});

describe('the form rules and the log redactor', () => {
  const redactor = new Redactor();
  const both = (name: string): [form: boolean, log: boolean] => [isSensitiveField(name), redactor.isSensitive(name)];

  it.each([
    'password',
    'new_password',
    'passcode',
    'token',
    'api_token',
    'secret',
    'client_secret',
    'api_key',
    'apiKey',
    'signature',
    'session-id',
    'userOtp',
    'otpCode',
    'smsCode',
    'code',
    'auth',
    'cvv',
    'card_number',
    'user[api]_key',
    'user[session]_id',
    'x[sms]_code',
    'x[p]assword',
    'api[]_key',
    'user[api]]_key',
    'user[[api]]_key',
    'api]_key',
    'x[o]tp',
    'x[c]ode',
    'user[code]',
    'user[code]x',
    'code[]',
    'code[0]',
    'user[otp]',
    'user[auth]',
    'a[sms][code]',
    'user[password]',
  ])('both hide %s', (name) => {
    expect(both(name)).toEqual([true, true]);
  });

  it.each([
    'name',
    'email',
    'zip_code',
    'footprint',
    'a[api][key]',
    'a[session][id]',
    'user[zip_code]',
    'user[zip]_code',
    'user[status]_code',
    'links[0][url]',
    'items[0][title]',
    'user[footprint]',
    'user[foo]tprint',
    'address[state]',
    'user[author]',
    'tags[]',
    'a[b][]',
    'api[_key',
    'user[api[x]]_key',
  ])('both keep %s', (name) => {
    expect(both(name)).toEqual([false, false]);
  });

  it.each([
    ['passport', false, true, 'a log hides too much rather than too little; a form keeps what was typed'],
    ['authorization', false, true, 'a header, not a form field'],
    ['cookie_consent', false, true, 'a cookie is a header in a log; a form field of that name is a checkbox'],
    ['remember_me', false, true, 'the remember cookie in a log, a checkbox in a form'],
    ['x-auth', false, true, 'a header, not a form field'],
    ['app_previous_keys', false, true, 'a setting of the server, not a form field'],
    ['card_holder', true, false, 'payment details are not kept in input; in a log the number is what matters'],
    ['iban', true, false, 'as above; an app adds it to the redactor'],
    ['codes', true, false, 'recovery codes typed into a form; in a log the word is ordinary'],
    ['user.code', true, false, "the redactor is given one level's name, not a path"],
    ['x[co]de]y', true, false, 'the form rules also read every `[…]` as a step; no field is written like that'],
    ['x[au]th]y', true, false, 'as above'],
  ])('differ on purpose: %s', (name, form, log) => {
    expect(both(name)).toEqual([form, log]);
  });

  it.each([
    ['userOTP', true, false],
    ['backup_code', true, false],
    ['security_code', true, false],
    ['twoFactorCode', false, true],
    ['two-factor-code', false, true],
    ['passwd', false, true],
  ])('do not agree yet: %s', (name, form, log) => {
    expect(both(name)).toEqual([form, log]);
  });
});
