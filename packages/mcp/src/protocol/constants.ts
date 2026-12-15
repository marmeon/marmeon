/** Protocol revisions served with per-request metadata and no initialization handshake. */
export const MODERN_VERSIONS: readonly string[] = Object.freeze(['2026-07-28']);

/** Revisions that start with `initialize`; this endpoint serves them without sessions. */
export const LEGACY_VERSIONS: readonly string[] = Object.freeze(['2025-11-25', '2025-06-18']);

/** Whether `classify` hands legacy calls on instead of rejecting them. */
export const LEGACY_ENABLED = true;

/** Every revision the endpoint speaks, the modern one first. */
export const ALL_VERSIONS: readonly string[] = Object.freeze([...MODERN_VERSIONS, ...LEGACY_VERSIONS]);

export const META_PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const META_CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
export const META_CLIENT_INFO = 'io.modelcontextprotocol/clientInfo';
export const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export const HEADER_PROTOCOL_VERSION = 'mcp-protocol-version';
export const HEADER_METHOD = 'mcp-method';
export const HEADER_NAME = 'mcp-name';

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;
export const INTERNAL_ERROR = -32603;
export const HEADER_MISMATCH = -32020;
export const UNSUPPORTED_PROTOCOL_VERSION = -32022;
/** Resource not found; only the legacy revisions use it, 2026-07-28 must not emit it. */
export const LEGACY_RESOURCE_NOT_FOUND = -32002;

/** Methods the modern dispatch table answers. */
export const MODERN_METHODS: readonly string[] = Object.freeze([
  'server/discover',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/read',
  'resources/templates/list',
]);
