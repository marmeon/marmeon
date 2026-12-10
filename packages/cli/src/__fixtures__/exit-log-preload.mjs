// Preloaded by the tests (NODE_OPTIONS=--import): every call of `process.exit` in this process appends a line to EXIT_LOG, then
// ends the process as usual — a test sees whether a command ended by itself instead.
import { appendFileSync } from 'node:fs';

const exit = process.exit;

process.exit = (code) => {
  appendFileSync(process.env.EXIT_LOG, `${process.pid} ${code ?? ''}\n`);

  return exit.call(process, code);
};
