// What a job may return and what `queue.result()` gives back — checked by `tsc` (typecheck), never run.
import * as v from 'valibot';
import { Queue, type JobClass, type JobResult } from './index.ts';

declare const queue: Queue;

class ReportJob {
  static readonly job = 'test.report';
  static readonly schema = v.object({ id: v.number() });
  static readonly result = v.object({ url: v.string() });
  static readonly resultFor = { hours: 6 };
  async handle(): Promise<{ url: string }> {
    return { url: 'https://example.com/report' };
  }
}

class TransformingJob {
  static readonly job = 'test.transforming';
  static readonly schema = v.object({});
  static readonly result = v.pipe(
    v.string(),
    v.transform((value) => value.length),
  );

  handle(): string {
    return 'abc';
  }
}

class PlainJob {
  static readonly job = 'test.plain';
  static readonly schema = v.object({});
  async handle(): Promise<void> {}
}

class WrongReturnJob {
  static readonly job = 'test.wrong-return';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  handle(): { url: number } {
    return { url: 1 };
  }
}

class NothingReturnedJob {
  static readonly job = 'test.nothing-returned';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.string() });
  handle(): void {}
}

class UnkeptValueJob {
  static readonly job = 'test.unkept-value';
  static readonly schema = v.object({});
  handle(): string {
    return 'lost';
  }
}

class OptionalJob {
  static readonly job = 'test.optional';
  static readonly schema = v.object({});
  static readonly result = v.object({ url: v.optional(v.string()) });
  handle(): { url?: string } {
    return {};
  }
}

class DateJob {
  static readonly job = 'test.date';
  static readonly schema = v.object({});
  static readonly result = v.date();
  handle(): Date {
    return new Date();
  }
}

class UndefinedJob {
  static readonly job = 'test.undefined';
  static readonly schema = v.object({});
  static readonly result = v.optional(v.string());
  handle(): string | undefined {
    return undefined;
  }
}

/** A schema that takes anything has no input type to check, but the return is still checked. */
class AnySchemaJob {
  static readonly job = 'test.any-schema';
  static readonly schema = v.any();
  static readonly result = v.string();
  handle(): number {
    return 1;
  }
}

class UnknownReturnJob {
  static readonly job = 'test.unknown-return';
  static readonly schema = v.unknown();
  handle(): unknown {
    return 1;
  }
}

class UnknownResultJob {
  static readonly job = 'test.unknown-result';
  static readonly schema = v.unknown();
  static readonly result = v.string();
  async handle(): Promise<unknown> {
    return 'x';
  }
}

class AnyValueJob {
  static readonly job = 'test.any-value';
  static readonly schema = v.any();
  handle(): string {
    return 'lost';
  }
}

class WrongResultJob {
  static readonly job = 'test.wrong-result';
  static readonly schema = v.object({});
  static readonly result = 5;
  handle(): void {}
}

void queue.dispatch(ReportJob, { id: 1 });
void queue.dispatch(TransformingJob, {});
void queue.dispatch(PlainJob, {});
// @ts-expect-error handle() returns a number where static result takes a string
void queue.dispatch(WrongReturnJob, {});
// @ts-expect-error handle() returns nothing where static result takes an object
void queue.dispatch(NothingReturnedJob, {});
// @ts-expect-error handle() returns a value, but the class has no static result
void queue.dispatch(UnkeptValueJob, {});
// @ts-expect-error static result is a Standard Schema, not a number
void queue.dispatch(WrongResultJob, {});
void queue.dispatch(OptionalJob, {});
// The wide type, as the scheduler passes it, has nothing to check.
declare const wide: JobClass;
void queue.dispatch(wide, {} as never);
void queue.bulk([[wide, {} as never]]);
// @ts-expect-error a schema of unknown and a handle() that returns unknown, without a static result
void queue.dispatch(UnknownReturnJob, {});
// @ts-expect-error a schema of unknown and a handle() that returns unknown where static result takes a string
void queue.dispatch(UnknownResultJob, {});
// @ts-expect-error a schema of any and a value returned without a static result
void queue.dispatch(AnyValueJob, {});
// @ts-expect-error handle() returns a number where static result takes a string, though the payload schema is any
void queue.dispatch(AnySchemaJob, {});
// @ts-expect-error a Date is no JSON
void queue.dispatch(DateJob, {});
// @ts-expect-error undefined is no JSON: return null
void queue.dispatch(UndefinedJob, {});
// @ts-expect-error bulk() checks the return value as well
void queue.bulk([[UnkeptValueJob, {}]]);
void queue.chain([
  [PlainJob, {}],
  // @ts-expect-error chain() checks the return value as well
  [UnkeptValueJob, {}],
]);
void queue.chain([
  [PlainJob, {}],
  [ReportJob, { id: 1 }],
]);

// A union of classes is checked member by member: one valid class never lets another pass.
declare const valid: typeof ReportJob | typeof TransformingJob;
declare const mixedReturn: typeof ReportJob | typeof WrongReturnJob;
declare const mixedUnkept: typeof ReportJob | typeof UnkeptValueJob;
declare const mixedKept: typeof ReportJob | typeof PlainJob;
void queue.dispatch(valid, {} as never);
// @ts-expect-error one member returns another value than its static result accepts
void queue.dispatch(mixedReturn, {} as never);
// @ts-expect-error one member returns a value its class does not keep
void queue.dispatch(mixedUnkept, {} as never);

async function reading(id: string, signal: AbortSignal): Promise<void> {
  const report = await queue.result(ReportJob, id);
  const typed: { url: string } | undefined = report;
  // @ts-expect-error the result may be undefined: it has not finished, or it expired
  const url: string = (await queue.result(ReportJob, id)).url;
  // The output of the schema, not its input.
  const length: number | undefined = await queue.result(TransformingJob, id);
  // @ts-expect-error the output of a transforming schema is a number
  const text: string | undefined = await queue.result(TransformingJob, id);
  const waited = await queue.result(ReportJob, id, { wait: { seconds: 5 }, signal, connection: 'redis' });
  const same: JobResult<typeof ReportJob> | undefined = waited;

  void [typed, url, length, text, same];
  // @ts-expect-error a job without static result keeps nothing to read
  await queue.result(PlainJob, id);
  await queue.result(valid, id);
  // @ts-expect-error one member of the union keeps no result
  await queue.result(mixedKept, id);
  // @ts-expect-error a job whose static result does not exist is no job to read
  await queue.result(WrongResultJob, id);
  // @ts-expect-error wait is a duration, not a string
  await queue.result(ReportJob, id, { wait: '5s' });
}

void reading;
