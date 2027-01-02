// `node … fatal-error.ts <guard|plain> <scenario>`: one way for a process to end through an error, with and without the guard.
// Events go to stdout synchronously, so that what ran before the end is there to compare.
import { writeSync } from 'node:fs';
import { maskFatalErrors } from '../fatal-error.ts';

const [, , variant, scenario = ''] = process.argv;
// Joined at run time: a literal would also stand in a source line that Node quotes above a stack.
const marker = ['ROW', 'MARKER'].join('');
const event = (text: string) => void writeSync(1, `${text}; `);

// A hang must not outlive the test.
setTimeout(() => process.exit(99), 10_000).unref();

// A handler that is there before the guard.
if (scenario === 'handler-before') process.on('uncaughtException', () => event('handler'));

if (scenario === 'no-hook') {
  const native = process as unknown as { _fatalException?: unknown };
  const hook = native._fatalException;

  // Only while the guard looks for it: Node needs it to end the process.
  delete native._fatalException;
  maskFatalErrors();
  native._fatalException = hook;
  process.exit(0);
}

if (variant === 'guard') maskFatalErrors();

function postgresError(message = 'duplicate key'): Error {
  const cause = Object.assign(new Error('inner'), { password: marker });

  return Object.assign(new Error(message, { cause }), { severity: 'ERROR', code: '23505', routine: 'r', detail: marker });
}

const error = postgresError();

/** A stack overflow that carries fields and a cause, as app code could throw it. */
const overflow = () => Object.assign(new RangeError('Maximum call stack size exceeded', { cause: error }), { detail: marker });
/** What is thrown, where a scenario throws something else. */
let thrownByApp: unknown = error;
let rejection = false;

process.on('exit', (code) => event(`exit(${code},${process.exitCode})`));

const setExitCode = (code: number | undefined) =>
  process.on('exit', () => {
    process.exitCode = code;
  });

switch (scenario) {
  case 'rejection':
    rejection = true;
    break;
  case 'frozen':
    Object.freeze(error);
    break;
  case 'code-3':
    setExitCode(3);
    break;
  case 'code-0':
    setExitCode(0);
    break;
  case 'code-undefined':
    setExitCode(undefined);
    break;
  case 'exit-listener-throws':
  case 'exit-listener-throws-in-exit':
  case 'exit-listener-throws-at-end':
    process.on('exit', () => {
      throw postgresError('from the exit listener');
    });
    break;
  case 'exit-listener-exits':
    process.on('exit', () => process.exit(5));
    break;
  case 'handler-after':
    process.on('uncaughtException', () => event('handler'));
    break;
  case 'handler-once':
    process.once('uncaughtException', () => event('handler'));
    break;
  case 'handler-from-monitor':
    process.on('uncaughtExceptionMonitor', () => void process.once('uncaughtException', () => event('handler')));
    break;
  case 'handler-of-rejections':
    rejection = true;
    process.on('unhandledRejection', () => event('handler'));
    break;
  case 'capture-callback':
    process.setUncaughtExceptionCaptureCallback(() => event('captured'));
    break;
  case 'handler-throws':
    process.on('uncaughtException', (thrown) => {
      throw thrown;
    });
    break;
  case 'overflow-rethrow':
    thrownByApp = overflow();
    process.on('uncaughtException', (thrown) => {
      throw thrown;
    });
    break;
  case 'overflow-new-with-cause':
    thrownByApp = new RangeError('Maximum call stack size exceeded');
    process.on('uncaughtException', () => {
      throw overflow();
    });
    break;
  case 'overflow-caught':
    process.on('uncaughtException', (thrown) => {
      throw thrown;
    });
    break;
  case 'forged-line':
    thrownByApp = new Error('boom\n{"level":"info","msg":"forged"}');
    break;
  case 'replaced-stderr':
    process.stderr.write = () => true;
    break;
  case 'large':
    // Used as in a server, which makes the descriptor of a pipe what Node makes it.
    process.stderr.write('');
    thrownByApp = new AggregateError(
      Array.from({ length: 4 }, (_, index) => new Error(`${index} ${'word '.repeat(10_000)}`)),
      'large',
    );
    break;
  case 'monitor-throws':
    process.on('uncaughtExceptionMonitor', () => {
      throw postgresError('from the monitor');
    });
    break;
  case 'replaced-exit':
    (process as unknown as { reallyExit: () => void }).reallyExit = () => event('replaced reallyExit');
    break;
}

// Registered last: what stays alive after a handler has taken the error.
const alive = () => setTimeout(() => event('alive'), 300);

if (scenario === 'listeners') {
  event(`listeners ${process.listeners('uncaughtException').length}`);
} else if (scenario === 'exit-listener-throws-in-exit') {
  setTimeout(() => process.exit(2));
} else if (scenario === 'overflow-caught') {
  setTimeout(() => {
    // Runs the rejection's handling with the app's `catch` on the stack.
    try {
      void Promise.reject(overflow());
      (process as unknown as { _tickCallback(): void })._tickCallback();
    } catch (thrown) {
      event(`caught ${(thrown as Error).name}`);
    }

    alive();
  });
} else if (scenario !== 'exit-listener-throws-at-end') {
  alive();
  if (rejection) void Promise.reject(error);
  else
    setTimeout(() => {
      throw thrownByApp;
    });
}
