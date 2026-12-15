import { discover } from './methods/discover.ts';
import { resourceMethods } from './methods/resources.ts';
import { toolMethods } from './methods/tools.ts';
import type { Method } from './methods/types.ts';

/** The methods a modern request may call, by name; a name that is not an own key of this map is unknown. */
const table: ReadonlyMap<string, Method> = new Map(
  Object.entries({ 'server/discover': discover, ...toolMethods, ...resourceMethods }),
);

/** The method for `name`, or `undefined` when the table has none. */
export function methodOf(name: string): Method | undefined {
  return table.get(name);
}
