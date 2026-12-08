import { useId, useInsertionEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import type { LayerFrameProps } from './layer.tsx';

/**
 * The props of {@link LayerDialog}: the layer frame's, plus the close button's label, a class and inline styles. See
 * docs/dialogs.md#the-frame.
 */
export interface LayerDialogProps extends LayerFrameProps {
  /** The close button's accessible name (default `Close` — pass the app's translation). */
  closeLabel?: string;
  className?: string;
  /**
   * Inline properties over the default look — applied after the mount, through the CSSOM: the server renders no `style`
   * attribute, which a strict `style-src` would block (React does not add one it skipped while hydrating). A deep link shows the
   * frame without them until it hydrates; for a look that is there at once, give it a class of the app's stylesheet (`className`).
   */
  style?: CSSProperties;
}

/**
 * The default frame of a layer: a native `<dialog>`, opened modally. No inline style, so a strict `style-src` blocks nothing.
 * Wrap it for the app's labels: `createMarmeonApp({ layer: (props) => <LayerDialog {...props} closeLabel={t('close')} /> })`.
 * See docs/dialogs.md#the-frame.
 */
export function LayerDialog({ layer, variant, children, closeLabel = 'Close', className, style }: LayerDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  // What had the focus — the link that opened it — gets it back when the layer goes. Read while rendering: by the time the
  // effects run, an `autoFocus` field inside has taken it.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement));
  // Where the page was scrolled: an `autoFocus` field inside takes the focus while the dialog still sits in the flow of the
  // document (before showModal()), and the browser scrolls it into view — to the end of the page. Put back below. Read in the
  // commit itself (insertion effects run before the layout phase that autofocuses), not while rendering: a transition renders earlier.
  const scroll = useRef<{ x: number; y: number } | null>(null);

  // The field React focuses for `autoFocus` is noted from the same moment: over an open modal dialog this one is inert, the
  // focus is refused and nothing else shows which field the view chose.
  useInsertionEffect(() => {
    scroll.current = { x: window.scrollX, y: window.scrollY };
    watchFocus();
  }, []);
  // The `style` prop only once mounted: React writes it through the CSSOM then — never as a server-rendered attribute.
  const [mounted, setMounted] = useState(false);
  const chosen = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setMounted(true);
    const element = dialog.current;

    if (!element) return undefined;
    if (typeof element.showModal === 'function' && !isModal(element)) {
      // React focused an `autoFocus` field already (it never writes the attribute): showModal() would move the focus to
      // the first focusable element instead — the destructive button of a confirmation, say. It stays where the view put it.
      const active = element.ownerDocument.activeElement;
      // Not refused (no modal layer beneath) the active element is the last one focused; refused, the record is all there is. Kept
      // for a re-run of this effect (a Suspense boundary revealing again), which finds nothing newer.
      const recorded = focused.get(element);
      const remembered = chosen.current;
      const chosenNow =
        active && element.contains(active) && active !== element
          ? active
          : recorded?.isConnected && element.contains(recorded)
            ? recorded
            : remembered?.isConnected && element.contains(remembered)
              ? remembered
              : null;

      chosen.current = chosenNow instanceof HTMLElement ? chosenNow : null;
      // Server-rendered (a deep link) it is open, but not modal yet.
      if (element.open) element.close();
      name(element, id);
      element.showModal();
      if (chosen.current && chosen.current !== element.ownerDocument.activeElement) chosen.current.focus();
      // The page beneath stays where it was, whatever scrolled it while the dialog was not modal yet. Unconditionally: a smooth
      // scroll has not moved yet, and an instant one cancels it.
      if (scroll.current) window.scrollTo({ left: scroll.current.x, top: scroll.current.y, behavior: 'instant' });
    }

    // Modal now (not before: a server-rendered, not yet modal dialog must not hide the page from screen readers).
    element.setAttribute('aria-modal', 'true');

    return () => {
      // Out of the modal state first: while it is modal, everything outside is inert and refuses the focus. A task later:
      // when two layers close at once, the one over this is gone by then (its opener inside this one, disconnected).
      if (element.open) element.close();
      queueMicrotask(() => {
        if (opener instanceof HTMLElement && opener.isConnected && opener !== opener.ownerDocument.body)
          opener.focus({ preventScroll: true });
      });
    };
  }, []);
  // Its name (and description) on every commit: an answer that replaces the layer in place brings another heading.
  useLayoutEffect(() => {
    if (dialog.current) name(dialog.current, id);
  });
  /** Where a press on the dialog began — a click on the backdrop closes only when it began there too (not a text selection). */
  const pressed = useRef<EventTarget | null>(null);

  return (
    <dialog
      ref={dialog}
      open
      data-marmeon-layer={layer.key}
      data-variant={variant}
      data-depth={layer.depth}
      className={`marmeon-layer marmeon-layer--${variant}${className ? ` ${className}` : ''}`}
      style={mounted ? style : undefined}
      onCancel={(event) => {
        // Escape: closed by the layer (Back), not by the browser — the dialog stays until the layer goes.
        event.preventDefault();
        void layer.close();
      }}
      onPointerDown={(event) => {
        pressed.current = event.target;
      }}
      onClick={(event) => {
        // The backdrop: a click on the dialog element itself, outside its content — pressed there as well.
        if (event.target === event.currentTarget && pressed.current === event.currentTarget) void layer.close();
      }}
    >
      <div className="marmeon-layer__content">{children}</div>
      <button
        type="button"
        data-marmeon-layer-close=""
        aria-label={closeLabel}
        onClick={() => void layer.close()}
        className="marmeon-layer__close"
      >
        ×
      </button>
    </dialog>
  );
}

let wrapper: HTMLElement['focus'] | undefined;
const focused = new WeakMap<Element, HTMLElement>();

/**
 * Notes, per dialog, the last element that gets a `focus()` call during this commit — React's `autoFocus` is such a call, and the
 * browser refuses it on an inert element (a layer over an open modal one), leaving no other trace of the view's choice. Installed
 * by the insertion effect, taken down in a microtask: the layout phase between is synchronous, so each dialog reads its record
 * there. Insertion and layout effects do not always run in pairs (Suspense, Activity), hence no counting.
 */
function watchFocus(): void {
  if (wrapper) return;
  const native = HTMLElement.prototype.focus;
  const own = (wrapper = function focus(this: HTMLElement, options?: FocusOptions) {
    const owner = this.closest('dialog');

    // Outside the install window (another wrapper sits on top of ours now) it only passes through.
    if (owner && wrapper === own) focused.set(owner, this);

    return native.call(this, options);
  });

  HTMLElement.prototype.focus = own;
  queueMicrotask(() => {
    // Only our own: something else may have wrapped it since.
    if (HTMLElement.prototype.focus === own) HTMLElement.prototype.focus = native;
    wrapper = undefined;
  });
}

/**
 * Names the dialog by its first heading (`aria-labelledby`) and describes it by `[data-layer-description]` — unless the app
 * named it itself. Development warns when there is no heading: a dialog without a name.
 */
function name(element: HTMLDialogElement, id: string): void {
  const own = (attribute: string) =>
    element.hasAttribute(attribute) && element.getAttribute(`data-marmeon-${attribute}`) === null;

  if (!own('aria-labelledby') && !element.hasAttribute('aria-label')) {
    const heading = element.querySelector('h1, h2, h3');

    if (heading) {
      if (!heading.id) heading.id = `${id}-title`;
      element.setAttribute('aria-labelledby', heading.id);
      element.setAttribute('data-marmeon-aria-labelledby', '');
    } else if (process.env.NODE_ENV === 'development' || process.env.NODE_ENV === 'test') {
      console.warn(
        `[marmeon] The layer [${element.dataset.marmeonLayer}] has no heading (h1–h3) to name its dialog — add one, or wrap LayerDialog with an aria-label.`,
      );
    }
  }

  if (!own('aria-describedby')) {
    const description = element.querySelector('[data-layer-description]');

    if (description) {
      if (!description.id) description.id = `${id}-description`;
      element.setAttribute('aria-describedby', description.id);
      element.setAttribute('data-marmeon-aria-describedby', '');
    } else if (element.hasAttribute('data-marmeon-aria-describedby')) {
      element.removeAttribute('aria-describedby');
    }
  }
}

function isModal(element: HTMLDialogElement): boolean {
  try {
    return element.matches(':modal');
  } catch {
    return false;
  }
}
