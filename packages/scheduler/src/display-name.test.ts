import { Redactor } from '@marmeon/core';
import { describe, expect, it } from 'vitest';
import { displayCommand, displayNameOf, displaySummaryOf } from './display-name.ts';
import type { TaskDefinition } from './task.ts';

const definition = (parts: Partial<TaskDefinition>): TaskDefinition => parts as TaskDefinition;
// Joined at run time: a scanner must not take it for a key.
const BEGIN = ['-----', 'BEGIN'].join('');
const show = (args: string[], redactor = new Redactor()) => displayCommand('import', args, redactor);

describe('displayCommand', () => {
  it.each<[string[], string]>([
    [['--password=p4ss,w0rd'], '--password=[redacted]'],
    [['--password=correct horse'], '--password=[redacted]'],
    [['--token', 'abc'], '--token [redacted]'],
    [['--token', '--force', 'x'], '--token [redacted] x'],
    [['--token', '--password', 'abc'], '--token [redacted] [redacted]'],
    [['--token', '--', 'abc'], '--token [redacted] [redacted]'],
    [['--token', '=', 'abc'], '--token [redacted] [redacted]'],
    [['--token', 'Bearer', 'abc'], '--token [redacted] [redacted]'],
    [['--token', '', 'abc'], '--token [redacted] [redacted]'],
    [['--no-password', 'users'], '--no-password [redacted]'],
    [['PASSWORD=a b'], 'PASSWORD=[redacted]'],
    [['--header', 'Authorization: Bearer x y'], '--header Authorization: [redacted]'],
    [['--header=Authorization: Bearer x y'], '--header=Authorization: [redacted]'],
    [['--password=', 'x'], '--password= [redacted]'],
    [['--password="a', 'b"', '--force'], '--password=[redacted]'],
    [['--token'], '--token'],
    [['--force', 'x'], '--force x'],
    [['token', 'abc'], 'token abc'],
    [['--', 'x'], '-- x'],
    [['--', '--token', 'abc'], '-- --token [redacted]'],
    [['-p', 'abc'], '-p abc'],
    [['-pabc'], '-pabc'],
    [['--url', 'postgres://u:p@h/db'], '--url postgres://u:***@h/db'],
    [['--token', '"a', 'b"'], '--token [redacted]'],
    [['--token', 'abc --password=', 'x'], '--token [redacted] [redacted]'],
    [['--token', 'abc --password', 'x'], '--token [redacted] [redacted]'],
    [['--token', 'x Bearer', 'abc'], '--token [redacted] [redacted]'],
    [['--password="\\""', 'abc'], '--password=[redacted]'],
    [['--password=""password": "', 'abc'], '--password=[redacted]'],
    [['--password=a\\""', 'x'], '--password=[redacted]'],
    [[`--private-key=${BEGIN} PRIVATE KEY-----`, 'S3CRET'], '--private-key=[redacted]'],
    [['--private-key', BEGIN, 'PRIVATE', 'KEY-----', 'S3CRET'], '--private-key [redacted]'],
    [['--token', `x ${'a'.repeat(63)}_token=`, 'S3CRET'], '--token [redacted] [redacted]'],
    [[`--password${BEGIN}`, '', ' PRIVATE KEY-----', 'S3CRET'], `--password${BEGIN} [redacted]`],
    [['--user[password]', 'hunter2'], '--user[password] [redacted]'],
    [['user[password]=correct horse'], 'user[password]=[redacted]'],
    [['--user[api]_key=x'], '--user[api]_key=[redacted]'],
    [['--items[0]', 'x'], '--items[0] x'],
    [['--user[zip_code]', '123'], '--user[zip_code] 123'],
    [['--token', 'x user[api]_key=', 'hunter2'], '--token [redacted] [redacted]'],
    [['--token', 'x user[password]=', 'hunter2'], '--token [redacted] [redacted]'],
  ])('shows %j as %s', (args, shown) => {
    expect(show(args)).toBe(`import ${shown}`);
  });

  it.each<[string[], string]>([
    [['password:', 'Bearer', 'xyz'], 'password: [redacted] [redacted]'],
    [['--token', '=', 'abc'], '--token [redacted] [redacted]'],
    [['password:', '', 'abc'], 'password: [redacted] [redacted]'],
    [['--password="a', 'b"'], '--password=[redacted]'],
  ])('hides what the redactor hides in the joined text: %j', (args, shown) => {
    expect(show(args)).toBe(`import ${shown}`);
  });

  it('counts the names and patterns an app added', () => {
    const redactor = new Redactor({ keys: ['marmeon_session'], patterns: [/PK-[0-9]{6}/g] });

    expect(show(['--marmeon_session', 'v1'], redactor)).toBe('import --marmeon_session [redacted]');
    expect(show(['--ref', 'PK-123456'], redactor)).toBe('import --ref [redacted]');
  });

  it('lets a masked argument announce a value with a name an app added', () => {
    const redactor = new Redactor({ keys: ['sid'] });

    expect(show(['sid= --password=', 'X'], redactor)).toBe('import sid= [redacted] [redacted]');
    expect(show(['--sid', 'user--sid: ', 'X'], redactor)).toBe('import --sid [redacted] [redacted]');
  });

  it('lets a masked argument announce a value with an added name cut by brackets', () => {
    const redactor = new Redactor({ keys: ['pin'] });

    expect(show(['--token', 'x user[pi]n=', 'S3CRET'], redactor)).toBe('import --token [redacted] [redacted]');
  });

  it('lets a masked argument announce a value with an added name that has brackets', () => {
    const redactor = new Redactor({ keys: ['form[pin]'] });

    expect(show(['--token', 'z form[pin]=', 'S3CRET'], redactor)).not.toContain('S3CRET');
  });

  it('finds an added name that ends in punctuation', () => {
    const redactor = new Redactor({ keys: ['x_key_'] });

    expect(show(['--token', 'x x_key_=', 'S3CRET'], redactor)).toBe('import --token [redacted] [redacted]');
  });

  it('keeps the command word, also one that reads like a sensitive name', () => {
    expect(displayCommand('auth:prune-tokens', [], new Redactor())).toBe('auth:prune-tokens');
    expect(displayCommand(' auth:prune-tokens --token  abc ', [], new Redactor())).toBe('auth:prune-tokens --token [redacted]');
  });

  it('masks a command word that is none', () => {
    expect(displayCommand('--token=abc', [], new Redactor())).toBe('--token=[redacted]');
  });
});

describe('displayNameOf and displaySummaryOf', () => {
  class Locked {
    static readonly job = 'fixture.locked';
    static readonly encrypted = true;
  }

  class Plain {
    static readonly job = 'fixture.plain';
  }

  it('masks a hand-written name whole, as text', () => {
    const task = definition({ kind: 'command', target: 'import', args: [], name: 'auth:nightly' });

    expect(displayNameOf(task, new Redactor())).toBe('auth:[redacted]');
  });

  it('shows the names that come from code as they are', () => {
    expect(displayNameOf(definition({ kind: 'job', target: Locked as never }), new Redactor())).toBe('fixture.locked');
    expect(displayNameOf(definition({ kind: 'call', target: Plain as never }), new Redactor())).toBe('Plain');
  });

  it('never shows the payload of an encrypted job', () => {
    const task = definition({ kind: 'job', target: Locked as never, payload: { link: 'signed-link' } });

    expect(displaySummaryOf(task, new Redactor())).toBe('job fixture.locked [encrypted]');
  });

  it('treats any truthy `encrypted` as encrypted, as the queue does', () => {
    class Loose {
      static readonly job = 'fixture.loose';
      static readonly encrypted = 1;
    }

    const task = definition({ kind: 'job', target: Loose as never, payload: { link: 'signed-link' } });

    expect(displaySummaryOf(task, new Redactor())).toBe('job fixture.loose [encrypted]');
  });

  it('shows the payload of any other job masked, and none when it is empty', () => {
    const redactor = new Redactor();

    expect(displaySummaryOf(definition({ kind: 'job', target: Plain as never, payload: { token: 'abc' } }), redactor)).toBe(
      'job fixture.plain {"token":"[redacted]"}',
    );
    expect(displaySummaryOf(definition({ kind: 'job', target: Plain as never, payload: {} }), redactor)).toBe(
      'job fixture.plain',
    );
  });

  it("shows a command's arguments in the summary as in the name", () => {
    const task = definition({ kind: 'command', target: 'import', args: ['--token', 'abc'] });

    expect(displaySummaryOf(task, new Redactor())).toBe('command import --token [redacted]');
  });
});
