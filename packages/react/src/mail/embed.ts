import { Html, MjmlError, Mjml } from '@marmeon/mail';
import { randomUUID } from 'node:crypto';
import { createContext, createElement, isValidElement, useContext, type ReactElement } from 'react';

/** What one `embedMjml(body)` call holds; the slot is placed exactly once per `toMjml` call. */
interface EmbedSlot {
  readonly body: Mjml;
}

/** The parts a `toMjml` call has met so far; `nonce` is new for every call. */
interface EmbedRegistry {
  readonly nonce: string;
  readonly parts: Mjml[];
  /** Slots the walk found in the view and its props: they belong to this call, whatever an inner call does with them. */
  readonly slots: Set<EmbedSlot>;
  /** Slots `embedMjml` made while the view renders; an inner `toMjml` call that takes one over removes it from here. */
  readonly made: Set<EmbedSlot>;
  readonly placed: Set<EmbedSlot>;
  /**
   * React's server render turns an error under a `<Suspense>` into the fallback and reports it nowhere (`onError` is not
   * called by `renderToStaticMarkup`), so a refusal is recorded here before it is thrown and `spliceEmbeds` rethrows it.
   */
  readonly failures: Error[];
}

const EmbedContext = createContext<EmbedRegistry | null>(null);

/** The context `toMjml` provides to the view it renders. */
export const EmbedProvider = EmbedContext.Provider;

/** The registry of the `toMjml` render that is running; a render is synchronous, so one variable holds it. */
let current: EmbedRegistry | null = null;

/** A registry for one `toMjml` call. The nonce is unguessable, so no data can write a marker of this call. */
export function newEmbedRegistry(): EmbedRegistry {
  return {
    nonce: randomUUID().replaceAll('-', ''),
    parts: [],
    slots: new Set(),
    made: new Set(),
    placed: new Set(),
    failures: [],
  };
}

function Embedded({ slot }: { readonly slot: EmbedSlot }): ReactElement {
  const registry = useContext(EmbedContext);

  if (registry === null) {
    throw new TypeError('embedMjml(…) renders only inside toMjml(). See docs/mail.md#a-react-frame.');
  }

  // A frame that renders `children` twice would put the body twice, each time under a marker of its own.
  if (registry.placed.has(slot)) {
    const error = new MjmlError(
      'embedMjml(…) was rendered twice: the frame must render its children exactly once. See docs/mail.md#a-react-frame.',
    );

    registry.failures.push(error);
    throw error;
  }

  registry.placed.add(slot);
  registry.parts.push(slot.body);
  const tag = `marmeon-embed-${registry.nonce}-${registry.parts.length - 1}`;

  return createElement(tag);
}

/**
 * Puts MJML of a template (or of another `toMjml`) into a view, where `toMjml` writes it as it is. Renders only inside
 * `toMjml`, which throws an `MjmlError` when the view renders the body twice or not at all, as far as it can see the slots:
 * those reachable through props, arrays, elements and plain objects, or made during the render, not ones hidden in closures,
 * class instances or Maps. Rendered anywhere else it
 * throws a `TypeError` at render, not at this call. See `docs/mail.md#a-react-frame`.
 *
 * @throws TypeError when `body` is not an `Mjml`.
 */
export function embedMjml(body: Mjml): ReactElement {
  if (!(body instanceof Mjml))
    throw new TypeError('embedMjml(body) takes an Mjml: the result of an mjml`…` template or of toMjml().');

  const slot: EmbedSlot = { body };

  current?.made.add(slot);

  return createElement(Embedded, { slot });
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

/** Finds the slots of elements made before `toMjml` ran: through arrays, elements and their props, and plain objects, however deep (the `seen` set ends a cycle). */
function collectSlots(registry: EmbedRegistry, value: unknown, seen: WeakSet<object>): void {
  if (typeof value !== 'object' || value === null || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) collectSlots(registry, item, seen);
  } else if (isValidElement(value)) {
    const props = value.props as { slot?: EmbedSlot };

    if (value.type === Embedded && props.slot) registry.slots.add(props.slot);
    else collectSlots(registry, value.props, seen);
  } else if (isPlainObject(value)) {
    for (const item of Object.values(value)) collectSlots(registry, item, seen);
  }
}

/**
 * Runs `render` with `registry` as the current one, after registering the slots found in `roots` (the view and its props).
 * An `embedMjml(…)` that `collectSlots` cannot reach (in a class instance, a `Map`, a closure) is not registered
 * before the render, so a frame that drops it goes unnoticed.
 */
export function renderWithEmbeds(registry: EmbedRegistry, roots: readonly unknown[], render: () => string): string {
  const seen = new WeakSet<object>();

  for (const root of roots) collectSlots(registry, root, seen);

  const outer = current;

  // An `embedMjml(…)` evaluated for the arguments of this call, while the view of an outer call renders, was registered with that
  // call; it belongs to this one now.
  if (outer) for (const slot of registry.slots) outer.made.delete(slot);

  current = registry;

  try {
    return render();
  } finally {
    current = outer;
  }
}

/**
 * Replaces each marker of the registry in the rendered markup by its part. Every marker must stand exactly once, and no
 * `<marmeon-embed-` may be left over (React escapes a `<` of data, so only raw markup writes one), whatever its nonce.
 */
export function spliceEmbeds(markup: string, registry: EmbedRegistry): string {
  const marker = new RegExp(`<marmeon-embed-${registry.nonce}-(\\d+)></marmeon-embed-${registry.nonce}-\\1>`, 'g');
  const counts = new Map<number, number>();

  // Under a `<Suspense>` React swallowed the error and rendered the fallback: the refusal is the only trace.
  if (registry.failures[0]) throw registry.failures[0];

  for (const slot of [...registry.slots, ...registry.made]) {
    if (!registry.placed.has(slot)) {
      throw new MjmlError(
        'The view did not render the body of an embedMjml(…): the frame must render its children exactly once, outside of a <Suspense> that falls back. See docs/mail.md#a-react-frame.',
      );
    }
  }

  for (const match of markup.matchAll(marker)) {
    const index = Number(match[1]);

    counts.set(index, (counts.get(index) ?? 0) + 1);
  }

  // A marker of this nonce that names no part: only a forgery with the nonce can write one.
  for (const index of counts.keys()) {
    if (index >= registry.parts.length) {
      throw new MjmlError(
        'The view holds a marker that no embedMjml(…) wrote, and no markup of yours may write one. See docs/mail.md#a-react-frame.',
      );
    }
  }

  for (let index = 0; index < registry.parts.length; index++) {
    const count = counts.get(index) ?? 0;

    if (count === 0) {
      throw new MjmlError(
        'The body of an embedMjml(…) is missing from the markup: the body was rendered but a <Suspense> around it fell back. Render the body where nothing suspends. See docs/mail.md#a-react-frame.',
      );
    }

    if (count !== 1) {
      throw new MjmlError(
        `The view holds the marker of an embedMjml(…) ${count} times; the frame must render its children exactly once, and no markup of yours may write a marker. See docs/mail.md#a-react-frame.`,
      );
    }
  }

  if (markup.replaceAll(marker, '').includes('<marmeon-embed-')) {
    throw new MjmlError(
      'The view holds a marmeon-embed- tag that embedMjml(…) did not write. Only embedMjml(…) places a body. See docs/mail.md#a-react-frame.',
    );
  }

  // A function, not a string: a part holding `$&` would otherwise be read as a pattern.
  return markup.replace(marker, (_, index: string) => Html.prototype.toString.call(registry.parts[Number(index)]!));
}
