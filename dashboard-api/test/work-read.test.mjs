import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAgentRead } from '../workspace-http.mjs';

// PI hosts list the work of a chat (steps, router and subagent runs). It is a read: the browser may fetch it live, never as a command.
test('the work list of a chat is a read-only agent operation, and only on messages', () => {
  assert.doesNotThrow(() => validateAgentRead('messages', { action: 'work', streamId: 's1' }));
  for (const capability of ['projects', 'streams', 'activity']) assert.throws(() => validateAgentRead(capability, { action: 'work', streamId: 's1' }), { status: 405 });
  assert.throws(() => validateAgentRead('messages', { action: 'work-start', streamId: 's1' }), { status: 405 });
});
