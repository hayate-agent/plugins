// Durable chat delivery through the real stack: WebUI HTTP API and live
// WebSocket -> chat outbox -> AgentHub -> AgentLink WSS relay (TLS) -> outbound
// agent client -> Workspace agent (durable message store, Core delivery callback).
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { setup } from './fixture.mjs';
import { AgentRelay } from '../websocket-relay.mjs';
import { OutboundAgentLink } from '../websocket-client.mjs';
import { CAPABILITIES } from '../workspace-protocol.mjs';
import { WebSocket } from '../vendor/websocket.mjs';
import { WebUIChannel } from '../../dashboard-api/index.mjs';

async function wait(fn, timeout = 10_000) { const until = Date.now() + timeout; while (!(await fn())) { if (Date.now() > until) throw Error('Condition did not become true'); await new Promise(resolve => setTimeout(resolve, 15)); } }

async function stack(t, { clientOptions = {} } = {}) {
  const f = await setup(t); await f.server.stop();
  const tls = { key: await readFile(f.config.keyFile), cert: await readFile(f.config.certFile) };
  const makeRelay = async () => { const relay = new AgentRelay({ home: f.centralHome, origin: f.origin, host: '127.0.0.1', port: f.config.port, tls, heartbeatMs: 100 }); await relay.open(); return relay; };
  let relay = await makeRelay();
  const hooks = {};
  f.central.registerAdapter('hayate-wss', { durableChat: true, pair: args => relay.adapter.pair(args), request: args => hooks.request ? hooks.request(args, relay) : relay.adapter.request(args), revoke: args => relay.adapter.revoke(args) });
  const makeClient = (workspace = f.workspace, options = clientOptions) => new OutboundAgentLink({ home: f.targetHome, agent: 'Outbound target', workspace, credentials: f.targetVault,
    config: { projects: { 'central-project': f.project.id }, capabilities: CAPABILITIES, relays: [{ origin: f.origin, caFile: f.config.certFile }] }, reconnectMinMs: 50, reconnectMaxMs: 100, ...options });
  let client = makeClient(); await client.open();
  // The WebUI resolves services on every use, so a restarted relay is picked up.
  const services = { get: name => name === 'agent-hub' ? { version: 1, implementation: f.central } : name === 'agent-link-relay' ? { version: 1, implementation: relay } : undefined };
  const webuiHome = await mkdtemp(path.join(os.tmpdir(), 'chat-outbox-webui-'));
  let channel;
  const startWebUI = async () => { channel = new WebUIChannel({ home: webuiHome, port: 0, services, localAgent: false }); await channel.start(async () => {}); return channel; };
  await startWebUI();
  t.after(async () => { hooks.release?.(); await channel.stop(); await client.stop(); await relay.stop(); await rm(webuiHome, { recursive: true, force: true }); });
  const invite = await relay.invite('operator', { name: 'Remote over WSS' });
  const connection = await client.enroll(f.origin, invite.code);
  await wait(() => client.status().connected && relay.list('operator')[0]?.connected);
  const agent = await relay.accept('operator', connection.id, f.central);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Durable chat', idempotencyKey: randomUUID() });
  const api = async (method, route, body) => {
    const res = await fetch(channel.url + '/api/workspace' + route, { method, headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, duplicate: res.headers.get('x-hayate-op-duplicate'), body: await res.json() };
  };
  const status = async id => (await api('GET', '/chat-outbox/' + id)).body;
  const stored = id => f.workspace.stream('operator', stream.id).messages.filter(message => message.id === id);
  return { f, agent, stream, api, status, stored, webuiHome, hooks, makeClient,
    get channel() { return channel; }, get relay() { return relay; }, get client() { return client; },
    startWebUI, async stopAgent() { await client.stop(); await wait(() => !relay.list('operator')[0]?.connected); },
    async startAgent() { client = makeClient(); await client.open(); await wait(() => relay.list('operator')[0]?.connected); },
    async restartRelay() { await relay.stop(); relay = await makeRelay(); await wait(() => relay.list('operator')[0]?.connected); } };
}

test('offline agent: chat is queued durably, roster stays readable, and delivery follows the reconnect exactly once', async t => {
  const s = await stack(t);
  assert.equal((await s.api('GET', '/capabilities')).body['chat-outbox-v1'], 1);
  const socket = new WebSocket(s.channel.url.replace('http:', 'ws:') + '/api/workspace/live', 'hayate.workspace.v1', { origin: s.channel.url });
  t.after(() => socket.terminate());
  const frames = []; socket.on('message', data => frames.push(JSON.parse(data.toString())));
  await once(socket, 'open');
  const online = (await s.api('GET', '/agents')).body.agents[0];
  assert.equal(online.connected, true); assert.ok(online.features.includes('durable-chat-v1'), JSON.stringify(online.features));
  const relayRequests = []; const request = s.relay.adapter.request;
  s.relay.adapter.request = args => { relayRequests.push(args.capability); return request(args); };
  await s.stopAgent();
  await wait(() => frames.some(frame => frame.type === 'roster'));
  // Offline roster: served from the hub/relay store without contacting the agent,
  // still eligible for durable chat (remembered from the agent's advertisement).
  const roster = await s.api('GET', '/agents');
  assert.equal(roster.status, 200); assert.deepEqual(roster.body.agents.map(agent => agent.id), [s.agent.id]);
  assert.equal(roster.body.agents[0].connected, false); assert.ok(roster.body.agents[0].features.includes('durable-chat-v1'));
  assert.deepEqual(relayRequests, [], 'the roster read did not contact the agent');
  s.relay.adapter.request = request;
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Sent while the agent is offline' };
  const queued = await s.api('POST', '/chat-outbox', message);
  assert.equal(queued.status, 202); assert.equal(queued.duplicate, '0'); assert.equal(queued.body.message.state, 'queued');
  // Accepted means journaled, before any delivery.
  const journal = JSON.parse(await readFile(path.join(s.webuiHome, 'webui', 'chat-outbox.json'), 'utf8'));
  assert.equal(journal.entries.find(entry => entry.id === message.id).text, message.text);
  await wait(async () => (await s.status(message.id)).attempts >= 1);
  assert.notEqual((await s.status(message.id)).state, 'delivered'); assert.equal(s.f.received.length, 0);
  const rosterFrames = frames.filter(frame => frame.type === 'roster').length;
  await s.startAgent();
  await wait(() => frames.filter(frame => frame.type === 'roster').length > rosterFrames);
  await wait(async () => (await s.status(message.id)).state === 'delivered');
  assert.equal((await s.api('GET', '/agents')).body.agents[0].connected, true);
  assert.equal(s.f.received.length, 1); assert.equal(s.stored(message.id).length, 1); assert.equal(s.stored(message.id)[0].accepted, true);
  await wait(() => frames.some(frame => frame.type === 'chat-status' && frame.message.id === message.id && frame.message.state === 'delivered'));
  assert.deepEqual(frames.filter(frame => frame.type === 'chat-status' && frame.message.id === message.id).map(frame => frame.message.state).filter((state, i, all) => state !== all[i - 1]).slice(0, 1), ['queued']);
  // Duplicate POST of a delivered message: no second admission.
  const again = await s.api('POST', '/chat-outbox', message);
  assert.equal(again.duplicate, '1'); assert.equal(again.body.message.state, 'delivered');
  // Chat sends are REST only: the live socket rejects a send frame.
  const closed = once(socket, 'close');
  socket.send(JSON.stringify({ type: 'chat-send', message }));
  assert.equal((await closed)[0], 1008);
  assert.equal((await s.api('POST', '/chat-outbox', { ...message, text: 'changed' })).status, 409);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(s.f.received.length, 1);
});

test('lost acknowledgement: the relay drops mid-delivery, the outbox retries the same id and the agent admits it once', async t => {
  const s = await stack(t);
  let entered, release; const active = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  await s.f.workspace.channel.start(async input => { s.f.received.push(input); entered(); await gate; });
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Exactly one admission' };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await active;
  // Connection loss while the agent is processing: outcome unknown for the backend.
  await s.restartRelay();
  release();
  await wait(async () => (await s.status(message.id)).state === 'delivered');
  const final = await s.status(message.id);
  assert.ok(final.attempts >= 2, 'the outcome was unknown and had to be retried');
  assert.equal(s.f.received.length, 1, 'Core received the message exactly once');
  assert.equal(s.stored(message.id).length, 1);
});

test('backend restart: a queued chat survives the WebUI restart and is delivered once by the new process', async t => {
  const s = await stack(t);
  await s.stopAgent();
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Survives the backend restart' };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await s.channel.stop();
  await s.startWebUI();
  assert.equal((await s.status(message.id)).state, 'queued');
  await s.startAgent();
  await wait(async () => (await s.status(message.id)).state === 'delivered');
  assert.equal(s.f.received.length, 1); assert.equal(s.stored(message.id).length, 1);
  // A stale browser repeat after the restart is still the same message.
  assert.equal((await s.api('POST', '/chat-outbox', message)).duplicate, '1');
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(s.f.received.length, 1);
});

test('owner binding: unknown agents are refused, a removed agent ends queued chats without delivery', async t => {
  const s = await stack(t);
  const unknown = await s.api('POST', '/chat-outbox', { id: randomUUID(), agentId: 'not-mine', streamId: s.stream.id, text: 'x' });
  assert.equal(unknown.status, 404);
  const steer = await s.api('POST', '/chat-outbox', { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'x', mode: 'steer' });
  assert.equal(steer.status, 400, 'steering stays a live command');
  await s.stopAgent();
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Never delivered after removal' };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await s.f.central.remove('operator', s.agent.id);
  // The next attempt re-checks the binding (the retry backoff is ≤ 2 s here).
  await wait(async () => (await s.status(message.id)).state === 'failed');
  const failed = await s.status(message.id);
  // `revoked` while the hub removal is in progress, `missing` once it is gone.
  assert.ok(['revoked', 'missing'].includes(failed.error.reason), failed.error.reason); assert.equal(failed.outcome, 'not-delivered');
  assert.equal(s.f.received.length, 0);
});

test('a chat refused by the agent before delivery ends as a definite failure', async t => {
  const s = await stack(t);
  await s.f.workspace.update('operator', 'stream', s.stream.id, { archived: true });
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Archived chat' };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await wait(async () => (await s.status(message.id)).state === 'failed', 60_000);
  const failed = await s.status(message.id);
  assert.deepEqual([failed.error.reason, failed.outcome], ['not-delivered', 'not-delivered']);
  assert.equal(s.f.received.length, 0);
});

test('referenced attachments: an image uploaded before the agent went offline is delivered with the queued chat', async t => {
  const s = await stack(t);
  s.f.workspace.imageUploads = true;
  const { deflateSync, crc32 } = await import('node:zlib');
  const chunkOf = (type, body) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length); head.write(type, 4); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body]))); return Buffer.concat([head, body, tail]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(2, 0); ihdr.writeUInt32BE(2, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunkOf('IHDR', ihdr), chunkOf('IDAT', deflateSync(Buffer.alloc(2 * (1 + 2 * 3)))), chunkOf('IEND', Buffer.alloc(0))]);
  const image = await s.f.central.request('operator', s.agent.id, 'messages', { action: 'media-chunk', streamId: s.stream.id, chunk: { uploadId: randomUUID(), index: 0, data: png.toString('base64'), mimeType: 'image/png', final: true } });
  await s.stopAgent();
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'with picture', attachments: [{ id: image.id }] };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await s.startAgent();
  await wait(async () => (await s.status(message.id)).state === 'delivered');
  const page = await s.f.central.request('operator', s.agent.id, 'messages', { action: 'read', streamId: s.stream.id });
  assert.deepEqual(page.messages.find(item => item.id === message.id).images, [{ mimeType: 'image/png', bytes: png.length }]);
  assert.equal(s.f.received.length, 1);
});

test('an attachment the agent no longer holds (agent restart, upload TTL) ends as not delivered, never as delivered', async t => {
  const s = await stack(t);
  s.f.workspace.imageUploads = true;
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'lost picture', attachments: [{ id: randomUUID() }] };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await wait(async () => (await s.status(message.id)).state === 'failed', 60_000);
  const failed = await s.status(message.id);
  assert.deepEqual([failed.error.reason, failed.outcome], ['not-delivered', 'not-delivered']);
  assert.equal(s.f.received.length, 0);
  assert.equal(s.stored(message.id).filter(item => item.accepted).length, 0);
});

test('a no-opt-in connection replacing the eligible session never receives a durable replay (delayed metadata save, stale eligibility)', async t => {
  // The eligible agent does not reconnect on its own during this test.
  const s = await stack(t, { clientOptions: { reconnectMinMs: 60_000, reconnectMaxMs: 60_000 } });
  // Legacy build on the same registration: its connect-time probe sees no `submit`
  // (so it does not advertise durable-chat-v1); later accesses are real request handling.
  let probes = 0, sends = 0;
  const legacyWorkspace = new Proxy(s.f.workspace, { get(target, key) {
    const value = Reflect.get(target, key);
    if (key === 'submit') { if (++probes === 1) return undefined; sends++; }
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  let legacy; t.after(() => legacy?.stop());
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Admitted once, receipt lost' };
  s.hooks.request = async (args, relay) => {
    const result = await relay.adapter.request(args);
    if (args.durableChat && args.input?.id === message.id && !legacy) {
      // The metadata save that would clear the remembered opt-in is held back.
      const change = relay.store.change.bind(relay.store); let release; const held = new Promise(resolve => { release = resolve; });
      s.hooks.release = release; relay.store.change = mutator => held.then(() => change(mutator));
      // The no-opt-in connection REPLACES the still-open eligible session.
      legacy = s.makeClient(legacyWorkspace); await legacy.open();
      await wait(() => probes === 1 && !relay.rosterFeatures('operator', s.agent.endpoint).includes('durable-chat-v1'));
      throw Error('Agent response timed out; outcome unknown. No automatic retry');
    }
    return result;
  };
  assert.equal((await s.api('POST', '/chat-outbox', message)).status, 202);
  await wait(async () => (await s.status(message.id)).state === 'failed');
  const failed = await s.status(message.id);
  // Admitted by the eligible build, then only an ineligible session was live: unknown, not replayed.
  assert.deepEqual([failed.error.reason, failed.outcome], ['unsupported', 'unknown']);
  assert.equal(s.relay.store.read().agents[0].durableChat, true, 'the stored flag is still stale');
  const roster = (await s.api('GET', '/agents')).body.agents[0];
  assert.equal(roster.connected, true); assert.ok(!roster.features.includes('durable-chat-v1'), 'the live session wins over the stored flag');
  assert.equal(sends, 0, 'no replay frame reached the legacy session');
  assert.equal(s.f.received.length, 1); assert.equal(s.stored(message.id).length, 1);
  // Enqueue is refused while the live session cannot dedup; the live path stays available.
  const refused = await s.api('POST', '/chat-outbox', { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'x' });
  assert.equal(refused.status, 409);
  // Wire shape: the only refusal a client may answer with a live send.
  assert.deepEqual([refused.body.code, refused.body.queued], ['DURABLE_CHAT_UNSUPPORTED', false]);
  // A same-id resend of the uncertain durable send stays a duplicate, never the live-send hint.
  const resend = await s.api('POST', '/chat-outbox', message);
  assert.deepEqual([resend.status, resend.duplicate, resend.body.code], [202, '1', undefined]);
  const conflict = await s.api('POST', '/chat-outbox', { ...message, text: 'changed' });
  assert.deepEqual([conflict.status, conflict.body.code, conflict.body.queued], [409, undefined, undefined]);

  // Send boundary: eligibility checked before the journal write was true, but the
  // session that is live at dispatch has no opt-in. Stale pre-persist eligibility:
  s.hooks.request = undefined;
  const rosterFeatures = s.relay.rosterFeatures.bind(s.relay);
  s.relay.rosterFeatures = (...args) => [...rosterFeatures(...args), 'durable-chat-v1'];
  const raced = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Eligibility went stale before dispatch' };
  assert.equal((await s.api('POST', '/chat-outbox', raced)).status, 202);
  await wait(async () => (await s.status(raced.id)).state === 'failed');
  const gated = await s.status(raced.id);
  assert.deepEqual([gated.error.reason, gated.outcome], ['unsupported', 'not-delivered']);
  assert.equal(gated.attempts, 1);
  await assert.rejects(s.f.central.request('operator', s.agent.id, 'messages', { action: 'send', streamId: s.stream.id, id: randomUUID(), text: 'direct' }, undefined, { durableChat: true }), { code: 'DURABLE_CHAT_UNSUPPORTED' });
  assert.equal(sends, 0, 'the relay refused both durable attempts before any frame');
  assert.equal(s.stored(raced.id).length, 0);
  // Legacy live sends over the same session are unchanged (no marker, no gate).
  const live = { id: randomUUID(), text: 'Live send to the legacy build' };
  const receipt = await s.f.central.request('operator', s.agent.id, 'messages', { action: 'send', streamId: s.stream.id, ...live });
  assert.equal(receipt.id, live.id); assert.equal(sends, 1); assert.equal(s.stored(live.id).length, 1);
  // Once the delayed save completes, the stored flag follows the live downgrade.
  s.hooks.release();
  await wait(() => s.relay.store.read().agents[0].durableChat === undefined);
});
