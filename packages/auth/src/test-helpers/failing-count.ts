import type { Connections } from '@marmeon/database';

/** `connections`, except that the first read of `table` after an update of it throws `error`. */
export function failingCount(connections: Connections, table: string, error: Error) {
  const state = { updated: false, thrown: 0 };
  const proxied: Connections = new Proxy(connections, {
    get(object, key) {
      const value = Reflect.get(object, key);

      if (typeof value !== 'function') return value;
      if (key !== 'get') return value.bind(object);

      return (...args: unknown[]) =>
        new Proxy(value.apply(object, args), {
          get(handle, name) {
            const member = Reflect.get(handle, name);

            if (typeof member !== 'function') return member;

            return (...rest: unknown[]) => {
              if (rest[0] === table) {
                if (name === 'updateTable') state.updated = true;
                if (name === 'selectFrom' && state.updated && state.thrown === 0) {
                  state.thrown++;
                  throw error;
                }
              }

              return member.apply(handle, rest);
            };
          },
        });
    },
  });

  return { proxied, state };
}
