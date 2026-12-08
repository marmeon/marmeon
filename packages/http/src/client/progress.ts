/**
 * The progress bar of visits — plain DOM, no UI framework: every adapter shows the same one. An opt-in feature: an app
 * that wants it passes `progressBar(options)` to its adapter (React: `createMarmeonApp({ progress: progressBar({ delayMs: 250 }) })`)
 * — one that does not carries none of it, and builds its own indicator from the visit events and `aria-busy` if it likes.
 * Styled through CSS variables, set as inline style properties (no `<style>` element, so a strict
 * Content-Security-Policy does not block it):
 *
 * ```css
 * :root { --marmeon-progress-color: #e11d48; --marmeon-progress-height: 2px; }
 * ```
 */
import type { VisitEvents } from './events.ts';

/** The progress bar's options: the delay before it shows and its color. See docs/navigation.md#showing-that-a-visit-runs. */
export interface ProgressOptions {
  /** Milliseconds before the bar shows — fast visits never show it. Default 250. */
  delayMs?: number;
  /** The bar's color, unless `--marmeon-progress-color` sets one. */
  color?: string;
}

export const DEFAULT_PROGRESS_DELAY_MS = 250;

/** The attribute on the bar's element (for styles and tests). */
export const PROGRESS_ATTRIBUTE = 'data-marmeon-progress';

/** What a progress indicator listens to: the navigator's `start`, `progress` and `finish` events. */
export interface ProgressSource {
  on<E extends 'start' | 'progress' | 'finish'>(event: E, listener: VisitEvents[E]): () => void;
}

/**
 * A progress indicator an adapter starts with its navigator: attached to the navigator's visit events, it returns the
 * function that removes it. `progressBar(options)` is the core's; an app may pass its own.
 */
export type ProgressIndicator = (navigator: ProgressSource) => () => void;

/** The progress bar as an adapter's indicator: `createMarmeonApp({ progress: progressBar({ delayMs: 250 }) })`. */
export function progressBar(options: ProgressOptions = {}): ProgressIndicator {
  return (navigator) => showProgress(navigator, options);
}

/** Shows a progress bar while the navigator's requests run. Returns the function that removes it. */
export function showProgress(
  navigator: ProgressSource,
  { delayMs = DEFAULT_PROGRESS_DELAY_MS, color = '#4f46e5' }: ProgressOptions = {},
  doc: Document = document,
): () => void {
  let running = 0;
  let element: HTMLElement | undefined;
  /** The bar of the last visit, fading out. */
  let fading: HTMLElement | undefined;
  let value = 0;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  let trickleTimer: ReturnType<typeof setInterval> | undefined;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;

  const set = (next: number) => {
    value = Math.min(Math.max(next, value), 0.994);
    if (element) element.style.transform = `scaleX(${value})`;
  };

  const show = () => {
    clearTimeout(hideTimer);
    fading?.remove();
    element = doc.createElement('div');
    element.setAttribute(PROGRESS_ATTRIBUTE, '');
    element.setAttribute('aria-hidden', 'true');
    const style = element.style;

    style.position = 'fixed';
    style.top = '0';
    style.left = '0';
    style.width = '100%';
    style.height = 'var(--marmeon-progress-height, 3px)';
    style.background = `var(--marmeon-progress-color, ${color})`;
    style.zIndex = 'var(--marmeon-progress-z-index, 2147483647)';
    style.transformOrigin = '0 0';
    style.transition = 'transform 200ms ease, opacity 300ms ease';
    style.pointerEvents = 'none';
    value = 0;
    set(0.08);
    doc.body.append(element);
    // Creeps on towards the end without ever reaching it — until the visit finishes.
    trickleTimer = setInterval(() => set(value + (0.95 - value) * 0.08), 300);
  };

  const done = () => {
    clearTimeout(showTimer);
    showTimer = undefined;
    clearInterval(trickleTimer);
    if (!element) return;
    const finished = element;

    fading = finished;
    element = undefined;
    finished.style.transform = 'scaleX(1)';
    hideTimer = setTimeout(() => {
      finished.style.opacity = '0';
      hideTimer = setTimeout(() => finished.remove(), 300);
    }, 150);
  };

  const stops = [
    // Background requests (loading deferred props) show no bar.
    navigator.on('start', (visit) => {
      if (visit.async) return;
      running++;
      if (running === 1 && !element && showTimer === undefined) showTimer = setTimeout(show, delayMs);
    }),
    navigator.on('progress', ({ percentage }, visit) => {
      if (percentage !== undefined && !visit.async) set((percentage / 100) * 0.9);
    }),
    navigator.on('finish', (visit) => {
      if (visit.async) return;
      running = Math.max(0, running - 1);
      if (running === 0) done();
    }),
  ];

  return () => {
    for (const stop of stops) stop();
    clearTimeout(showTimer);
    clearTimeout(hideTimer);
    clearInterval(trickleTimer);
    element?.remove();
    fading?.remove();
  };
}
