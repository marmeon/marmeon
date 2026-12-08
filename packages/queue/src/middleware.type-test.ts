// What `rateLimited()`, `throttleExceptions()`, `skipIf()` and `skipUnless()` accept — checked by `tsc` (typecheck), never run.
import { Limit } from '@marmeon/cache';
import * as v from 'valibot';
import { rateLimited, skipIf, skipUnless, throttleExceptions } from './index.ts';

class Mail {
  static readonly job = 'test.mail';
  static readonly schema = v.object({ userId: v.number(), muted: v.boolean() });
  static readonly middleware = [
    rateLimited<typeof Mail>((payload) => Limit.perMinute(5).by(String(payload.userId))),
    rateLimited<typeof Mail>(async (payload) => [Limit.perMinute(5).by(String(payload.userId)), Limit.perHour(20)]),
    rateLimited(Limit.perMinute(10)),
    rateLimited([Limit.perSecond(1), Limit.perDay(100)]),
    throttleExceptions({ allow: 5, decay: 60 }),
    throttleExceptions<typeof Mail>({
      allow: 3,
      decay: { minutes: 10 },
      by: (payload) => String(payload.userId),
      when: (error) => !(error instanceof RangeError),
    }),
    throttleExceptions({ allow: 1, decay: 60, by: 'smtp' }),
    skipIf<typeof Mail>((payload) => payload.muted),
    skipUnless<typeof Mail>(async (payload) => payload.userId > 0),
  ];

  handle(): void {}
}
void Mail;

// The callback gets the payload type: a field the schema does not have is an error.
// @ts-expect-error `nope` is not in the payload
rateLimited<typeof Mail>((payload) => Limit.perMinute(5).by(payload.nope));
// @ts-expect-error `userId` is a number, not a string
rateLimited<typeof Mail>((payload) => Limit.perMinute(5).by(payload.userId));
// @ts-expect-error `nope` is not in the payload
skipIf<typeof Mail>((payload) => payload.nope);

// A limit is a `Limit`: a bare number or an object without by() is refused here; a look-alike object fails at run time.
// @ts-expect-error a number is no limit
rateLimited(5);
// @ts-expect-error an object with only the fields of a Limit (no by()) is no limit
rateLimited({ maxAttempts: 5, decaySeconds: 60, key: '' });
// @ts-expect-error a condition is a function, not a text
skipIf('yes');
// @ts-expect-error a condition is a function, not a boolean
skipIf(true);
// @ts-expect-error `nope` is not in the payload
skipUnless<typeof Mail>((payload) => payload.nope);
// @ts-expect-error a condition returns a boolean, not a number
skipIf<typeof Mail>((payload) => payload.userId);
// @ts-expect-error a condition returns a boolean, not a text
skipUnless<typeof Mail>(async () => 'yes');
// @ts-expect-error a limit function that may return nothing
rateLimited<typeof Mail>((payload) => (payload.muted ? undefined : Limit.perMinute(5)));

// `by` gets the payload type: a field the schema does not have is an error, and so is a result that is no text.
// @ts-expect-error `nope` is not in the payload
throttleExceptions<typeof Mail>({ allow: 1, decay: 60, by: (payload) => payload.nope });
// @ts-expect-error `userId` is a number, not a text
throttleExceptions<typeof Mail>({ allow: 1, decay: 60, by: (payload) => payload.userId });
// @ts-expect-error `allow` is a number
throttleExceptions({ allow: '5', decay: 60 });
// @ts-expect-error `allow` is required
throttleExceptions({ decay: 60 });
// @ts-expect-error `decay` is required
throttleExceptions({ allow: 5 });
// @ts-expect-error `decay` is a number of seconds or a duration, not a text
throttleExceptions({ allow: 5, decay: '1m' });
// @ts-expect-error `when` takes the error and answers a boolean
throttleExceptions({ allow: 5, decay: 60, when: (error) => error.message });
// @ts-expect-error an option that does not exist
throttleExceptions({ allow: 5, decay: 60, after: 3 });
// @ts-expect-error the options are an object
throttleExceptions(5);
// @ts-expect-error a by function returns a text, not a promise
throttleExceptions<typeof Mail>({ allow: 1, decay: 60, by: async (payload) => String(payload.userId) });
