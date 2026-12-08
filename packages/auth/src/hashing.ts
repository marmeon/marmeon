import * as crypto from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { token } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';

declare const passwordHash: unique symbol;

/**
 * A password hash in PHC string format (`$argon2id$v=19$m=19456,t=2,p=1$<salt>$<hash>`). Branded,
 * so `verify(hash, password)` — arguments swapped — is a compile error. `Hasher.make` creates one;
 * a hash read from the database is declared one where it is read (the `UserProvider`).
 */
export type PasswordHash = string & { readonly [passwordHash]: true };

/**
 * Hashes and checks passwords. Passwords are never trimmed, but **Unicode-normalized
 * (NFKC)** before hashing, as NIST SP 800-63B asks: `é` typed as one code point (Windows) or as `e` plus
 * a combining accent (macOS) is the same password. Strings with lone surrogates are refused (they
 * would encode as U+FFFD and collide). At most {@link MAX_PASSWORD_BYTES} long, after normalizing. A password reset checks
 * these limits before it spends the link.
 */
export interface Hasher {
  /** A new hash with a fresh salt, by the configured driver and costs. */
  make(password: string): Promise<PasswordHash>;
  /**
   * Whether `password` matches — compared in constant time. Also checks hashes of the other
   * built-in driver (switching drivers needs no mass reset). A broken or tampered hash is `false`,
   * never an exception.
   */
  verify(password: string, hash: PasswordHash): Promise<boolean>;
  /** Whether `hash` was made by another driver or with other costs than configured — rehash after a successful login. */
  needsRehash(hash: PasswordHash): boolean;
  /**
   * Takes as long as a real `verify` and is always `false`: for logins with an unknown e-mail, so
   * the response time does not tell which addresses have an account.
   */
  dummyVerify(password: string): Promise<false>;
  /**
   * The time a failed sign-in is padded to, in milliseconds: the slowest of the fastest checks this process has seen for each
   * set of hash parameters (driver and costs). So once a process has verified a hash of an older, slower set, a failure no
   * longer answers faster than a check over it. Required: `0` gives up the padding of failed sign-ins, and with it the equal
   * response time of a known and an unknown address. It cannot know a parameter set that this process has not verified yet (after
   * a restart, or on another node), so a first failed sign-in over such a hash can still be told apart. Declaring the previous
   * costs would close that gap.
   */
  failureFloorMs(): number | Promise<number>;
}
export const Hasher = token<Hasher>('Hasher');

export type HashDriver = 'argon2id' | 'scrypt';

export interface Argon2Options {
  /** KiB of memory per hash (OWASP: 19456 = 19 MiB). */
  readonly memory: number;
  /** Iterations (OWASP: 2). */
  readonly time: number;
  /** Lanes (OWASP: 1). */
  readonly parallelism: number;
}

export interface ScryptOptions {
  /** log2 of N, the CPU/memory cost (OWASP: 17 = 2^17). */
  readonly cost: number;
  /** r (OWASP: 8). */
  readonly blockSize: number;
  /** p (OWASP: 1). */
  readonly parallelism: number;
}

export interface HasherOptions {
  readonly driver: HashDriver;
  readonly argon2: Argon2Options;
  readonly scrypt: ScryptOptions;
}

/** OWASP's recommendations (Password Storage Cheat Sheet). */
export const DEFAULT_HASHER_OPTIONS: HasherOptions = {
  driver: 'argon2id',
  argon2: { memory: 19_456, time: 2, parallelism: 1 },
  scrypt: { cost: 17, blockSize: 8, parallelism: 1 },
};

/** Longer passwords are refused: hashing megabytes per attempt would be a cheap way to burn CPU. */
export const MAX_PASSWORD_BYTES = 4096;

/**
 * What a hash may ask for. Configuration is checked against the same bounds, and so is every
 * stored hash before it is used: a planted hash with `m=4194304` must not cost 4 GiB per login.
 */
export const HASH_LIMITS = {
  argon2: { memory: [1024, 262_144], time: [1, 16], parallelism: [1, 16] },
  scrypt: { cost: [10, 20], blockSize: [1, 32], parallelism: [1, 16] },
  /** 128 · N · r bytes */
  scryptMemory: 256 * 1024 * 1024,
  salt: [8, 64],
  hash: [16, 64],
} as const;

const SALT_BYTES = 16;
const HASH_BYTES = 32;
const ARGON2_VERSION = 19;
/** How many parameter sets {@link PasswordHasher.failureFloorMs} remembers. Stored hashes use the configured costs, so a handful is all there is. */
const MAX_PARAMETER_SETS = 32;
/** A newly seen parameter set is timed again in the background after each of these waits (ms), one hash per wait. */
const REMEASURE_GAPS_MS: readonly number[] = [75, 1_000, 10_000, 60_000, 600_000];
/** The runs that are made whatever they show. */
const REMEASURE_MIN_RUNS = 2;

export class HashError extends Error {
  override name = 'HashError';
}

type Parsed =
  | { readonly id: 'argon2id'; readonly options: Argon2Options; readonly salt: Buffer; readonly hash: Buffer }
  | { readonly id: 'scrypt'; readonly options: ScryptOptions; readonly salt: Buffer; readonly hash: Buffer };

const scryptAsync = promisify(crypto.scrypt) as (
  password: Buffer,
  salt: Buffer,
  length: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

/** argon2 needs Node ≥ 24.7 built with OpenSSL ≥ 3.2 (the official builds are). */
export function argon2Available(): boolean {
  return typeof (crypto as { argon2?: unknown }).argon2 === 'function';
}

/** Seams of {@link PasswordHasher} for the framework's tests; reached only through {@link createPasswordHasher}. */
export interface PasswordHasherInternals {
  readonly isArgon2Available?: boolean;
  readonly now?: () => number;
  readonly remeasureGapsMs?: readonly number[];
}

/**
 * The seams the next `new PasswordHasher()` takes, set for the length of one synchronous call of {@link createPasswordHasher}. The
 * constructor takes only `options`, so no app can lower the hashing (`isArgon2Available: false` would quietly fall back to scrypt).
 */
let pendingInternals: PasswordHasherInternals | undefined;

/** @internal A {@link PasswordHasher} with seams, for the framework's tests: the public constructor takes only `options`. */
export function createPasswordHasher(options: HasherOptions, internals: PasswordHasherInternals): PasswordHasher {
  pendingInternals = internals;
  try {
    return new PasswordHasher(options);
  } finally {
    pendingInternals = undefined;
  }
}

/**
 * The built-in {@link Hasher}: argon2id (default) and scrypt from `node:crypto`, both computed
 * in libuv's thread pool — a login never blocks the event loop.
 */
export class PasswordHasher implements Hasher {
  readonly #options: HasherOptions;
  #dummy: Promise<PasswordHash> | undefined;
  readonly #isArgon2Available: boolean;
  readonly #now: () => number;
  readonly #gapsMs: readonly number[];
  readonly #configuredSet: string;
  /** Sets whose first sample is being re-measured, or was: one re-measure per set. */
  readonly #sighted = new Set<string>();
  /** The fastest check seen per parameter set: queueing in the thread pool only ever adds time, so the minimum is the cost itself. */
  readonly #minimums = new Map<string, number>();

  constructor(options: HasherOptions = DEFAULT_HASHER_OPTIONS) {
    const internals = pendingInternals ?? {};

    pendingInternals = undefined;
    const isArgon2Available = internals.isArgon2Available ?? argon2Available();

    if (options.driver === 'argon2id' && !isArgon2Available) {
      throw new HashError(
        withCode(
          'A2',
          `Password hashing with argon2id needs crypto.argon2 (Node ≥ 24.7 built with OpenSSL ≥ 3.2); this Node ${process.version} with OpenSSL ${process.versions.openssl} does not have it. ` +
            'Use an official Node build, or set HASH_DRIVER=scrypt.',
        ),
      );
    }

    for (const problem of problems(options)) throw new HashError(withCode('A2', `Invalid hashing configuration: ${problem}.`));
    this.#options = options;
    this.#isArgon2Available = isArgon2Available;
    this.#now = internals.now ?? (() => performance.now());
    this.#gapsMs = internals.remeasureGapsMs ?? REMEASURE_GAPS_MS;
    this.#configuredSet = setOf(this.#configured());
  }

  async make(password: string): Promise<PasswordHash> {
    const bytes = assertHashable(password);
    const salt = crypto.randomBytes(SALT_BYTES);
    const parsed: Parsed =
      this.#options.driver === 'argon2id'
        ? { id: 'argon2id', options: this.#options.argon2, salt, hash: Buffer.alloc(0) }
        : { id: 'scrypt', options: this.#options.scrypt, salt, hash: Buffer.alloc(0) };

    return format({ ...parsed, hash: await derive(parsed, bytes, HASH_BYTES) }) as PasswordHash;
  }

  async verify(password: string, hash: PasswordHash): Promise<boolean> {
    if (typeof password !== 'string' || typeof hash !== 'string') return false;
    const bytes = encode(password);

    if (!bytes || bytes.byteLength > MAX_PASSWORD_BYTES) return false;
    const parsed = parse(hash);

    // A broken hash answers in the time of a real check, not at once.
    if (!parsed || (parsed.id === 'argon2id' && !this.#isArgon2Available)) return this.dummyVerify(password);
    const started = this.#now();

    try {
      return crypto.timingSafeEqual(await derive(parsed, bytes, parsed.hash.byteLength), parsed.hash);
    } catch {
      return false;
    } finally {
      this.#record(parsed, this.#now() - started);
    }
  }

  async failureFloorMs(): Promise<number> {
    // The configured costs always count, even before any hash was checked.
    if (!this.#minimums.has(this.#configuredSet)) await this.dummyVerify('');

    return Math.max(0, ...this.#minimums.values());
  }

  #configured(): Parsed {
    const salt = Buffer.alloc(0);
    const hash = Buffer.alloc(0);

    return this.#options.driver === 'argon2id'
      ? { id: 'argon2id', options: this.#options.argon2, salt, hash }
      : { id: 'scrypt', options: this.#options.scrypt, salt, hash };
  }

  /**
   * Never evicts a set for age; beyond the cap, the cheapest other set makes room for a more expensive newcomer, and the configured
   * set always stays. The first sample of any other set is re-measured in the background: a dormant set is rarely checked again,
   * and a sample taken while the thread pool was busy would otherwise pad every failure until the next restart.
   */
  #record(parsed: Parsed, ms: number): void {
    const set = setOf(parsed);
    const known = this.#minimums.get(set);

    if (known !== undefined) {
      if (ms < known) this.#minimums.set(set, ms);

      return;
    }

    if (this.#minimums.size >= MAX_PARAMETER_SETS) {
      const others = [...this.#minimums].filter(([other]) => other !== this.#configuredSet);
      const [cheapest, value] = others.reduce((low, entry) => (entry[1] < low[1] ? entry : low));

      if (ms <= value && set !== this.#configuredSet) return;
      this.#minimums.delete(cheapest);
    }

    this.#minimums.set(set, ms);
    if (set !== this.#configuredSet && !this.#sighted.has(set)) {
      this.#sighted.add(set);
      void this.#remeasure(parsed, set);
    }
  }

  /**
   * Times a hash of the set's own parameters again and again, with growing gaps, and keeps the lowest time seen: a burst of work
   * that lasts a few seconds can inflate the first runs, a later quiet moment shows the cost. Stops at the first run that is not
   * lower than the minimum (after at least two runs), or after the last gap. Never throws.
   */
  async #remeasure(parsed: Parsed, set: string): Promise<void> {
    try {
      const salt = crypto.randomBytes(SALT_BYTES);
      const password = crypto.randomBytes(18);

      for (const [run, gap] of this.#gapsMs.entries()) {
        await sleep(gap, undefined, { ref: false });
        const started = this.#now();

        await derive({ ...parsed, salt }, password, HASH_BYTES);
        const took = this.#now() - started;
        const known = this.#minimums.get(set);

        if (known === undefined) return; // evicted meanwhile
        if (took < known) this.#minimums.set(set, took);
        else if (run >= REMEASURE_MIN_RUNS - 1) return;
      }
    } catch {
      // The driver cannot make this hash: the observed minimum stays.
    }
  }

  needsRehash(hash: PasswordHash): boolean {
    const parsed = parse(hash);

    if (!parsed || parsed.id !== this.#options.driver || parsed.hash.byteLength !== HASH_BYTES) return true;
    const wanted: object = parsed.id === 'argon2id' ? this.#options.argon2 : this.#options.scrypt;

    return Object.entries(wanted).some(([key, value]) => (parsed.options as unknown as Record<string, number>)[key] !== value);
  }

  async dummyVerify(password: string): Promise<false> {
    // A reference hash with the configured costs, made on first use (a random password nobody knows).
    this.#dummy ??= this.make(crypto.randomBytes(18).toString('base64'));
    await this.verify(password, await this.#dummy);

    return false;
  }
}

/** The driver and costs of a hash — its PHC string without salt and hash. */
function setOf(parsed: Parsed): string {
  return format({ ...parsed, salt: Buffer.alloc(0), hash: Buffer.alloc(0) });
}

/**
 * The checks `make()` starts with, for a caller that must know before it acts that a password can be hashed: the encoded
 * password, or a {@link HashError}. Independent of any account or token, so it tells nothing about either.
 */
export function assertHashable(password: string): Buffer {
  const bytes = encode(password);

  if (!bytes) throw new HashError(withCode('A2', 'A password must be a well-formed string (no lone surrogates).'));
  if (bytes.byteLength > MAX_PASSWORD_BYTES)
    throw new HashError(withCode('A2', `Passwords are limited to ${MAX_PASSWORD_BYTES} bytes.`));

  return bytes;
}

/** NFKC, as UTF-8 — or undefined for strings with lone surrogates. */
function encode(password: string): Buffer | undefined {
  return password.isWellFormed() ? Buffer.from(password.normalize('NFKC'), 'utf8') : undefined;
}

// --- PHC strings ---------------------------------------------------------------------------

const B64 = '[A-Za-z0-9+/]+';
const ARGON2 = new RegExp(`^\\$argon2id\\$v=(\\d+)\\$m=(\\d{1,7}),t=(\\d{1,3}),p=(\\d{1,3})\\$(${B64})\\$(${B64})$`);
const SCRYPT = new RegExp(`^\\$scrypt\\$ln=(\\d{1,2}),r=(\\d{1,3}),p=(\\d{1,3})\\$(${B64})\\$(${B64})$`);

function format(parsed: Parsed): string {
  const salt = b64(parsed.salt);
  const hash = b64(parsed.hash);

  if (parsed.id === 'argon2id') {
    const { memory, time, parallelism } = parsed.options;

    return `$argon2id$v=${ARGON2_VERSION}$m=${memory},t=${time},p=${parallelism}$${salt}$${hash}`;
  }

  const { cost, blockSize, parallelism } = parsed.options;

  return `$scrypt$ln=${cost},r=${blockSize},p=${parallelism}$${salt}$${hash}`;
}

/** A well-formed hash within {@link HASH_LIMITS} — or undefined. */
function parse(hash: string): Parsed | undefined {
  if (hash.length > 512) return undefined;
  let parsed: Parsed | undefined;
  const argon2 = ARGON2.exec(hash);

  if (argon2) {
    if (Number(argon2[1]) !== ARGON2_VERSION) return undefined;
    const options = { memory: Number(argon2[2]), time: Number(argon2[3]), parallelism: Number(argon2[4]) };

    parsed = { id: 'argon2id', options, salt: unb64(argon2[5]!), hash: unb64(argon2[6]!) };
  }

  const scrypt = SCRYPT.exec(hash);

  if (scrypt) {
    const options = { cost: Number(scrypt[1]), blockSize: Number(scrypt[2]), parallelism: Number(scrypt[3]) };

    parsed = { id: 'scrypt', options, salt: unb64(scrypt[4]!), hash: unb64(scrypt[5]!) };
  }

  if (!parsed) return undefined;
  const options: HasherOptions =
    parsed.id === 'argon2id'
      ? { ...DEFAULT_HASHER_OPTIONS, driver: 'argon2id', argon2: parsed.options }
      : { ...DEFAULT_HASHER_OPTIONS, driver: 'scrypt', scrypt: parsed.options };

  if (problems(options).length) return undefined;
  const within = (bytes: Buffer, [min, max]: readonly [number, number]) => bytes.byteLength >= min && bytes.byteLength <= max;

  return within(parsed.salt, HASH_LIMITS.salt) && within(parsed.hash, HASH_LIMITS.hash) ? parsed : undefined;
}

/** What is wrong with options for their driver, against {@link HASH_LIMITS}. */
export function problems(options: HasherOptions): string[] {
  const found: string[] = [];
  const check = (name: string, value: number, [min, max]: readonly [number, number]) => {
    if (!Number.isInteger(value) || value < min || value > max)
      found.push(`${name} must be a whole number from ${min} to ${max}, got ${value}`);
  };

  if (options.driver === 'argon2id') {
    const { memory, time, parallelism } = options.argon2;

    check('argon2 memory (KiB)', memory, HASH_LIMITS.argon2.memory);
    check('argon2 time', time, HASH_LIMITS.argon2.time);
    check('argon2 parallelism', parallelism, HASH_LIMITS.argon2.parallelism);
    if (memory < 8 * parallelism) found.push('argon2 memory must be at least 8 KiB per lane');
  } else {
    const { cost, blockSize, parallelism } = options.scrypt;

    check('scrypt cost (log2 N)', cost, HASH_LIMITS.scrypt.cost);
    check('scrypt block size', blockSize, HASH_LIMITS.scrypt.blockSize);
    check('scrypt parallelism', parallelism, HASH_LIMITS.scrypt.parallelism);
    if (128 * 2 ** cost * blockSize > HASH_LIMITS.scryptMemory)
      found.push(`scrypt needs more than ${HASH_LIMITS.scryptMemory / 1024 / 1024} MiB (128 · N · r)`);
  }

  return found;
}

function derive(parsed: Parsed, password: Buffer, length: number): Promise<Buffer> {
  if (parsed.id === 'scrypt') {
    const { cost, blockSize, parallelism } = parsed.options;

    return scryptAsync(password, parsed.salt, length, {
      N: 2 ** cost,
      r: blockSize,
      p: parallelism,
      maxmem: HASH_LIMITS.scryptMemory + 1024 * 1024,
    });
  }

  const { memory, time, parallelism } = parsed.options;

  return new Promise((resolve, reject) =>
    crypto.argon2(
      'argon2id',
      { message: password, nonce: parsed.salt, memory, passes: time, parallelism, tagLength: length },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** PHC uses standard base64 without padding. */
function b64(bytes: Buffer): string {
  // The lookbehind starts a match only at the first `=` of a run: linear on a long run that does not reach the end.
  return bytes.toString('base64').replace(/(?<!=)=+$/, '');
}

/** Strict: Node's decoder skips what it cannot read, so only canonical encodings are accepted. */
function unb64(text: string): Buffer {
  const bytes = Buffer.from(text, 'base64');

  return b64(bytes) === text ? bytes : Buffer.alloc(0);
}
