import { defineRoutes } from '@marmeon/http';
import { HandbookMcp } from './mcp.ts';

// Loaded into the stateless `api` group under /api: `POST /api/handbook/mcp`, for the tokens of the app's `api` guard. The
// endpoint checks the token itself, and each tool names the scopes it needs.
export default defineRoutes((Route) => HandbookMcp.routes({ path: '/handbook/mcp' }).register(Route));
