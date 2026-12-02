import test from 'node:test';
import assert from 'node:assert/strict';
import { validateAgentRead } from '../workspace-http.mjs';
test('neutral session selection reads are allowed; selection and controls stay mutations', () => {
 for (const action of ['sessions', 'pi-chats']) {
  for (const operation of ['list', 'preview']) assert.doesNotThrow(() => validateAgentRead('messages', { action, operation }));
  for (const operation of ['set', 'rename', 'delete']) assert.throws(() => validateAgentRead('messages', { action, operation }), /Read-only/);
 }
 for (const action of ['changes', 'work', 'work-step']) assert.doesNotThrow(() => validateAgentRead('messages', { action, streamId: 'session' }));
 assert.doesNotThrow(() => validateAgentRead('streams', { action: 'directories' }));
 for (const action of ['dialog-answer', 'stop', 'send']) assert.throws(() => validateAgentRead('messages', { action }), /Read-only/);
 assert.throws(() => validateAgentRead('streams', { action: 'sessions', operation: 'list' }), /Read-only/);
});
