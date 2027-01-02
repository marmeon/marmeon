import { describe, expect, it } from 'vitest';
import { Redactor, redactText } from './redact.ts';

// Wall-clock tests run alone and last (the `timing` project), so no other test competes for the CPU. Each input is long enough
// that a pattern which backtracks quadratically (n² steps, at least a few ns each) needs seconds to minutes — more than 20 times
// the bound — while the linear scan takes a few milliseconds.
describe('the time of masking hostile input', () => {
  it('takes linear time for a long text without an @', () => {
    // 100 000 / 96 000 / 100 000 characters: n² is 10¹⁰ steps, seconds against the bound of 50 ms.
    for (const text of [`postgres://u:${'x'.repeat(100_000)}`, 'a://b:'.repeat(16_000), `http://h:80/${'/a:b'.repeat(25_000)}`]) {
      const started = performance.now();

      redactText(text);
      expect(performance.now() - started).toBeLessThan(50);
    }
  });

  it('runs in linear time on hostile input', () => {
    // 100 000 to 200 000 characters: n² is at least 10¹⁰ steps, seconds against the bound of 200 ms.
    for (const input of [
      'a-'.repeat(50_000),
      `eyJ${'a'.repeat(100_000)}`,
      `eyJ${'a.'.repeat(50_000)}`,
      'ghp_'.repeat(25_000),
      'eyJ'.repeat(30_000),
      `${'a'.repeat(100_000)}!`,
      `${'Ab1-'.repeat(25_000)}`,
    ]) {
      const start = performance.now();

      redactText(input);
      expect(performance.now() - start, input.slice(0, 20)).toBeLessThan(200);
    }
  });

  it('masks in time that does not grow with the square of the input — a long word, a long header', () => {
    // 150 000 to 200 000 characters: n² is at least 2·10¹⁰ steps, seconds against the bound of 100 ms.
    const inputs = [
      `${'a'.repeat(200_000)}:/x://y`,
      `${'my_password'.repeat(18_000)}`,
      `${'pass'.repeat(50_000)}=x`,
      `${'otp'.repeat(60_000)}`,
      `${'recovery'.repeat(25_000)} x`,
      '?state='.repeat(30_000),
      `?state=${'&state='.repeat(30_000)}`,
      '#code='.repeat(40_000),
      ';state='.repeat(40_000),
      '&amp;state='.repeat(25_000),
      `?state=${'a,'.repeat(100_000)}`,
      `${'-----BEGIN PRIVATE KEY-----'.repeat(7_000)}`,
    ];

    for (const input of inputs) {
      const started = performance.now();

      new Redactor().text(input);
      new Redactor().log({ agent: input });
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  it('finds names with brackets in linear time', () => {
    // 100 000 to 300 000 characters: n² is at least 10¹⁰ steps, seconds against the bound of 200 ms.
    const redactor = new Redactor({ keys: ['pin'] });
    const inputs = [
      'a['.repeat(50_000),
      '['.repeat(100_000),
      '%5B'.repeat(40_000),
      'a[x]= '.repeat(20_000),
      'a[token]="'.repeat(12_000),
      '&a[token]=x)'.repeat(10_000),
      '?a[token'.repeat(15_000),
      `[${'a.'.repeat(50_000)}`,
      `a[token]${' '.repeat(200_000)}`,
      `${'[a]'.repeat(40_000)}=`,
      `${'['.repeat(100_000)}=`,
      `${'[redacted]['.repeat(10_000)}=`,
      `${']['.repeat(50_000)}a=`,
      '[a]x[b]= '.repeat(12_000),
      '[[a]: '.repeat(20_000),
      'ü$['.repeat(40_000),
    ];

    for (const input of inputs) {
      const started = performance.now();

      redactor.text(input);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(200);
    }

    const started = performance.now();

    redactor.isSensitive('['.repeat(200_000));
    expect(performance.now() - started).toBeLessThan(200);
  });

  it('masks a query value full of brackets in linear time — the closers look back to the previous bracket or whitespace only', () => {
    // 100 000 to 400 000 characters: a lookbehind that read back to the start of the run from every `)` or `>` would take n² steps.
    const inputs = [
      `?password=${')'.repeat(200_000)}`,
      `?password=${'a)'.repeat(100_000)}`,
      `(https://h/?token=${'a)'.repeat(100_000)}`,
      `(https://h/?token=${'(https://x)'.repeat(30_000)}`,
      `<https://h/?token=${'a>'.repeat(100_000)}`,
      `?password=${'<a>'.repeat(60_000)}`,
      `?code=${')'.repeat(200_000)}`,
      `?password=${'<'.repeat(200_000)}`,
      `?password=${'='.repeat(100_000)})`,
      `password=${')'.repeat(200_000)}`,
      '?token=x)&'.repeat(40_000),
      '&amp;token=</a>'.repeat(20_000),
    ];

    for (const input of inputs) {
      const started = performance.now();

      new Redactor({ keys: ['pin'] }).text(input);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(100);
    }
  });

  it('masks values in quotes in time that does not grow with the square of the input — an unterminated value, many keys', () => {
    // 200 000 to 390 000 characters: a quoted value that is searched for its closing quote from every key would take seconds.
    const redactor = new Redactor({ keys: ['iban'] });
    const inputs = [
      '"iban":"'.repeat(30_000),
      `password: "${'a'.repeat(200_000)}`,
      `iban: '${'a '.repeat(100_000)}`,
      '"password=\'a '.repeat(30_000),
      'iban: "'.repeat(30_000),
      `{"iban":"${'\\"'.repeat(100_000)}`,
      `password: "${'\\'.repeat(100_001)}x`,
      'password=$1'.repeat(30_000),
      'x-auth: ?'.repeat(30_000),
      '.iban='.repeat(40_000),
      '{"e":"{\\"iban\\":\\"'.repeat(20_000),
      `{"e":"{\\"iban\\":\\"${'a \\\\\\"'.repeat(50_000)}`,
      // Both escape kinds of a JSON string inside a JSON string: one that could be read two ways would backtrack exponentially.
      `{"e":"{\\"iban\\":\\"${'\\'.repeat(200_001)}x`,
      `{"e":"{\\"iban\\":\\"${'\\u00e9'.repeat(40_000)}`,
    ];

    for (const input of inputs) {
      const started = performance.now();

      redactor.text(input);
      redactText(input);
      expect(performance.now() - started, input.slice(0, 20)).toBeLessThan(100);
    }
  });
});
