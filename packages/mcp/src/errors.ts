import { withCode } from '@marmeon/core/internal';

/**
 * The error of an MCP server that is declared, registered or wired wrongly (code `H17`): a `TypeError`, thrown where the mistake is
 * made, naming the server and the field. See `docs/errors.md#server-error-codes`.
 */
export function mcpError(message: string): TypeError {
  return new TypeError(withCode('H17', message));
}
