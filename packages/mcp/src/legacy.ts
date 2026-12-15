import { LEGACY_VERSIONS } from './protocol/constants.ts';
import type { JsonObject } from './json.ts';
import { capabilitiesOf, instructionsOf } from './methods/discover.ts';
import { resourceMethods } from './methods/resources.ts';
import { toolMethods } from './methods/tools.ts';
import { answered, type Method } from './methods/types.ts';

/** `initialize` of the 2025 revisions: the version the client asked for when this endpoint speaks it, else the newest; no session. */
const initialize: Method = ({ settings, registry, params }) => {
  const asked = params.protocolVersion;

  return answered({
    protocolVersion: typeof asked === 'string' && LEGACY_VERSIONS.includes(asked) ? asked : LEGACY_VERSIONS[0]!,
    capabilities: capabilitiesOf(registry),
    serverInfo: {
      name: settings.name,
      ...(settings.title === undefined ? {} : { title: settings.title }),
      version: settings.version,
    },
    instructions: instructionsOf(settings),
  });
};

const ping: Method = () => answered({});

/** The methods a 2025-era request may call, by name; the modern ones are the same functions. */
const table: ReadonlyMap<string, Method> = new Map(Object.entries({ initialize, ping, ...toolMethods, ...resourceMethods }));

/** The method for `name` in the 2025 era, or `undefined`. */
export function legacyMethodOf(name: string): Method | undefined {
  return table.get(name);
}

/** The result as the 2025 revisions know it: no result type and no cache hints. */
export function shapeLegacy(result: JsonObject): JsonObject {
  const { resultType: _type, ttlMs: _ttl, cacheScope: _scope, ...rest } = result;

  return rest;
}
