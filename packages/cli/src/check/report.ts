import type { ErrorCode, Redactor } from '@marmeon/core';

/** One finding of a check. Fields a tool cannot tell are left out. */
export interface CheckProblem {
  readonly severity: 'error' | 'warning';
  readonly message: string;
  /** Relative to the app root, `/`-separated. */
  readonly file?: string;
  /** 1-based. */
  readonly line?: number;
  /** 1-based. */
  readonly column?: number;
  /** A Marmeon error code (docs/errors.md#server-error-codes). */
  readonly code?: ErrorCode;
  /** The tool's name for it: `TS2322`, `eslint(no-debugger)`, `marmeon(no-internal-imports)`. */
  readonly rule?: string;
  /** A command to run — shown, never run. */
  readonly fix?: string;
  readonly docs?: string;
}

/** A finding that a `marmeon-check-ignore` comment silenced: it stays in the report, with the reason the comment gives. See docs/check.md#silencing-a-finding. */
export type SilencedProblem = CheckProblem & { readonly reason: string };

/** `passed`, `warning` (findings of the level warning only) and `failed` follow from the findings; `skipped` and `error` (the check could not run) are set by the run, with a `reason`. */
export type CheckStatus = 'passed' | 'warning' | 'failed' | 'skipped' | 'error';

/** The result of one check. See docs/check.md#status. */
export interface CheckReport {
  readonly name: string;
  readonly status: CheckStatus;
  /** Milliseconds the check took. */
  readonly ms: number;
  readonly reason?: string;
  readonly problems: readonly CheckProblem[];
  /** The findings a comment silenced; they do not count towards `status`. */
  readonly silenced?: readonly SilencedProblem[];
}

/** The part of a `Redactor` that describing a failure needs, so the redactors of two apps can mask together. */
export type TextMask = Pick<Redactor, 'text'>;

/**
 * What a command still has to say, and what masks it: the failures `runAppChecks` caught and has not described (a run that never
 * finishes, because the loop runs empty, never reaches its closing loop), and what the shutdown of each app failed with.
 */
export interface StrayHold {
  readonly strays: { readonly name: string | undefined; readonly error: unknown }[];
  /** The masking of the app that is active now, or of its definition; absent while nothing is known yet. */
  mask?: () => TextMask | undefined;
  /** What the shutdown of each app failed with, and has not been said. */
  readonly shutdowns: HeldShutdown[];
}

/** The failures of one app's shutdown, raw, and what that app masks them with. */
export interface HeldShutdown {
  readonly failures: readonly unknown[];
  readonly mask: TextMask;
}

/** Starts the warning for a `shutdown()` that failed or did not finish: a failure that no check owns. */
export const SHUTDOWN_FAILURE = 'The app did not shut down cleanly: ';

/** Starts the warning for a failure that no check owns: an unhandled rejection or exception outside the check that was running. */
export const UNOWNED_FAILURE = 'Unhandled failure that belongs to no check: ';

/** The warning for a failure held by a run that never finished: it names the check that was running, when there was one. */
export function heldFailure(name: string | undefined, text: string): string {
  return name === undefined ? UNOWNED_FAILURE + text : `Unhandled failure while ${name} ran: ${text}`;
}

/** The report of a check that ran: its status is the worst of `problems`. */
export function reportOf(name: string, problems: readonly CheckProblem[], ms: number): CheckReport {
  const status = problems.some((problem) => problem.severity === 'error') ? 'failed' : problems.length > 0 ? 'warning' : 'passed';

  return { name, status, ms, problems };
}

/** The report of a check that was left out (`skipped`) or could not run (`error`). */
export function unrunReport(name: string, status: 'skipped' | 'error', reason: string, ms: number): CheckReport {
  return { name, status, ms, reason, problems: [] };
}

/** The exit code of `marmeon check`: 1 when any check found an error, else 3 when one could not run, else 0. */
export function exitCodeOf(reports: readonly CheckReport[]): 0 | 1 | 3 {
  if (reports.some((report) => report.status === 'failed')) return 1;

  return reports.some((report) => report.status === 'error') ? 3 : 0;
}

/** `text` with control characters (a file name can hold them, and a terminal obeys them) written as `\xNN`; line feeds and tabs stay when `keepWhitespace` (a carriage return can overwrite the line before it, so it never does). */
export function escapeControl(text: string, keepWhitespace = false): string {
  let escaped = '';

  for (const character of text) {
    const code = character.codePointAt(0)!;
    const control = code <= 0x1f || (code >= 0x7f && code <= 0x9f);

    escaped +=
      control && !(keepWhitespace && (code === 9 || code === 10)) ? `\\x${code.toString(16).padStart(2, '0')}` : character;
  }

  return escaped;
}

/** The JSON form of a problem: every key present, `null` for what the tool does not know. */
export function problemJson(problem: CheckProblem) {
  return {
    severity: problem.severity,
    message: problem.message,
    file: problem.file ?? null,
    line: problem.line ?? null,
    column: problem.column ?? null,
    code: problem.code ?? null,
    rule: problem.rule ?? null,
    fix: problem.fix ?? null,
    docs: problem.docs ?? null,
  };
}

/** The JSON form of a silenced finding: a problem with its `reason`. */
export function silencedJson(problem: SilencedProblem) {
  return { ...problemJson(problem), reason: problem.reason };
}

/** The JSON form of a report: every key present, `reason` is `null` when the check ran, `silenced` is empty when no comment silenced a finding. */
export function reportJson(report: CheckReport) {
  return {
    name: report.name,
    status: report.status,
    ms: report.ms,
    reason: report.reason ?? null,
    problems: report.problems.map(problemJson),
    silenced: (report.silenced ?? []).map(silencedJson),
  };
}
