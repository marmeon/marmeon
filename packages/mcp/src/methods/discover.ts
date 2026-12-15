import { MODERN_VERSIONS } from '../protocol/constants.ts';
import { MCP_DATA_NOTICE } from '../tools.ts';
import { answered, type Method } from './types.ts';

/** `server/discover`: the versions, the capabilities and the instructions, for this caller only (`private`, never cached). */
export const discover: Method = ({ settings, registry }) =>
  answered({
    supportedVersions: [...MODERN_VERSIONS],
    capabilities: { tools: {}, ...(registry.resources === undefined ? {} : { resources: {} }) },
    instructions: settings.instructions === undefined ? MCP_DATA_NOTICE : `${settings.instructions}\n\n${MCP_DATA_NOTICE}`,
    ttlMs: 0,
    cacheScope: 'private',
  });
