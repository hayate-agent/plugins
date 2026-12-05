import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

test('host lifecycle reaches local state, relayed discovery and conversation pages without Matrix', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-lifecycle-'));
  const service = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await service.open();
  t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await service.createStream('operator', { title: 'Peter' });
  let lifecycle = { core: { version: '1', revision: 'abc' }, startedAt: 1000, state: 'running' };
  service.lifecycle = () => structuredClone(lifecycle);
  assert.deepEqual(service.snapshot('operator').lifecycle, lifecycle);
  const list = await workspaceRequest(service, { shareStandalone: true }, 'operator', 'streams', { action: 'list' });
  assert.deepEqual(list.lifecycle, lifecycle);
  const page = await workspaceRequest(service, { shareStandalone: true }, 'operator', 'messages', { action: 'read', streamId: stream.id });
  assert.deepEqual(page.lifecycle, lifecycle);
  lifecycle = { ...lifecycle, update: { phase: 'preparing', updatedAt: 2000 } };
  assert.deepEqual(service.page('operator', stream.id).lifecycle, lifecycle);
  await assert.rejects(() => workspaceRequest(service, { shareStandalone: false }, 'operator', 'messages', { action: 'read', streamId: stream.id }));
});

test('agent selection takes precedence over stale per-chat choice and usage', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-preference-'));
  const service = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await service.open();
  t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await service.createStream('operator', {});
  let preference = { model: 'anthropic/opus', thinking: 'high' };
  service.hostModels = { list: async () => [{ ref: 'anthropic/opus', reasoning: ['high'] }], selection: () => preference };
  await service.store.change(data => { data.streams[0].choice = { model: 'openai/default', thinking: 'low' }; });
  assert.deepEqual((await service.models('operator', stream.id)).current, preference);
  assert.equal(service.stream('operator', stream.id).usage.model, preference.model);
  preference = { model: 'anthropic/opus', thinking: 'off' };
  assert.equal(service.stream('operator', stream.id).usage.thinkingLevel, 'off');
});
