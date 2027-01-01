import { destination } from 'pino';

type Sonic = ReturnType<typeof destination>;

/**
 * What this file uses of sonic-boom 4 beyond its types (4.2.1 in this repository's lockfile; pino asks for `^4.0.1`, so an app may
 * run a newer 4.x). `takeUnwritten` refuses fields of another shape; the tests of this package hold their meaning.
 */
interface SonicState {
  /** The chunks no write has started for, oldest first. */
  _bufs: string[];
  /** What is still to write of the chunk whose write is under way or waits for its retry. */
  _writingBuf: string | Buffer;
  /** True while a write is under way, and also while one waits for its retry. */
  _writing: boolean;
  /** The bytes of `_writingBuf` and `_bufs`. */
  _len: number;
  /** The callback of `fs.write`: read from the instance each time a write starts, the retry included. */
  release: unknown;
}

/** A sonic-boom stream and the two things its types do not offer. Nothing else in the package touches its private fields. */
export interface OpenSonic {
  readonly stream: Sonic;
  /**
   * Takes every byte no write is under way for out of the stream, oldest first; `undefined` for a sonic-boom of another shape,
   * which keeps its bytes. A write under way is left to finish, as sonic-boom does: its chunk is not among the bytes.
   */
  takeUnwritten(): Buffer | undefined;
  /** Drops what the stream holds; a sonic-boom of another shape keeps its bytes. Never throws. */
  discard(): void;
}

function hasState(sonic: Sonic): sonic is Sonic & SonicState {
  const state = sonic as unknown as Partial<SonicState>;

  return (
    Array.isArray(state._bufs) &&
    state._bufs.every((chunk) => typeof chunk === 'string') &&
    (typeof state._writingBuf === 'string' || Buffer.isBuffer(state._writingBuf)) &&
    typeof state._writing === 'boolean' &&
    typeof state._len === 'number'
  );
}

/**
 * Opens sonic-boom on `fd`, through pino. A full pipe (`EAGAIN`) is retried by sonic-boom itself: an asynchronous stream for as
 * long as it takes, a synchronous one until its retry recursion overflows.
 */
export function openSonic(options: { fd: number; sync: boolean; maxLength?: number }): OpenSonic {
  // True from an `EAGAIN` until sonic-boom starts the retry. `_writing` is true all that time, but nothing is under way.
  let waiting = false;
  const stream = destination({
    ...options,
    retryEAGAIN: () => {
      waiting = true;

      return true;
    },
  });
  // The start of a write shows in no event and no field. sonic-boom reads `release` right before each `fs.write`, so the read ends
  // the wait, however long sonic-boom lets a retry wait.
  let release = (stream as unknown as Partial<SonicState>).release;
  const observed =
    typeof release === 'function' &&
    Reflect.defineProperty(stream, 'release', {
      configurable: true,
      enumerable: true,
      get: () => {
        waiting = false;

        return release;
      },
      set: (next: unknown) => {
        release = next;
      },
    });

  return {
    stream,
    takeUnwritten() {
      if (!observed || !hasState(stream)) return undefined;
      const underWay = stream._writing && !waiting;
      const chunks = underWay ? stream._bufs : [stream._writingBuf, ...stream._bufs];
      const unwritten = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));

      stream._bufs = [];
      if (!underWay) stream._writingBuf = '';
      stream._len = Buffer.byteLength(stream._writingBuf);

      return unwritten;
    },
    discard() {
      try {
        if (!hasState(stream)) return;
        stream._bufs = [];
        stream._writingBuf = '';
        stream._len = 0;
      } catch {
        // Fields that cannot be read or set: the stream keeps the bytes it holds.
      }
    },
  };
}
