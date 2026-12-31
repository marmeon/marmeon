import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

const INDEX = new URL('./index.ts', import.meta.url).href;

// No listener in the child: Node's default ends the process on a rejection nobody handled.
// `outcome` is what the child prints of the error: only its name where the message quotes the input.
function validateInChild(schema: string, value: unknown, outcome: string) {
  const script = `
    const { rules: r } = await import(${JSON.stringify(INDEX)});
    const lost = (value) => Promise.resolve().then(() => JSON.parse(value));
    const schema = ${schema};
    try {
      await schema['~standard'].validate(${JSON.stringify(value)});
      console.log('outcome: answered');
    } catch (error) {
      console.log('outcome: ' + ${outcome});
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    console.log('alive');
  `;
  const env = { ...process.env };

  delete env.NODE_OPTIONS;

  return spawnSync(process.execPath, ['--conditions=@marmeon/source', '--input-type=module', '--eval', script], {
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

describe('a process that runs rules', () => {
  const whole = "error.name + ': ' + error.message";

  it.each<[string, string, unknown, string, string]>([
    [
      'a rejecting transform() beside a failing field',
      'r.object({ a: r.string().transform((v) => lost(v)), b: r.string().min(9) })',
      { a: 'the-input', b: 'x' },
      whole,
      'TypeError: A .transform() function returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.',
    ],
    [
      'a rejecting custom() that is not async',
      'r.string().custom((v) => lost(v))',
      'the-input',
      whole,
      'TypeError: A .custom() check returned a Promise — write it as an async function (async (value) => …), then the rule validates asynchronously.',
    ],
    [
      'a .when() field that rejects beside one that throws',
      `r.object({ k: r.string() }).when(() => true, {
        a: r.string().custom(async (v) => { await null; JSON.parse(v); }),
        b: r.string().custom((v) => { JSON.parse(v); }),
      })`,
      { k: 'x', a: 'the-input', b: 'the-input' },
      'error.name',
      'SyntaxError',
    ],
  ])('stays alive after %s', (_name, schema, value, outcome, printed) => {
    const child = validateInChild(schema, value, outcome);

    expect(child.stderr).not.toContain('the-input');
    expect(child.stdout.trim().split('\n')).toEqual([`outcome: ${printed}`, 'alive']);
    expect(child.status).toBe(0);
  });
});
