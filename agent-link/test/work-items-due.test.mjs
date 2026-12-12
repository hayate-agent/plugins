import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workspaceRequest } from '../workspace-protocol.mjs';

function fixture() {
  let stored = { enabled: false, time: '09:00' };
  const patches = [];
  const workspace = { workItemsDue: {
    get: () => structuredClone(stored),
    async set(patch) {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw Error('Settings patch must be an object');
      if (patch.time === 'bad') throw Error('time must be HH:MM');
      patches.push(patch); stored = { ...stored, ...patch }; return structuredClone(stored);
    },
  } };
  const request = (input, { config = {}, context = { operatorLocal: true } } = {}) =>
    workspaceRequest(workspace, config, 'operator', 'messages', { action: 'work-items-due', ...input }, context);
  return { patches, request, workspace };
}

test('operator reads and writes the due settings of the agent locally or through an enabled relay', async () => {
  const { patches, request } = fixture();
  assert.deepEqual(await request({ operation: 'get' }), { settings: { enabled: false, time: '09:00' } });
  assert.equal((await request({ operation: 'set', patch: { enabled: true } })).settings.enabled, true);
  const relay = { config: { shareStandalone: true }, context: {} };
  assert.equal((await request({ operation: 'set', patch: { time: '08:30' } }, relay)).settings.time, '08:30');
  assert.deepEqual(patches, [{ enabled: true }, { time: '08:30' }]);
});

test('invalid settings are a 400 that carries the plugin message', async () => {
  const { patches, request } = fixture();
  await assert.rejects(request({ operation: 'set', patch: { time: 'bad' } }), { status: 400, message: 'time must be HH:MM' });
  await assert.rejects(request({ operation: 'set', patch: [] }), { status: 400 });
  assert.deepEqual(patches, []);
});

test('due settings are denied to peers, disabled relays, unknown operations and agents without the plugin', async () => {
  const { patches, request } = fixture();
  for (const options of [{ config: { shareStandalone: true }, context: { inbound: true } }, { context: {} }]) {
    await assert.rejects(request({ operation: 'get' }, options), { status: 403 });
    await assert.rejects(request({ operation: 'set', patch: { enabled: true } }, options), { status: 403 });
  }
  await assert.rejects(request({ operation: 'other' }), { status: 403 });
  await assert.rejects(workspaceRequest({}, {}, 'operator', 'messages', { action: 'work-items-due', operation: 'get' }, { operatorLocal: true }), { status: 403 });
  assert.deepEqual(patches, []);
});

test('the feature is announced only to the operator and only while the plugin offers the settings', async () => {
  const { workspace } = fixture();
  const features = async (ws, context) => (await workspaceRequest({ snapshot: () => ({ projects: [], streams: [] }), ...ws }, {}, 'operator', 'streams', { action: 'list' }, context)).features;
  assert.ok((await features(workspace, { operatorLocal: true }))?.includes('work-items-due-v1'));
  assert.ok(!(await features({}, { operatorLocal: true }))?.includes('work-items-due-v1'));
  assert.ok(!(await features(workspace, { inbound: true }))?.includes('work-items-due-v1'));
});
