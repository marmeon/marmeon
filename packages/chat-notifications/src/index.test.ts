import { describe, expect, it } from 'vitest';
import { ChatDriverError } from './errors.ts';
import * as entry from './index.ts';

describe('the package entry', () => {
  it('exports the service, the job, the errors and the escape helpers and nothing internal', () => {
    expect(Object.keys(entry).sort()).toEqual([
      'ChatConfig',
      'ChatDeliveryError',
      'ChatDriverError',
      'ChatError',
      'ChatNotifier',
      'ChatServiceProvider',
      'ChatSetupError',
      'SendQueuedChatMessage',
      'escapeDiscordMarkdown',
      'escapeSlackText',
    ]);
    expect(entry.ChatDeliveryError.prototype).toBeInstanceOf(entry.ChatError);
    expect(entry.ChatDriverError.prototype).toBeInstanceOf(entry.ChatError);
    // the class the package throws, not a copy of the same name: an app tells a driver failure by instanceof
    expect(entry.ChatDriverError).toBe(ChatDriverError);
  });
});
