/** Columns a table must have for the code to run; readiness is red until the migrations describe them (on a `managed: false` connection: until the database has them). */
export interface TableRequirement {
  readonly connection: string;
  readonly table: string;
  readonly columns: readonly string[];
  /** Columns that must be marked `.secret()` in the migrations: readiness is red while a migration leaves one unmarked. Not checked on a `managed: false` connection, whose migrations Marmeon does not know. */
  readonly secrets?: readonly string[];
  /** Only checked when the table exists: an app that never made it (the feature is unused) stays ready, one with a table that lacks a column does not. */
  readonly whenPresent?: true;
}

/**
 * The tables the packages need columns of, per connection. A package registers its requirement when its database driver is the
 * one in use; readiness compares them with the schema the migration files describe, and on a `managed: false` connection with the
 * database's catalog. See `docs/package-tables.md#tables`.
 *
 * A singleton of the `DatabaseServiceProvider`: take it with `container.make(SchemaRequirements)` once `container.has(Connections)`.
 */
export class SchemaRequirements {
  readonly #requirements: TableRequirement[] = [];

  /** @internal Packages take the instance from the container. */
  constructor() {}

  /** Registers a table the package reads or writes; readiness checks it as {@link TableRequirement} describes. */
  require(requirement: TableRequirement): void {
    this.#requirements.push(requirement);
  }

  /** Every requirement registered so far, in the order of registration. */
  all(): readonly TableRequirement[] {
    return this.#requirements;
  }
}
