import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

// Messenger-style actions on a Hayate agent's chat: Forward = a new chat that ends WITH the chosen message (any role);
// Delete = cut the chat at a message, in the same chat, and the agent continues from what remains.
async function setup(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'rewind-'));
  const delivered = [];
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async input => { delivered.push(input); });
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Chat' });
  const ids = [randomUUID(), randomUUID()];
  await workspace.submit('operator', stream.id, { id: ids[0], text: 'first question' });
  await workspace.channel.send({ target: stream.id }, 'first answer');
  await workspace.submit('operator', stream.id, { id: ids[1], text: 'second question' });
  await workspace.channel.send({ target: stream.id }, 'second answer');
  delivered.length = 0;
  const messages = () => workspace.stream('operator', stream.id).messages;
  return { workspace, stream, delivered, messages, ids, answer: n => messages().filter(m => m.role === 'assistant')[n] };
}

test('a submission arriving during host rewind is admitted only after the cut and is never deleted', async t => {
  const { workspace, stream, messages, ids } = await setup(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const delivered = [];
  await workspace.channel.start(async input => {
    delivered.push(input);
    if (input.text === '/new') { entered.resolve(); await release.promise; }
  });
  t.after(() => release.resolve());
  const rewinding = workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: ids[1] });
  await entered.promise;
  const id = randomUUID();
  const sending = workspace.submit('operator', stream.id, { id, text: 'arrived during reset' });
  assert.equal(messages().some(message => message.id === id), false, 'not persisted against the old host context');
  release.resolve();
  await rewinding; await sending;
  assert.deepEqual(delivered.map(input => input.text), ['/new', 'arrived during reset']);
  assert.equal(messages().at(-1).id, id);
  assert.equal(messages().at(-1).accepted, true);
  assert.equal(messages().some(message => message.id === ids[1]), false);
});

test('a reaction during host reset cannot start a turn against history being cut', async t => {
  const { workspace, stream, ids } = await setup(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const delivered = [];
  await workspace.channel.start(async input => {
    delivered.push(input);
    if (input.text === '/new') { entered.resolve(); await release.promise; }
  });
  const rewinding = workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: ids[1] });
  await entered.promise;
  const reacting = workspace.reactToMessage('operator', stream.id, { messageId: ids[1], emoji: '🤔' });
  const refused = assert.rejects(reacting, /not part of this chat/);
  release.resolve(); await rewinding; await refused;
  assert.deepEqual(delivered.map(input => input.text), ['/new'], 'no turn for a deleted target');
});

test('Forward from any message: the new chat ends WITH that message, nothing is prefilled, the original stays', async t => {
  const { workspace, stream, answer, messages } = await setup(t);
  const before = messages().length;
  const fork = await workspace.forkStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: answer(0).id, at: true });
  assert.deepEqual(fork.messages.map(m => m.text), ['first question', 'first answer']);
  assert.equal(fork.text, '', 'the composer of the new chat starts empty');
  assert.equal(messages().length, before, 'the original is unchanged');
  const key = randomUUID();
  const again = await workspace.forkStream('operator', stream.id, { idempotencyKey: key, entryId: answer(0).id, at: true });
  assert.equal((await workspace.forkStream('operator', stream.id, { idempotencyKey: key, entryId: answer(0).id, at: true })).id, again.id, 'a retry is the same fork');
  await assert.rejects(workspace.forkStream('operator', stream.id, { idempotencyKey: key, entryId: answer(0).id }), /identity conflict/, 'same key, other meaning');
  await assert.rejects(workspace.forkStream('operator', stream.id, { idempotencyKey: randomUUID(), at: true }), /Invalid message/);
  await assert.rejects(workspace.forkStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: answer(0).id, at: 'yes' }), /Invalid message/);
  // the old behaviour stays: before an agent message is refused, before a user message prefills its text
  await assert.rejects(workspace.forkStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: answer(0).id }), /Only your own messages/);
});

test('Delete from here cuts the chat in place, resets the agent and keeps what remains as its context', async t => {
  const { workspace, stream, delivered, messages, ids } = await setup(t);
  const key = randomUUID();
  const result = await workspace.rewindStream('operator', stream.id, { idempotencyKey: key, entryId: ids[1] });
  assert.equal(result.rewound, true); assert.equal(result.removed, 2);
  assert.deepEqual(messages().map(m => m.text), ['first question', 'first answer']);
  assert.deepEqual(delivered.map(d => d.text), ['/new'], 'the host conversation is reset so the agent forgets what was deleted');
  assert.equal(delivered[0].sender, 'operator');
  // the next turn carries the remaining history as context
  const stored = workspace.store.read().streams.find(s => s.id === stream.id);
  assert.deepEqual(JSON.parse(stored.forkContext), [{ role: 'user', text: 'first question' }, { role: 'assistant', text: 'first answer' }]);
  // a retry with the same key does nothing more
  delivered.length = 0;
  assert.deepEqual(await workspace.rewindStream('operator', stream.id, { idempotencyKey: key, entryId: ids[1] }), { rewound: true, repeated: true });
  assert.equal(delivered.length, 0);
});

test('Delete from the first message empties the chat and leaves no stale context', async t => {
  const { workspace, stream, messages, ids } = await setup(t);
  await workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: ids[0] });
  assert.deepEqual(messages(), []);
  assert.equal('forkContext' in workspace.store.read().streams.find(s => s.id === stream.id), false);
});

test('Delete is refused while the agent works, for an unknown message, for a peer and with a bad key; nothing changes then', async t => {
  const { workspace, stream, delivered, messages, ids } = await setup(t);
  const count = messages().length;
  assert.deepEqual(await workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: 'nope' }), { refused: 'unknown-message' });
  await assert.rejects(workspace.rewindStream('operator', stream.id, { idempotencyKey: 'not-a-uuid', entryId: ids[1] }), /UUID/);
  await assert.rejects(workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID() }), /Invalid message/);
  await assert.rejects(workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: ids[1] }, { peer: true }), /operator-only/);
  await workspace.channel.typing({ target: stream.id }, true);
  assert.deepEqual(await workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: ids[1] }), { refused: 'busy' });
  assert.equal(messages().length, count, 'nothing was cut'); assert.equal(delivered.length, 0, 'nothing was reset');
});

test('the context of the next turn is bounded: a delete trims the oldest part instead of failing', async t => {
  const { workspace, stream, ids } = await setup(t);
  for (let i = 0; i < 3; i++) await workspace.channel.send({ target: stream.id }, `${'x'.repeat(60_000)}${i}`);
  const last = randomUUID(); await workspace.submit('operator', stream.id, { id: last, text: 'last' });
  const result = await workspace.rewindStream('operator', stream.id, { idempotencyKey: randomUUID(), entryId: last });
  assert.equal(result.contextTrimmed, true);
  const context = JSON.parse(workspace.store.read().streams.find(s => s.id === stream.id).forkContext);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 120_000); assert.ok(context.at(-1).text.endsWith('2'), 'the newest part is kept');
});

test('the agent announces both features and the Agent-Link protocol carries fork-at and rewind', async t => {
  const { workspace, stream, answer, messages, ids } = await setup(t);
  const config = { projects: {}, shareStandalone: true };
  const listed = await workspaceRequest(workspace, config, 'operator', 'streams', { action: 'list' });
  assert.ok(listed.features.includes('fork-at-message-v1') && listed.features.includes('rewind-from-message-v1'));
  const fork = await workspaceRequest(workspace, config, 'operator', 'streams', { action: 'fork', streamId: stream.id, entryId: answer(1).id, at: true, idempotencyKey: randomUUID() });
  assert.equal(fork.messages.length, 4);
  const cut = await workspaceRequest(workspace, config, 'operator', 'streams', { action: 'rewind', streamId: stream.id, entryId: ids[1], idempotencyKey: randomUUID() });
  assert.equal(cut.rewound, true); assert.equal(messages().length, 2);
});

test('the local WebUI route (Peter) forks at a message and deletes from a message through the same service functions', async t => {
  const { WebUIChannel } = await import('../../dashboard-api/index.mjs');
  const { workspace, stream, answer, messages, ids } = await setup(t);
  const home = await mkdtemp(path.join(os.tmpdir(), 'rewind-web-'));
  const channel = new WebUIChannel({ home, port: 0, services: { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : undefined } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const post = (route, body) => fetch(channel.url + '/api/workspace' + route, { method: 'POST', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const forked = await post(`/streams/${stream.id}/fork`, { idempotencyKey: randomUUID(), entryId: answer(0).id, at: true });
  assert.equal(forked.status, 201); assert.equal((await forked.json()).messages.length, 2);
  const cut = await post(`/streams/${stream.id}/rewind`, { idempotencyKey: randomUUID(), entryId: ids[1] });
  assert.equal(cut.status, 200); assert.equal((await cut.json()).rewound, true); assert.equal(messages().length, 2);
});

test('the local capability flag follows the service', async t => {
  const { WorkspaceHTTP } = await import('../../dashboard-api/workspace-http.mjs');
  const { workspace } = await setup(t);
  const make = (implementation, localAgent = true) => new WorkspaceHTTP({ get: name => name === 'workspaces' ? { version: 1, implementation } : undefined }, { localAgent });
  assert.equal(make(workspace).capabilities()['local-message-actions-v1'], 1);
  assert.equal(make({ ...workspace }).capabilities()['local-message-actions-v1'], null, 'a workspace without rewind does not claim it');
  assert.equal(make(workspace, false).capabilities()['local-message-actions-v1'], null, 'no local agent, no local actions');
});
