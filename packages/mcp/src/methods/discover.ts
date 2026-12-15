import { ALL_VERSIONS } from '../protocol/constants.ts';
import type { McpRegistry, ServerSettings } from '../define-server.ts';
import { MCP_DATA_NOTICE } from '../tools.ts';
import { answered, type Method } from './types.ts';

/** What the server offers: tools always, resources when it registered any. */
export const capabilitiesOf = (registry: McpRegistry) => ({
  tools: {},
  ...(registry.resources === undefined ? {} : { resources: {} }),
});

/** The server's own instructions, followed by the notice that results are data. */
export const instructionsOf = (settings: ServerSettings): string =>
  settings.instructions === undefined ? MCP_DATA_NOTICE : `${settings.instructions}\n\n${MCP_DATA_NOTICE}`;

/** `server/discover`: the versions of both eras, the capabilities and the instructions, for this caller only (`private`, never cached). */
export const discover: Method = ({ settings, registry }) =>
  answered({
    supportedVersions: [...ALL_VERSIONS],
    capabilities: capabilitiesOf(registry),
    instructions: instructionsOf(settings),
    ttlMs: 0,
    cacheScope: 'private',
  });
