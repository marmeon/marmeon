import { TransactionError } from '@marmeon/core';
import { withCode } from '@marmeon/core/internal';
import { leadingReadings, leadingWords } from './metadata.ts';
import { asksEnded, type Control } from './mysql-transaction-control.ts';

/** `serverStatus` bit of an OK packet: a transaction is open (it is `SERVER_STATUS_IN_TRANS`; a `read only` one has it too). */
const STATUS_IN_TRANS = 0x1;

/** MySQL's errors for a transaction the server ended or may have ended: a deadlock rolls it back, a lock wait timeout (`innodb_rollback_on_timeout` decides) or a full lock table may. */
const ERRNO_LOCK_WAIT_TIMEOUT = 1205;
const ERRNO_LOCK_TABLE_FULL = 1206;
const ERRNO_DEADLOCK = 1213;

/** What ended a transaction, for the refusal of what follows it. `ended` is for a probe that found it gone, or could not ask. */
type Lost = 'implicit commit' | 'rollback' | 'deadlock' | 'lock wait timeout' | 'lock table full' | 'ended';

/** The statements that answer with rows and cannot end a transaction: nothing needs to be asked after them. */
const READS: ReadonlySet<string> = new Set(['select', 'with', 'table', 'values', 'show', 'explain', 'describe', 'desc']);

/**
 * What an app's statement is, when it is one of the three that end or start a transaction by hand: `begin` and `start transaction` commit the one
 * that is open, `commit` (with `work`, `and chain`, `release`) too, `rollback` (but not `rollback to`) rolls it back. Comments before it are skipped.
 */
function transactionStatement(
  sql: string,
  version: number | undefined,
): 'begin' | 'commit' | 'rollback' | 'rollback to' | undefined {
  // Read as the server reads it: a version comment of a newer version is skipped. Where the version is not known, every way a server may read the statement
  // counts: what stands first in any leading executable comment, and what stands first behind all of them, may each be the statement.
  for (const words of version === undefined ? leadingReadings(sql, 3) : [leadingWords(sql, 3, version).words]) {
    const [first, second, third] = words;

    if (first === 'begin' || (first === 'start' && second === 'transaction')) return 'begin';
    if (first === 'commit') return 'commit';
    if (first === 'rollback') return second === 'to' || (second === 'work' && third === 'to') ? 'rollback to' : 'rollback';
  }

  return undefined;
}

/** Whether a statement may end a transaction without saying so in its answer: not one that only reads, and a comment that MySQL runs makes it unreadable. */
function mayEndTransaction(sql: string, version: number | undefined): boolean {
  const { words, executable } = leadingWords(sql, 1, version ?? 'code');

  return executable || words[0] === undefined || !READS.has(words[0]);
}

/** What ended the transaction, and what is left of it, for the refusal of every statement that follows. */
function endedTransaction(lost: Lost): string {
  const effect: Record<Lost, string> = {
    'implicit commit':
      'a statement committed it (a schema change, a lock statement, or a commit or begin written by hand): what ran before that statement is committed, and what would run now is not part of any transaction',
    rollback:
      'a rollback written by hand undid it: nothing of it is committed, and what would run now is not part of any transaction',
    deadlock:
      'MySQL rolled it back after a deadlock (error 1213): nothing of it is committed, and what would run now is not part of any transaction',
    'lock wait timeout':
      'a lock wait timed out (error 1205), after which MySQL may have rolled it back, depending on innodb_rollback_on_timeout: Marmeon cannot tell, so it ends the transaction',
    'lock table full':
      "InnoDB's lock table was full (error 1206), after which MySQL may have rolled it back: Marmeon cannot tell, so it ends the transaction",
    ended:
      'it is no longer open: a statement or an error of the transaction ended it, committed or rolled back, and MySQL did not say which: what ran before is committed or undone, and what would run now is not part of any transaction',
  };

  return `This transaction was ended by MySQL: ${effect[lost]}. Statements and the commit are refused until it is rolled back; throw out of transaction() to roll back (and retry it on a deadlock).`;
}

/** The cause of a transaction lost by an error the server sent, from its error number. */
function lostBy(error: unknown): Lost | undefined {
  const errno = (error as { errno?: unknown } | null)?.errno;

  if (errno === ERRNO_DEADLOCK) return 'deadlock';
  if (errno === ERRNO_LOCK_WAIT_TIMEOUT) return 'lock wait timeout';
  if (errno === ERRNO_LOCK_TABLE_FULL) return 'lock table full';

  return undefined;
}

interface OkPacket {
  serverStatus: number;
  stateChanges?: { systemVariables?: Record<string, unknown>; schema?: unknown };
}

const isPacket = (value: unknown): value is OkPacket =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && typeof (value as OkPacket).serverStatus === 'number';

/**
 * The OK packets of an answer. A statement without rows answers with the packet itself. One with several results (a `call`) answers with
 * an array that has an array of rows among its parts, and its packets are the other parts. The rows of a plain query are objects in an
 * array with no array among them: a column named `serverStatus` is no packet.
 */
export function okPackets(result: unknown): OkPacket[] {
  if (isPacket(result)) return [result];

  return Array.isArray(result) && result.some((part) => Array.isArray(part)) ? result.filter(isPacket) : [];
}

/**
 * What one lease knows of its transaction: whether the driver's `begin` ran and its `commit` or `rollback` has not, why MySQL ended it once an answer
 * told (everything but a `rollback` of the driver is refused until then), and whether an answer left its state unknown (rows from a statement that is
 * not a plain read, or an error), in which case the next statement asks first. It sends nothing and only reads what the lease's connection answered.
 */
export class TransactionRecord {
  readonly #version: number | undefined;
  #open = false;
  #lost: Lost | undefined;
  #unknown = false;

  /** `version` is the server's version number (`undefined` when its string is of an unknown form): the statements of the app are read the way that server reads them. */
  constructor(version: number | undefined) {
    this.#version = version;
  }

  /** Why MySQL ended the transaction, once an answer told. */
  get lost(): Lost | undefined {
    return this.#lost;
  }

  /**
   * What an answer tells of the transaction. The driver's `begin`, `commit` and `rollback` open and close the record. Any other OK packet
   * without `SERVER_STATUS_IN_TRANS` while it is open means the server ended it (a schema change, a lock statement), and a `begin`, `commit` or
   * `rollback` written by hand is known by its text (a `commit and chain` keeps IN_TRANS, and is a commit all the same). A deadlock, a lock wait
   * timeout or a full lock table means it was rolled back, or may have been. An answer that has no status (rows of a statement that is not a plain
   * read, an error) leaves it unknown: the next statement asks with `do 0` before it goes out. Returns why the lease is spoiled, when the driver's
   * own `commit` or `rollback` left a transaction open (`completion_type` chains them).
   */
  answered(sql: string, control: Control | undefined, error: unknown, result: unknown): string | undefined {
    if (error) {
      if (this.#open && this.#lost === undefined) {
        const cause = lostBy(error);

        if (cause !== undefined) this.#lost = cause;
        else if (control === undefined) this.#unknown = true;
      }

      return undefined;
    }

    const packets = okPackets(result);
    const last = packets[packets.length - 1];

    if (control === 'begin') this.#open = true;
    else if (control !== undefined) {
      this.#open = false;
      this.#lost = undefined;
      // Defence only: the next `begin` answers with a status, which resets this anyway, and nothing asks while no transaction is open, so no test can tell the line from its absence.
      this.#unknown = false;

      return last !== undefined && (last.serverStatus & STATUS_IN_TRANS) !== 0
        ? "the commit or rollback of the transaction ran, but it left a transaction open (the session's completion_type chains them), which the transactions of Marmeon are not written for"
        : undefined;
    }

    if (!this.#open || this.#lost !== undefined) return undefined;
    if (last !== undefined) this.#unknown = false;
    const text = control === undefined ? transactionStatement(sql, this.#version) : undefined;

    if (text === 'begin' || text === 'commit') this.#lost = 'implicit commit';
    else if (text === 'rollback') this.#lost = 'rollback';
    else if (last !== undefined) {
      if ((last.serverStatus & STATUS_IN_TRANS) === 0) this.#lost = 'implicit commit';
    } else if (mayEndTransaction(sql, this.#version)) this.#unknown = true;

    return undefined;
  }

  /** Whether the next statement must ask the server first. A `rollback` is not asked first, unless its caller wants to hear whether the server had ended the transaction. */
  needsProbe(control: Control | undefined, parameters?: unknown): boolean {
    return (control !== 'rollback' || asksEnded(parameters)) && this.#open && this.#lost === undefined && this.#unknown;
  }

  /** The question to the server (`do 0`) goes out now: whatever was unknown is asked. */
  probing(): void {
    this.#unknown = false;
  }

  /** What the server answered to the question: an error that is not one of the lost ones, or an answer without `SERVER_STATUS_IN_TRANS`, means the transaction is gone. */
  probed(error: unknown, result: unknown): void {
    const last = error ? undefined : okPackets(result).at(-1);

    if (error) this.#lost ??= lostBy(error) ?? 'ended';
    else if (last === undefined || (last.serverStatus & STATUS_IN_TRANS) === 0) this.#lost ??= 'ended';
  }

  /** A stream left before its end says nothing of what the statement did, whatever it began with: the next statement asks. */
  streamLeft(): void {
    if (this.#open && this.#lost === undefined) this.#unknown = true;
  }

  /** The refusal for a statement of a transaction that MySQL ended, which nothing may follow but its rollback. */
  refusal(): TransactionError | undefined {
    if (this.#lost === undefined) return undefined;

    return new TransactionError(withCode('D24', endedTransaction(this.#lost)));
  }

  /** Whether a statement of the app passes without being sent, once the transaction is lost: a `rollback to` of a nested transaction, for the rollback that the outermost level still sends is what ends it. */
  passesUnsent(sql: string, control: Control | undefined): boolean {
    return control === undefined && transactionStatement(sql, this.#version) === 'rollback to';
  }
}
