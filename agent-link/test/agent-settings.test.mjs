import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceRequest } from '../workspace-protocol.mjs';

function fixture() {
  let seconds;
  const calls = [];
  const workspace = { agentSettings: {
    version: 1,
    get: () => ({ updateIdleWaitSeconds: seconds ?? 300, source: seconds === undefined ? 'default' : 'runtime override', min: 0, max: 3600, restartPending: false }),
    setUpdateIdleWaitSeconds: async value => { calls.push(value); seconds = value; },
  } };
  const request = (input, { config = {}, context = { operatorLocal: true } } = {}) =>
    workspaceRequest(workspace, config, 'operator', 'messages', { action: 'agent-settings', ...input }, context);
  return { calls, request };
}

test('operator reads, sets and resets the update idle wait locally or through an enabled relay', async () => {
  const { calls, request } = fixture();
  assert.equal((await request({ operation: 'get' })).updateIdleWaitSeconds, 300);
  assert.equal((await request({ operation: 'set', updateIdleWaitSeconds: 120 })).updateIdleWaitSeconds, 120);
  const relay = { config: { shareStandalone: true }, context: {} };
  assert.equal((await request({ operation: 'set', updateIdleWaitSeconds: 0 }, relay)).source, 'runtime override');
  assert.equal((await request({ operation: 'set', updateIdleWaitSeconds: null })).source, 'default');
  assert.deepEqual(calls, [120, 0, undefined]);
});

test('agent settings are denied to peers, disabled relays and invalid values', async () => {
  const { calls, request } = fixture();
  for (const options of [{ config: { shareStandalone: true }, context: { inbound: true } }, { context: {} }])
    await assert.rejects(request({ operation: 'set', updateIdleWaitSeconds: 10 }, options), { status: 403 });
  for (const value of [-1, 3601, 1.5, '60', undefined])
    await assert.rejects(request({ operation: 'set', updateIdleWaitSeconds: value }), { status: 403 });
  await assert.rejects(request({ operation: 'other' }), { status: 403 });
  await assert.rejects(workspaceRequest({}, {}, 'operator', 'messages', { action: 'agent-settings', operation: 'get' }, { operatorLocal: true }), { status: 403 });
  assert.deepEqual(calls, []);
});
