import type { Container, ServiceProvider } from '@marmeon/core';
import { HandbookMcp, SearchHandbook } from './mcp.ts';

export class HandbookServiceProvider implements ServiceProvider {
  register(container: Container): void {
    HandbookMcp.register(container, { tools: [SearchHandbook] });
  }
}
