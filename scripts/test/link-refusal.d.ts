/** Every entry below `directory` by relative path: a file's content, a link's target (never followed), or `directory`. */
export function tree(directory: string, prefix?: string): Record<string, string>;

/** Makes `modules/system/migrations` of the app a link out of it, and returns the directory it leads to. */
export function migrationsLinkedOut(root: string): string;

/** What a `make:*-table` command says about {@link migrationsLinkedOut}. */
export const MIGRATIONS_LINKED_OUT: string;
