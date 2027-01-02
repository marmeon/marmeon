// `--import` into a real `marmeon` process: once stdout shows a line with CRASH_ON, an error nobody handles comes — a rejection or
// an exception (CRASH) — shaped like a Postgres server error with a cause. With CRASH_IN_WORKER only a cluster worker does.

// Joined at run time: a literal would also stand in a source line that Node quotes above a stack.
export const ROW = ['ROW', 'MARKER'].join('');
export const PASSWORD = ['CAUSE', 'PASSWORD'].join('');
export const PARTNER = ['acme', 'live', '0123'].join('_');
export const OWN = ['OWN', 'VALUE'].join('');

export function crashError() {
  const cause = Object.assign(new Error('inner'), { password: PASSWORD });
  const error = new Error('duplicate key value violates unique constraint "users_email"', { cause });

  error.name = 'error';

  return Object.assign(error, {
    severity: 'ERROR',
    code: '23505',
    detail: `Failing row contains (1, ada, ${ROW}).`,
    routine: '_bt_check_unique',
    table: 'users',
    constraint: 'users_email',
    partner: PARTNER,
    ownname: OWN,
  });
}

const { CRASH, CRASH_ON, CRASH_IN_WORKER, MARMEON_CLUSTER_WORKER } = process.env;

if (CRASH && CRASH_ON && (!CRASH_IN_WORKER || MARMEON_CLUSTER_WORKER === '1')) {
  const write = process.stdout.write;
  let armed = true;

  process.stdout.write = function (chunk, ...rest) {
    if (armed && String(chunk).includes(CRASH_ON)) {
      armed = false;
      setTimeout(() => {
        if (CRASH === 'rejection') void Promise.reject(crashError());
        else throw crashError();
      }, 50);
    }

    return write.call(this, chunk, ...rest);
  };

  // A process that never crashed must not outlive the test.
  setTimeout(() => process.exit(99), 20_000).unref();
}
