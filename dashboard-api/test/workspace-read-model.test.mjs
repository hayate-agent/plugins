// Integration tests of the persistent workspace read model, without a browser:
// backend sync from agents through hub/relay into WorkspaceStorage, the stored
// first view over HTTP, offline/slow agents, restart, access separation and dedup.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { WebUIChannel } from '../index.mjs';
import { createWorkspaceReadModel } from '../workspace-read-model.mjs';
import { createWorkspaceStorage } from '../workspace-storage/factory.mjs';
import { createMemoryWorkspaceStorage } from '../workspace-storage/memory.mjs';
import { fakeAgent, fakeHub, fakeRelay, servicesFor, until } from './support/read-model-fixture.mjs';

const quiet = { log: () => {} };
const fast = { debounceMs: 5, retryBaseMs: 20, retryMaxMs: 40, refreshMs: 60_000, sweepMs: 60_000, requestTimeoutMs: 500, ...quiet };
const texts = page => page.messages.map(message => message.text);

async function world(t, { storage = createMemoryWorkspaceStorage(), options = {} } = {}) {
  const hub = fakeHub(), relay = fakeRelay(hub);
  const alpha = fakeAgent({ name: 'Alpha' });
  alpha.project('p1', 'Project one'); alpha.stream('s1', { title: 'First chat', projectId: 'p1' }); alpha.stream('s2', { title: 'Second chat' });
  alpha.append('s1', 'user', 'hello'); alpha.append('s1', 'assistant', 'hi there'); alpha.append('s2', 'user', 'other chat');
  hub.register('operator', 'alpha', alpha);
  await storage.initialize();
  const model = createWorkspaceReadModel({ storage, services: servicesFor(hub, relay), ...fast, ...options });
  t.after(() => model.stop().catch(() => {}));
  return { hub, relay, alpha, storage, model };
}

test('initial sync stores agents, projects, chats and messages without any browser', async t => {
  const { model, alpha } = await world(t);
  await model.start();
  await until(() => model.status('alpha')?.status === 'online', { label: 'initial sync' });
  const roster = await model.agents('operator');
  assert.deepEqual(roster.map(agent => [agent.id, agent.stored, agent.status, agent.connected]), [['alpha', true, 'online', true]]);
  const snapshot = await model.snapshot('operator', 'alpha');
  assert.deepEqual(snapshot.projects.map(project => project.title), ['Project one']);
  assert.deepEqual(snapshot.streams.map(stream => stream.title).sort(), ['First chat', 'Second chat']);
  assert.ok(snapshot.streams.every(stream => stream.activity === null), 'live activity is never persisted');
  assert.deepEqual(texts(await model.messages('operator', 'alpha', 's1')), ['hello', 'hi there']);
  // Only allowlisted read actions reached the agent.
  assert.ok(alpha.calls.every(call => ['streams:list', 'projects:list', 'messages:read'].includes(`${call.capability}:${call.action}`)));
});

test('agent events are stored live, duplicates are ignored and a gap or reset resynchronizes', async t => {
  const { model, alpha, relay, storage } = await world(t);
  await model.start();
  await until(() => model.status('alpha')?.status === 'online', { label: 'initial sync' });
  await model.idle();

  // Contiguous entry.appended: stored by push, no extra page read needed for the message.
  const { envelope } = alpha.append('s1', 'assistant', 'pushed live');
  relay.event('alpha', envelope);
  await until(async () => texts(await model.messages('operator', 'alpha', 's1')).includes('pushed live'), { label: 'pushed message' });

  // Redelivery of the same envelope (relay retry / second subscriber): no duplicate row, no extra batch.
  const before = (await storage.getSyncState('alpha')).cursor;
  assert.equal(await model.ingest('operator', 'alpha', envelope), 'duplicate');
  assert.deepEqual((await storage.getSyncState('alpha')).cursor, before);
  assert.equal(texts(await model.messages('operator', 'alpha', 's1')).filter(text => text === 'pushed live').length, 1);

  // Gap: two events were dropped by the relay budget; the third arrives alone -> page re-read.
  alpha.append('s1', 'user', 'lost one'); alpha.append('s1', 'assistant', 'lost two');
  const third = alpha.append('s1', 'user', 'after gap').envelope;
  relay.event('alpha', third);
  await until(async () => texts(await model.messages('operator', 'alpha', 's1')).join('|').endsWith('lost one|lost two|after gap'), { label: 'gap repair' });

  // Reset (rewind): messages after the kept prefix disappear from the stored view.
  const reset = alpha.rewind('s1', 2);
  relay.event('alpha', reset);
  await until(async () => texts(await model.messages('operator', 'alpha', 's1')).join('|') === 'hello|hi there', { label: 'reset repair' });

  // In-place change without a new updatedAt (delivery status): the event forces that chat's page.
  relay.event('alpha', alpha.mark('s1', 0, { text: 'hello (edited)' }));
  await until(async () => texts(await model.messages('operator', 'alpha', 's1'))[0] === 'hello (edited)', { label: 'message.status repair' });

  // changed (rename) -> pull updates the chat summary
  alpha.rename('s2', 'Renamed');
  relay.emit('operator', { type: 'changed', revision: 'r2' });
  await until(async () => (await model.snapshot('operator', 'alpha')).streams.some(stream => stream.title === 'Renamed'), { label: 'rename' });
  // Removed chat disappears from the stored list as well.
  alpha.remove('s2'); relay.emit('operator', { type: 'changed', revision: 'r3' });
  await until(async () => !(await model.snapshot('operator', 'alpha')).streams.some(stream => stream.id === 's2'), { label: 'chat removal' });
});

test('an offline agent keeps its stored view, is marked offline and resynchronizes on reconnect', async t => {
  const { model, alpha, relay } = await world(t);
  await model.start();
  await until(() => model.status('alpha')?.status === 'online', { label: 'initial sync' });
  await model.idle();
  relay.disconnect('alpha'); alpha.mode = 'offline';
  alpha.append('s1', 'assistant', 'written while offline', { emit: false });
  await until(async () => (await model.agents('operator'))[0].status === 'offline', { label: 'offline status' });
  // A disconnected relay agent is not contacted at all (no request piles up behind a dead link).
  await model.idle(); const contacted = alpha.calls.length;
  await model.refresh('alpha');
  assert.equal(alpha.calls.length, contacted);
  const roster = (await model.agents('operator'))[0];
  assert.equal(roster.connected, false); assert.equal(roster.stored, true); assert.match(roster.error, /not connected/);
  const stored = await model.messages('operator', 'alpha', 's1');
  assert.deepEqual(texts(stored), ['hello', 'hi there'], 'stored history is served while offline');
  assert.equal(stored.status, 'offline');

  alpha.mode = 'online'; relay.reconnect('alpha');
  await until(async () => texts(await model.messages('operator', 'alpha', 's1')).includes('written while offline'), { label: 'reconnect resync' });
  assert.equal((await model.agents('operator'))[0].status, 'online');
});

test('a slow agent times out with a visible status and retries without blocking other agents', async t => {
  const { model, alpha, hub } = await world(t);
  const beta = fakeAgent({ name: 'Beta' }); beta.stream('b1', { title: 'Beta chat' }); beta.append('b1', 'user', 'beta message');
  hub.register('operator', 'beta', beta);
  alpha.mode = 'slow';
  await model.start();
  await until(() => model.status('beta')?.status === 'online', { label: 'beta sync despite slow alpha' });
  assert.deepEqual(texts(await model.messages('operator', 'beta', 'b1')), ['beta message']);
  await until(() => model.status('alpha')?.status === 'offline', { label: 'alpha timeout', timeoutMs: 3000 });
  assert.match(model.status('alpha').error, /did not answer within 500 ms/);
  assert.ok(model.status('alpha').nextRetryAt, 'a retry is scheduled');
  alpha.mode = 'online';
  await until(() => model.status('alpha')?.status === 'online', { label: 'alpha retry', timeoutMs: 3000 });
  assert.deepEqual(texts(await model.messages('operator', 'alpha', 's1')), ['hello', 'hi there']);
});

test('principals and agents stay separated in storage, routes and events', async t => {
  const { model, hub, relay, alpha } = await world(t);
  const foreign = fakeAgent({ name: 'Foreign' }); foreign.stream('f1', { title: 'Foreign secret' }); foreign.append('f1', 'user', 'foreign secret text');
  hub.register('mallory', 'foreign', foreign);
  const narrow = fakeAgent({ name: 'Narrow' }); narrow.stream('n1', { title: 'No message grant' }); narrow.append('n1', 'user', 'never read');
  hub.register('operator', 'narrow', narrow, { capabilities: ['streams'] });
  await model.start();
  await until(() => model.status('alpha')?.status === 'online' && model.status('foreign')?.status === 'online' && model.status('narrow')?.status === 'online', { label: 'all synced' });

  assert.deepEqual((await model.agents('operator')).map(agent => agent.id).sort(), ['alpha', 'narrow']);
  assert.deepEqual((await model.agents('mallory')).map(agent => agent.id), ['foreign']);
  await assert.rejects(() => model.snapshot('operator', 'foreign'), error => error.status === 404);
  await assert.rejects(() => model.messages('operator', 'foreign', 'f1'), error => error.status === 404);
  await assert.rejects(() => model.messages('mallory', 'alpha', 's1'), error => error.status === 404);
  await assert.rejects(() => model.snapshot('operator', '../alpha'), error => error.status === 400);
  // No messages capability: chats are listed, messages never fetched nor served.
  assert.ok(!narrow.calls.some(call => call.capability === 'messages'));
  assert.equal((await model.messages('operator', 'narrow', 'n1')).stored, false);

  // An event from another owner's relay agent never lands in this owner's partition.
  const { envelope } = foreign.append('f1', 'assistant', 'foreign live');
  relay.emit('operator', { type: 'event', relayAgent: 'foreign-relay', envelope });
  await model.idle();
  assert.equal((await model.messages('operator', 'alpha', 'f1')).stored, false);

  // Revocation hides the stored copy at once; removal purges it.
  hub.revoke('alpha');
  assert.equal((await model.snapshot('operator', 'alpha')).stored, false);
  assert.equal((await model.messages('operator', 'alpha', 's1')).messages.length, 0);
  await hub.remove('operator', 'alpha'); await model.sweep();
  assert.equal(await model.storage.getAgent('alpha').then(agent => agent?.metadata?.removed), true);
  assert.equal((await model.storage.listChats('alpha')).length, 0);
  assert.ok(!alpha.calls.some(call => call.capability === 'messages' && call.streamId === 'f1'));
});

test('a stored partition of another principal is never served, even if the agent id is reused', async t => {
  const storage = createMemoryWorkspaceStorage(); await storage.initialize();
  // e.g. a restored database: the partition was written while the id belonged to mallory.
  await storage.applyChanges('alpha', { id: 'seed', reset: true, operations: [
    { type: 'agent.upsert', agent: { id: 'alpha', metadata: { owner: 'mallory', name: 'Old' } } },
    { type: 'chat.upsert', chat: { id: 'secret', title: 'Mallory chat' } },
  ] }, { epoch: 'old', seq: 1, positions: { v: 1, complete: true } });
  const hub = fakeHub(); hub.register('operator', 'alpha', fakeAgent({ name: 'Alpha' }));
  const model = createWorkspaceReadModel({ storage, services: servicesFor(hub), ...fast });
  t.after(() => model.stop().catch(() => {}));
  assert.equal((await model.snapshot('operator', 'alpha')).stored, false);
  assert.deepEqual((await model.snapshot('operator', 'alpha')).streams, []);
  assert.equal((await model.messages('operator', 'alpha', 'secret')).stored, false);
  assert.equal((await model.agents('operator'))[0].stored, false);
});

test('restart on the same SQLite file serves the stored view before any agent answers and resumes incrementally', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'read-model-restart-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const open = () => createWorkspaceStorage({ provider: 'sqlite', sqlite: { path: 'workspace.db' } }, { baseDir: home });
  const first = await world(t, { storage: await open() });
  await first.model.start();
  await until(() => first.model.status('alpha')?.status === 'online', { label: 'first sync' });
  await first.model.stop();

  // Second process: the agent is offline at startup; the stored first view is still complete.
  const hub = fakeHub(), relay = fakeRelay(hub);
  const alpha = first.alpha; alpha.mode = 'offline'; hub.register('operator', 'alpha', alpha);
  const storage = await open();
  const model = createWorkspaceReadModel({ storage, services: servicesFor(hub, relay), ...fast });
  t.after(() => model.stop().catch(() => {}));
  await model.start();
  assert.deepEqual(texts(await model.messages('operator', 'alpha', 's1')), ['hello', 'hi there']);
  assert.deepEqual((await model.snapshot('operator', 'alpha')).streams.map(stream => stream.title).sort(), ['First chat', 'Second chat']);
  await until(() => model.status('alpha')?.status === 'offline', { label: 'offline after restart' });

  // Agent comes back with one new message: only the changed chat is re-read (incremental, no reset).
  const cursor = (await storage.getSyncState('alpha')).cursor;
  alpha.append('s1', 'assistant', 'after restart', { emit: false });
  alpha.calls.length = 0; alpha.mode = 'online';
  await model.refresh('alpha');
  assert.deepEqual(texts(await model.messages('operator', 'alpha', 's1')), ['hello', 'hi there', 'after restart']);
  assert.equal((await storage.getSyncState('alpha')).cursor.epoch, cursor.epoch, 'no snapshot reset after restart');
  assert.deepEqual(alpha.calls.filter(call => call.capability === 'messages').map(call => call.streamId), ['s1']);
  // A replayed envelope from before the restart is recognized from the stored stream head.
  const old = alpha.log.since('s1', 0).events.find(event => event.kind === 'entry.appended');
  assert.equal(await model.ingest('operator', 'alpha', old), 'duplicate');
});

test('large agents are synchronized in bounded pages', async t => {
  const { model, alpha, storage } = await world(t, { options: {} });
  for (let index = 0; index < 40; index++) { alpha.stream(`bulk-${index}`); alpha.append(`bulk-${index}`, 'user', `bulk ${index}`); }
  await model.start();
  await until(async () => (await storage.listChats('alpha')).length === 42 && (await Promise.all((await storage.listChats('alpha')).map(chat => storage.getMessages('alpha', chat.id)))).every(page => page.messages.length > 0), { label: 'all pages', timeoutMs: 8000 });
  assert.ok((await storage.getSyncState('alpha')).cursor.seq > 1, 'more than one batch was used');
});

test('HTTP: stored routes serve the first view principal-scoped and the browser never reaches an agent', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'read-model-http-'));
  const hub = fakeHub(), relay = fakeRelay(hub);
  const alpha = fakeAgent({ name: 'Alpha' }); alpha.stream('s1', { title: 'First chat' }); alpha.append('s1', 'user', 'hello');
  hub.register('operator', 'alpha', alpha);
  await writeFile(path.join(home, 'webui-storage.json'), JSON.stringify({ storage: { provider: 'sqlite', sqlite: { path: 'data/workspace.db' } } }));
  const channel = new WebUIChannel({ home, port: 0, services: servicesFor(hub, relay), readModel: { sync: fast } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const get = async route => { const response = await fetch(channel.url + '/api/workspace' + route); return { status: response.status, body: await response.json() }; };
  assert.equal((await get('/capabilities')).body['workspace-store-v1'], 1);
  await until(async () => (await get('/stored/agents')).body.agents?.[0]?.status === 'online', { label: 'http sync' });
  alpha.calls.length = 0;
  const roster = await get('/stored/agents');
  assert.deepEqual(roster.body.agents.map(agent => [agent.id, agent.stored]), [['alpha', true]]);
  assert.deepEqual((await get('/stored/agents/alpha')).body.streams.map(stream => stream.title), ['First chat']);
  const messages = await get('/stored/agents/alpha/messages?streamId=s1');
  assert.deepEqual(messages.body.messages.map(message => message.text), ['hello']);
  assert.equal(alpha.calls.length, 0, 'stored routes never contact the agent');
  assert.equal((await get('/stored/agents/unknown')).status, 404);
  assert.equal((await get('/stored/agents/alpha/messages?streamId=s1&limit=999')).status, 400);
  assert.equal((await get('/stored/agents/alpha/messages?streamId=s1&before=garbage')).status, 400);
  // Removing the agent through the existing route also purges its stored copy.
  const removed = await fetch(channel.url + '/api/workspace/agents/alpha', { method: 'DELETE', headers: { Origin: channel.url, 'X-Hayate-WebUI': '1' } });
  assert.equal(removed.status, 200);
  assert.deepEqual((await get('/stored/agents')).body.agents, []);
});

test('HTTP: an unavailable storage provider is reported and never silently replaced', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'read-model-http-'));
  await writeFile(path.join(home, 'webui-storage.json'), JSON.stringify({ storage: { provider: 'postgres', postgres: { connectionStringEnv: 'HAYATE_TEST_UNSET_DATABASE_URL' } } }));
  const hub = fakeHub();
  const errors = []; const original = console.error; console.error = message => errors.push(String(message));
  const channel = new WebUIChannel({ home, port: 0, services: servicesFor(hub) });
  try { await channel.start(async () => {}); } finally { console.error = original; }
  t.after(async () => { await channel.stop(); await rm(home, { recursive: true, force: true }); });
  const capabilities = await (await fetch(channel.url + '/api/workspace/capabilities')).json();
  assert.equal(capabilities['workspace-store-v1'], null);
  assert.match(capabilities['workspace-store-error'], /HAYATE_TEST_UNSET_DATABASE_URL/);
  assert.ok(errors.some(line => /workspace storage disabled/.test(line)));
  assert.equal((await fetch(channel.url + '/api/workspace/stored/agents')).status, 409);
});
