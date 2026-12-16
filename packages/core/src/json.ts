/** A JSON value: what `JSON.parse` gives back, without `undefined`, functions or class instances. */
export type JsonValue = string | number | boolean | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };
/** An object of JSON values. */
export type JsonObject = { readonly [key: string]: JsonValue };
/** A JSON Schema as a plain JSON object: `toJsonSchema()` of @marmeon/validation writes one, an MCP tool advertises one. */
export type JsonSchema = JsonObject;
