import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebUIChannel } from '../index.mjs';
import { Workspace } from '../../workspace/service.mjs';

// An agent's OWN dashboard offers the same controls as a relayed agent (neutral features, one set for both): orders list and control,
// stop the running turn, model and reasoning of a chat. No difference between "relay" and "local" except the transport.
async function fixture(t, { localAgent = true, models = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'local-controls-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  const delivered = [];
  await workspace.open(); await workspace.channel.start(async message => { delivered.push(message); });
  if (models) workspace.hostModels = { list: async () => [{ ref: 'p/fast', reasoning: ['low', 'high'] }, { ref: 'p/slow', reasoning: [] }] };
  const channel = new WebUIChannel({ home, port: 0, localAgent, services: { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : undefined } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const base = channel.url + '/api/workspace';
  const get = route => fetch(base + route);
  const post = (route, body) => fetch(base + route, { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const stream = await workspace.createStream('operator', { title: 'Work' });
  return { workspace, channel, get, post, stream, delivered };
}

test('own dashboard announces the neutral controls only when the agent can do them', async t => {
  const f = await fixture(t);
  const caps = await (await f.get('/capabilities')).json();
  assert.equal(caps['local-delivery-mode-v1'], null, 'older host must not advertise unsupported delivery modes');
  f.workspace.deliveryModes = true;
  assert.equal((await (await f.get('/capabilities')).json())['local-delivery-mode-v1'], 1);
  for (const name of ['local-orders-v1', 'local-order-control-v1', 'local-turn-control-v1', 'local-model-v1']) assert.equal(caps[name], 1, name);
  const bare = await fixture(t, { models: false });
  const bareCaps = await (await bare.get('/capabilities')).json();
  assert.equal(bareCaps['local-model-v1'], null, 'no host models: no model picker'); assert.equal(bareCaps['local-turn-control-v1'], 1);
  const none = await fixture(t, { localAgent: false });
  const noneCaps = await (await none.get('/capabilities')).json();
  for (const name of ['local-orders-v1', 'local-order-control-v1', 'local-turn-control-v1', 'local-model-v1', 'local-delivery-mode-v1']) assert.equal(noneCaps[name], null, name);
});

test('own dashboard: stop the running turn like /stop', async t => {
  const f = await fixture(t);
  const answer = await f.post(`/streams/${f.stream.id}/stop`);
  assert.equal(answer.status, 200); assert.deepEqual(await answer.json(), { stopped: true });
  assert.equal(f.delivered.at(-1).text, '/stop'); assert.equal(f.delivered.at(-1).sender, 'operator');
  assert.ok((await f.post('/streams/not-a-stream/stop')).status >= 400);
  assert.ok((await f.get(`/streams/${f.stream.id}/stop`)).status >= 400, 'stop is a write: no GET');
});

test('own dashboard: orders of all chats, and control of one order only when the Core offers that action', async t => {
  const f = await fixture(t);
  assert.deepEqual(await (await f.get('/orders')).json(), { orders: [], total: 0 });
  const refused = await f.post(`/streams/${f.stream.id}/orders/o-1`, { op: 'stop' });
  assert.equal(refused.status, 200); assert.deepEqual(await refused.json(), { refused: 'unknown-order' }, 'an order the Core does not list is refused, nothing delivered');
  assert.equal((await f.post(`/streams/${f.stream.id}/orders/o-1`, { op: 'explode' })).status >= 400, true);
  assert.deepEqual(await (await f.post(`/streams/${f.stream.id}/orders/${'x'.repeat(80)}`, { op: 'stop' })).json(), { refused: 'unknown-order' }, 'an oversized id is refused like any unknown one');
  assert.equal(f.delivered.filter(m => m.text.startsWith('/orders')).length, 0);
  assert.ok((await f.get(`/streams/${f.stream.id}/orders/o-1`)).status >= 400, 'control is a write: no GET');
});

test('own dashboard: models of a chat and the choice for this chat only from the offered list', async t => {
  const f = await fixture(t);
  const listed = await (await f.get(`/streams/${f.stream.id}/models`)).json();
  assert.deepEqual(listed.models.map(m => m.ref), ['p/fast', 'p/slow']); assert.deepEqual(listed.models[0].reasoning, ['low', 'high']);
  // An unused chat keeps the choice as its OWN settings: no operator command, so other chats keep the agent-wide selection.
  const fresh = await f.post(`/streams/${f.stream.id}/model`, { model: 'p/fast', thinking: 'high' });
  assert.equal(fresh.status, 200); assert.deepEqual((await fresh.json()).current, { model: 'p/fast', thinking: 'high' });
  assert.equal(f.delivered.length, 0, 'a new chat needs no operator command');
  // A chat in use is switched with the same operator command as typed in the chat.
  const used = await f.workspace.createStream('operator', { title: 'Used' });
  await f.workspace.store.change(data => { data.streams.find(item => item.id === used.id).messages.push({ id: 'earlier', role: 'user', text: 'earlier', at: Date.now() }); });
  const chosen = await f.post(`/streams/${used.id}/model`, { model: 'p/fast', thinking: 'high' });
  assert.equal(chosen.status, 200);
  assert.ok(f.delivered.some(m => /^\/model/.test(m.text)), 'delivered as the operator command');
  const before = f.delivered.length;
  assert.deepEqual(await (await f.post(`/streams/${f.stream.id}/model`, { model: 'p/unknown' })).json(), { refused: 'unknown-model' });
  assert.deepEqual(await (await f.post(`/streams/${f.stream.id}/model`, { model: 'p/slow', thinking: 'high' })).json(), { refused: 'unsupported-reasoning' }, 'a level the model does not support');
  assert.equal(f.delivered.length, before, 'a refused choice delivers nothing');
  assert.ok((await f.post(`/streams/${f.stream.id}/model`, { model: 'p/fast', extra: 1 })).status >= 400, 'unknown fields refused');
  const bare = await fixture(t, { models: false });
  assert.ok((await bare.get(`/streams/${bare.stream.id}/models`)).status >= 400);
  const none = await fixture(t, { localAgent: false });
  assert.equal((await none.post(`/streams/${none.stream.id}/stop`)).status, 409);
  assert.equal((await none.get('/orders')).status, 409);
});
