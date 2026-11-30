import { fakeJobContext } from '@marmeon/queue/testing';
import { describe, expect, it } from 'vitest';
import { SendWelcomeMailJob } from './jobs/SendWelcomeMailJob.ts';
import type { UserRepository } from './UserRepository.ts';

// The job on its own: no app, no worker. `handle(payload, job)` gets a fake context that records what the job asked for.
describe('SendWelcomeMailJob, called on its own', () => {
  it('discards itself when the account is gone, and sends nothing', async () => {
    const users = { find: async () => undefined } as unknown as UserRepository;
    const mailer = { send: async () => expect.unreachable('no mail for a missing account') };
    const job = new SendWelcomeMailJob(users, mailer as never, undefined as never, undefined as never);
    const context = fakeJobContext({ name: SendWelcomeMailJob.job });

    await job.handle({ userId: 7 }, context);

    context.assertDiscarded().assertNotReleased().assertNotFailed();
    expect(context.discarded).toEqual({ reason: 'the account no longer exists' });
  });
});
