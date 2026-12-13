// Combined deployment: the WebUI's own (local) agent behind the chat outbox,
// with a real Workspace agent and the real WebUI HTTP API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../../workspace/service.mjs';
import { WebUIChannel } from '../index.mjs';

async function wait(fn, timeout = 10_000) { const until = Date.now() + timeout; while (!(await fn())) { if (Date.now() > until) throw Error('Condition did not become true'); await new Promise(resolve => setTimeout(resolve, 15)); } }

test('local agent: queued chat is delivered once, survives a WebUI restart and an ingress pause', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chat-outbox-local-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open();
  const received = [];
  const project = await workspace.createProject('operator', { title: 'Project', cwd: home });
  const stream = await workspace.createStream('operator', { title: 'Chat', projectId: project.id });
  const services = { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : undefined };
  let channel;
  const start = async () => { channel = new WebUIChannel({ home, port: 0, services }); await channel.start(async () => {}); };
  await start();
  t.after(async () => { await channel.stop(); await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const api = async (method, route, body) => {
    const res = await fetch(channel.url + '/api/workspace' + route, { method, headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() };
  };
  const status = async id => (await api('GET', '/chat-outbox/' + id)).body;
  const stored = id => workspace.stream('operator', stream.id).messages.filter(message => message.id === id);

  // Ingress not running yet (Core has not attached the delivery callback): queued, not lost.
  const early = { id: randomUUID(), agentId: 'local', streamId: stream.id, text: 'Before ingress' };
  assert.equal((await api('POST', '/chat-outbox', early)).status, 202);
  await wait(async () => (await status(early.id)).attempts >= 1);
  assert.notEqual((await status(early.id)).state, 'delivered');
  // WebUI restart while the message is pending.
  await channel.stop(); await start();
  await workspace.channel.start(async message => { received.push(message); });
  await wait(async () => (await status(early.id)).state === 'delivered');
  assert.equal(received.length, 1); assert.equal(stored(early.id).length, 1);

  // Normal delivery and a stale duplicate.
  const next = { id: randomUUID(), agentId: 'local', streamId: stream.id, text: 'Second' };
  assert.equal((await api('POST', '/chat-outbox', next)).status, 202);
  await wait(async () => (await status(next.id)).state === 'delivered');
  assert.equal((await api('POST', '/chat-outbox', next)).status, 202);
  await new Promise(resolve => setTimeout(resolve, 100));
  // Core delivery ids are `<streamId>:<messageId>`; one admission per message.
  assert.deepEqual(received.map(message => message.id), [early.id, next.id].map(id => `${stream.id}:${id}`));
  // Another principal never sees the operator's messages.
  assert.deepEqual((await api('GET', '/chat-outbox?agentId=local')).body.messages.map(message => message.id).sort(), [early.id, next.id].sort());
});

test('no local agent: chats to "local" are refused before queueing', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'chat-outbox-nolocal-'));
  const channel = new WebUIChannel({ home, port: 0, services: { get: () => undefined }, localAgent: false });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const res = await fetch(channel.url + '/api/workspace/chat-outbox', { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ id: randomUUID(), agentId: 'local', streamId: 's', text: 'x' }) });
  assert.equal(res.status, 404);
  const list = await fetch(channel.url + '/api/workspace/chat-outbox');
  assert.deepEqual((await list.json()).messages, []);
});
