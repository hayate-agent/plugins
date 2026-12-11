import test from 'node:test';
import assert from 'node:assert/strict';
import { hubModelTool } from '../model-tool.mjs';

test('exact configured host session binds principal, never model input', async () => {
  const calls = [];
  const tool = hubModelTool({ list(owner) { calls.push(owner); return []; } }, { 'workspace:one': 'alice' });
  assert.deepEqual(JSON.parse(await tool.execute({ action: 'list', owner: 'bob' }, { sessionKey: 'workspace:one' })), { agents: [] });
  assert.deepEqual(calls, ['alice']);
  await assert.rejects(tool.execute({ action: 'list' }, { sessionKey: 'workspace:one:child' }), /not enabled/);
  await assert.rejects(tool.execute({ action: 'list' }), /not enabled/);
});
test('request forwards signal once and never exposes adapter diagnostics', async () => {
  let calls = 0;
  const controller = new AbortController();
  const tool = hubModelTool({ async request(owner, id, capability, input, signal) {
    calls++; assert.equal(owner, 'alice'); assert.equal(id, 'peer'); assert.equal(capability, 'messages');
    assert.deepEqual(input, { action: 'send' }); assert.equal(signal, controller.signal);
    throw Error('token=DO-NOT-EXPOSE');
  } }, { session: 'alice' });
  await assert.rejects(tool.execute({ action: 'request', agentId: 'peer', capability: 'messages', input: { action: 'send' } }, { sessionKey: 'session', signal: controller.signal }), error => /outcome may be unknown/.test(error.message) && !error.message.includes('DO-NOT-EXPOSE'));
  assert.equal(calls, 1);
  controller.abort();
  await assert.rejects(tool.execute({ action: 'request', agentId: 'peer', capability: 'messages', input: {} }, { sessionKey: 'session', signal: controller.signal }));
  assert.equal(calls, 1);
});
test('reject malformed bindings and requests without invoking adapter', async () => {
  assert.throws(() => hubModelTool({}, []), /must map/);
  assert.throws(() => hubModelTool({}, { session: '' }), /must map/);
  const tool = hubModelTool({ request() { assert.fail('must not dispatch'); } }, { session: 'alice' });
  await assert.rejects(tool.execute({ action: 'request', agentId: 'peer', capability: 'messages', input: [] }, { sessionKey: 'session' }), /Invalid/);
});
