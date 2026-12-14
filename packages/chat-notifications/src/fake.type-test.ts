// Type guarantees of the chat fake's matches — checked by `tsc` (pnpm build / typecheck), never run.
import { describe, expectTypeOf, it } from 'vitest';
import type { ChatFake, RecordedChatMessage } from './fake.ts';
import type { ChatNotifier, SendChatOptions } from './index.ts';

describe('chat fake types', () => {
  it('takes only to, title and text, and a function of the recorded message', () => {
    const chat = {} as ChatFake;

    chat.assertSent({ to: 'ops', title: 'x', text: 'y' });
    // @ts-expect-error — `fields` is not something a match looks for.
    chat.assertSent({ fields: [] });
    // @ts-expect-error — `to` is a destination, not a number.
    chat.assertSent({ to: 1 });
    chat.assertSent((message) => {
      expectTypeOf(message).toEqualTypeOf<RecordedChatMessage>();

      return true;
    });
  });

  it('send() takes an AbortSignal and nothing else as its signal, on the notifier and the fake', async () => {
    const chat = {} as ChatNotifier;
    const fake = {} as ChatFake;
    const signal = new AbortController().signal;

    await chat.send({ to: 'ops', text: 'x' }, { signal });
    await fake.send({ to: 'ops', text: 'x' }, { signal });
    expectTypeOf<SendChatOptions['signal']>().toEqualTypeOf<AbortSignal | undefined>();
    // @ts-expect-error — a signal is an AbortSignal, not its controller.
    await chat.send({ to: 'ops', text: 'x' }, { signal: new AbortController() });
    // @ts-expect-error — `delay` belongs to queue(); send() posts now.
    await chat.send({ to: 'ops', text: 'x' }, { delay: 5 });
  });
});
