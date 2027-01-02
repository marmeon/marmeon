// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ErrorPage } from './error-page.tsx';
import { RenderErrorFallback } from './failure.tsx';
import { ErrorBoundary } from './fallbacks.tsx';
import type { ResolvePage } from './pages.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const resolve = (async () => ErrorPage) as unknown as ResolvePage;
let root: Root | undefined;

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.restoreAllMocks();
});

const boom = (): never => {
  throw new Error('unreadable');
};

describe('the error page for a page that threw', () => {
  it.each([
    { what: 'an object without a prototype', make: () => Object.create(null) as unknown, shown: 'Error: Unprintable error' },
    {
      what: 'an error whose message getter throws',
      make: () => Object.defineProperty(new Error(), 'message', { get: boom }) as unknown,
      shown: 'Error: Unprintable error',
    },
    {
      what: 'an error whose message is an object',
      make: () => Object.assign(new Error(), { message: { email: ['taken'] }, stack: undefined }) as unknown,
      shown: 'Error: [object Object]',
    },
    {
      what: 'an error whose stack is an object',
      make: () => Object.assign(new Error('said'), { stack: { frames: [] } }) as unknown,
      shown: '[object Object]',
    },
  ])('shows for $what, and the layout around it stays', async ({ make, shown }) => {
    // React reports every error a boundary catches.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const container = document.createElement('div');
    const Broken = (): never => {
      throw make();
    };

    document.body.replaceChildren(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <>
          <p data-layout="">layout</p>
          <ErrorBoundary resetKey={1} fallback={(error) => <RenderErrorFallback resolve={resolve} error={error} />}>
            <Broken />
          </ErrorBoundary>
        </>,
      ),
    );
    await act(async () => void (await new Promise((done) => setTimeout(done, 5))));

    expect(container.querySelector('h1')?.textContent).toBe('Something went wrong');
    expect(container.querySelector('.marmeon-error__exception')?.textContent).toBe(shown);
    expect(container.querySelector('[data-layout]')).not.toBeNull();
  });
});
