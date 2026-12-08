import { describe, expect, it, onTestFinished } from 'vitest';
import { readBoundedText } from './bounded-body.ts';

const encoder = new TextEncoder();

/** A body of the given chunks; `events` sees every pull and the cancel. */
function stream(chunks: Uint8Array[], events: string[] = []): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        events.push('pull');
        const chunk = chunks[index++];

        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
      cancel: () => void events.push('cancel'),
    },
    { highWaterMark: 0 },
  );

  return new Response(body);
}

describe('readBoundedText', () => {
  it('reads a body under the limit', async () => {
    expect(await readBoundedText(new Response('hello'), 16)).toBe('hello');
  });

  it('reads a body of exactly the limit', async () => {
    expect(await readBoundedText(new Response('x'.repeat(16)), 16)).toBe('x'.repeat(16));
  });

  it('reads a body of one byte more than the limit as no text and cancels it', async () => {
    const events: string[] = [];

    expect(await readBoundedText(stream([encoder.encode('x'.repeat(17))], events), 16)).toBe('');
    expect(events).toContain('cancel');
  });

  it('stops reading an endless body at the limit', async () => {
    const events: string[] = [];
    const chunk = new Uint8Array(1024);
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          events.push('pull');
          // the stream ends the test itself: without the limit it would never stop
          if (++pulls > 100) controller.error(new Error('read past the limit'));
          else controller.enqueue(chunk);
        },
        cancel: () => void events.push('cancel'),
      },
      { highWaterMark: 0 },
    );

    onTestFinished(() => void body.cancel().catch(() => {}));
    expect(await readBoundedText(new Response(body), 4096)).toBe('');
    expect(events).toContain('cancel');
    expect(pulls).toBeLessThanOrEqual(Math.ceil(4096 / 1024) + 1);
  });

  it('reads no body as no text', async () => {
    expect(await readBoundedText(new Response(null, { status: 204 }), 16)).toBe('');
  });

  it('reads a stream that throws as no text', async () => {
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error('broken')) });

    expect(await readBoundedText(new Response(body), 16)).toBe('');
  });

  it('decodes a character split over two chunks', async () => {
    const bytes = encoder.encode('grüß');
    const split = bytes.indexOf(0xc3) + 1;

    expect(await readBoundedText(stream([bytes.slice(0, split), bytes.slice(split)]), 64)).toBe('grüß');
  });

  it('refuses a limit that is not a whole number of at least 0', async () => {
    for (const limit of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
      await expect(readBoundedText(new Response('x'), limit), String(limit)).rejects.toThrow(TypeError);
    }

    expect(await readBoundedText(new Response(''), 0)).toBe('');
  });

  it('reads a body that was read before as no text', async () => {
    const response = new Response('hello');

    await response.text();
    expect(await readBoundedText(response, 16)).toBe('');
  });

  it('reads a body that is locked as no text', async () => {
    const response = new Response('hello');

    response.body!.getReader();
    expect(await readBoundedText(response, 16)).toBe('');
  });

  it('reads chunks that are not bytes as no text, and stops after the first', async () => {
    const events: string[] = [];
    const body = new ReadableStream<unknown>(
      {
        pull(controller) {
          events.push('pull');
          // a regression that keeps reading errors here instead of hanging the run
          if (events.length > 50) return controller.error(new Error('read past the first chunk'));
          controller.enqueue('secret answer');
        },
        cancel: () => void events.push('cancel'),
      },
      { highWaterMark: 0 },
    );

    expect(await readBoundedText(new Response(body as ReadableStream<Uint8Array>), 64)).toBe('');
    expect(events.filter((event) => event === 'pull')).toHaveLength(1);
    expect(events).toContain('cancel');
  });
});
