// What `rateLimited()`, `skipIf()` and `skipUnless()` accept — checked by `tsc` (typecheck), never run.
import { Limit } from '@marmeon/cache';
import * as v from 'valibot';
import { rateLimited, skipIf, skipUnless } from './index.ts';

class Mail {
  static readonly job = 'test.mail';
  static readonly schema = v.object({ userId: v.number(), muted: v.boolean() });
  static readonly middleware = [
    rateLimited<typeof Mail>((payload) => Limit.perMinute(5).by(String(payload.userId))),
    rateLimited<typeof Mail>(async (payload) => [Limit.perMinute(5).by(String(payload.userId)), Limit.perHour(20)]),
    rateLimited(Limit.perMinute(10)),
    rateLimited([Limit.perSecond(1), Limit.perDay(100)]),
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
