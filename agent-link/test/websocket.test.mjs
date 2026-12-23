import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setup } from './fixture.mjs';
import { AgentRelay } from '../websocket-relay.mjs';
import { OutboundAgentLink } from '../websocket-client.mjs';
import { CAPABILITIES } from '../workspace-protocol.mjs';
import { WebSocket } from '../vendor/websocket.mjs';
import outboundPlugin, { connectTool } from '../outbound.mjs';
import { writeFile } from 'node:fs/promises';
import { describeAgentFailure } from '../../dashboard-api/relay-errors.mjs';
import { WorkItems } from '../../work-items/contract.mjs';
import { centralLinkEnrollment } from '../../work-items/link-enrollment.mjs';

async function wait(fn, timeout = 5000) { const until = Date.now() + timeout; while (!fn()) { if (Date.now() > until) throw Error('Condition did not become true'); await new Promise(resolve => setTimeout(resolve, 15)); } }
async function fixture(t, options = {}, clientOptions = {}, shareMcp = false) {
  const f = await setup(t); await f.server.stop(); // The target has NO listening HTTPS endpoint.
  const tls = { key: await readFile(f.config.keyFile), cert: await readFile(f.config.certFile) };
  let relay = new AgentRelay({ home: f.centralHome, origin: f.origin, host: '127.0.0.1', port: f.config.port, tls, heartbeatMs: 100, ...options }); await relay.open();
  f.central.registerAdapter('hayate-wss', { pair: args => relay.adapter.pair(args), request: args => relay.adapter.request(args), revoke: args => relay.adapter.revoke(args) });
  const { config: targetPolicy, ...clientOverrides } = clientOptions;
  const makeClient = () => new OutboundAgentLink({ home: f.targetHome, agent: 'Outbound target', workspace: f.workspace, credentials: f.targetVault,
    config: { projects: { 'central-project': f.project.id }, capabilities: CAPABILITIES, relays: [{ origin: f.origin, caFile: f.config.certFile }], ...(shareMcp ? { shareStandalone: true, shareExternalMcpOrders: true } : {}), ...targetPolicy }, reconnectMinMs: 50, reconnectMaxMs: 100, ...clientOverrides });
  let client = makeClient(); await client.open();
  t.after(async () => { await client.stop(); await relay.stop(); });
  return { ...f, tlsCert: tls.cert, get client() { return client; }, get relay() { return relay; }, async restartClient() { await client.stop(); client = makeClient(); await client.open(); }, async restartRelay() { await relay.stop(); relay = new AgentRelay({ home: f.centralHome, origin: f.origin, host: '127.0.0.1', port: f.config.port, tls, heartbeatMs: 100, ...options }); await relay.open(); return relay; } };
}
async function register(f) {
  const invite = await f.relay.invite('operator', { name: 'Remote over WSS' });
  const connection = await f.client.enroll(f.origin, invite.code);
  await wait(() => f.client.status().connected && f.relay.list('operator')[0]?.connected);
  const agent = await f.relay.accept('operator', connection.id, f.central);
  return { invite, connection, agent };
}

test('outbound WSS works with no target listener, requires manual approval and keeps project/identity scope', async t => {
  const f = await fixture(t);
  const invite = await f.relay.invite('operator', { name: 'NAT target' });
  assert.equal(f.central.list('operator').length, 0);
  const connection = await f.client.enroll(f.origin, invite.code);
  await wait(() => f.relay.list('operator')[0]?.connected);
  assert.equal(f.relay.list('operator')[0].approved, false);
  assert.equal(f.central.list('operator').length, 0, 'A socket must not automatically register an agent');
  await assert.rejects(f.relay.accept('other', connection.id, f.central), /refused/);
  const agent = await f.relay.accept('operator', connection.id, f.central);
  const projects = await f.central.request('operator', agent.id, 'projects', { action: 'list' });
  assert.deepEqual(projects.projects.map(p => p.id), [f.project.id]);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Behind NAT', idempotencyKey: randomUUID() });
  await assert.rejects(f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.other.id, title: 'Forbidden', idempotencyKey: randomUUID() }), /refused/);
  await f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'Use outbound channel' });
  const result = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.equal(result.messages.at(-1).text, 'Remote answer'); assert.equal(f.received.length, 1);
  // A cursor beyond the retained window resolves to a bounded page reload.
  const changes = await f.central.request('operator', agent.id, 'messages', { action: 'changes', streamId: stream.id, since: 999 });
  assert.equal(changes.reset, true); assert.deepEqual(changes.events, []); assert.equal(f.received.length, 1, 'changes never resubmits work');
  assert.equal(f.bindings.get(`plugin:workspaces:${stream.id}`).cwd, f.targetHome);
  assert.equal(f.relay.list('other').length, 0);
  assert.doesNotMatch(await readFile(path.join(f.centralHome, 'agent-link-relay/state.json'), 'utf8'), new RegExp(invite.code));
  assert.doesNotMatch(JSON.stringify(f.relay.list('operator')), /clientDigest|hubDigest|approvalDigest|token|credential/);
  assert.doesNotMatch(JSON.stringify(f.client.status()), /credential|token/);
});

test('a target-owned history-only connection exposes saved messages but no writes or tool access', async t => {
  const f = await fixture(t, {}, { config: { historyOnly: true } }, true);
  const stream = await f.workspace.createStream('operator', {projectId:f.project.id,title:'Stored before enrollment'});
  const privateStream = await f.workspace.createStream('operator', {projectId:f.other.id,title:'Private'});
  await f.workspace.submit('operator',stream.id,{id:randomUUID(),text:'Original saved request'});
  const {agent} = await register(f);
  const request = (capability,input) => f.central.request('operator',agent.id,capability,input);
  assert.deepEqual(f.relay.rosterFeatures('operator',agent.endpoint),[]);
  const catalog = await request('streams',{action:'list'});
  assert.deepEqual(catalog.features,['history-only-v1','timeline-outline-v1']);
  assert.deepEqual(catalog.streams.map(row=>[row.id,row.readOnly,row.unread]),[[stream.id,true,false]]);
  const page = await request('messages',{action:'read',streamId:stream.id});
  assert.equal(page.readOnly,true);
  assert.equal(page.voiceAvailable,false);
  assert.ok(page.messages.some(row=>row.text==='Original saved request'));
  await assert.rejects(request('messages',{action:'read',streamId:privateStream.id}), /refused/);
  for (const [capability,input] of [
    ['projects',{action:'apply',project:{id:'central-project',title:'Override'}}],
    ['streams',{action:'create',projectId:null,title:'Unexpected',idempotencyKey:randomUUID()}],
    ['streams',{action:'rename',streamId:stream.id,title:'Unexpected'}],
    ['messages',{action:'send',streamId:stream.id,id:randomUUID(),text:'Unexpected'}],
    ['messages',{action:'mark-read',streamId:stream.id}],
    ['messages',{action:'changes',streamId:stream.id,since:0}],
    ['messages',{action:'dashboard-tools',op:'list'}],
    ['messages',{action:'agent-settings',operation:'update',patch:{}}],
    ['messages',{action:'work-items-central',operation:'connect'}],
  ]) await assert.rejects(request(capability,input), /refused/);
  assert.equal(f.received.length,1);
  assert.equal(f.workspace.stream('operator',stream.id).title,'Stored before enrollment');
});

test('native enrollment uses the connected dashboard, keeps the token in the vault, and restores the provider after restart', async t => {
  let enrollment;
  const f = await fixture(t, {}, { connectWorkItems: () => enrollment.connect });
  const items = new WorkItems();
  enrollment = await centralLinkEnrollment({ home: f.targetHome, items, credentials: f.targetVault });
  t.after(() => enrollment.stop());
  const { agent } = await register(f);
  // The fixture workspace has the durable `submit`, so the agent also advertises durable-chat-v1.
  assert.deepEqual(f.relay.rosterFeatures('operator', agent.endpoint), ['work-items-central-v1', 'durable-chat-v1']);
  assert.deepEqual(f.relay.rosterFeatures('other', agent.endpoint), []);
  const connection = 'webui-aabbccddeeff1234', token = 'T'.repeat(43), code = 'C'.repeat(32);
  let redemptions = 0;
  const original = f.relay.handleRequest.bind(f.relay);
  f.relay.handleRequest = async (req, res) => {
    if (!req.url.startsWith('/api/work-items/')) return original(req, res);
    let body = ''; for await (const part of req) body += part;
    res.setHeader('content-type', 'application/json');
    if (req.url.endsWith('/enroll')) {
      assert.deepEqual(JSON.parse(body), { code }); redemptions++;
      return res.end(JSON.stringify({ connection, mcpUrl: f.origin + '/api/work-items/v1/mcp', token, expiresAt: Date.now() + 600000 }));
    }
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    const { method, params } = JSON.parse(body); assert.equal(method, 'tools/call'); assert.equal(params.name, 'list_projects');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: { ok: true, projects: [{ ref: `project.${connection}.aW5ib3g`, title: 'Central Inbox' }] } } }));
  };
  const input = { action: 'work-items-central', operation: 'connect', connection, code };
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { ...input, endpoint: 'https://other.example/api/work-items/v1/enroll' }));
  assert.equal(redemptions, 0);
  assert.deepEqual(await f.central.request('operator', agent.id, 'messages', { ...input, endpoint: f.origin + '/api/work-items/v1/enroll' }), { connected: true, connection });
  const stored = await readFile(path.join(f.targetHome, 'work-items/central-links.json'), 'utf8');
  assert.ok(!stored.includes(token) && !stored.includes(code));
  for (const registry of [items, new WorkItems()]) {
    if (registry !== items) {
      const restored = await centralLinkEnrollment({ home: f.targetHome, items: registry, credentials: f.targetVault });
      t.after(() => restored.stop());
    }
    const result = await registry.run('list_projects', { connection });
    assert.deepEqual(result.projects.map(p => p.title), ['Central Inbox']);
  }
  assert.equal(redemptions, 1);
});

test('accepted message replay is idempotent and changed content remains a conflict', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Replay', idempotencyKey: randomUUID() });
  let deliveries = 0;
  await f.workspace.channel.start(async () => { deliveries++; });
  const message = { action: 'send', streamId: stream.id, id: randomUUID(), text: 'original' };
  const receipt = { accepted: true, id: message.id, deliveryStatus: 'accepted' };
  assert.deepEqual(await f.central.request('operator', agent.id, 'messages', message), receipt);
  assert.deepEqual(await f.central.request('operator', agent.id, 'messages', message), receipt);
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { ...message, text: 'changed' }), error => {
    assert.equal(error.reason, 'conflict');
    return true;
  });
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { ...message, text: '' }), error => {
    assert.equal(error.reason, 'conflict');
    return true;
  });
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { ...message, id: randomUUID(), text: '' }), error => {
    assert.equal(error.reason, 'not-delivered');
    return true;
  });
  assert.equal(deliveries, 1);
});

test('operator input in an MCP order chat is delivered through the outbound relay while the order is active', async t => {
  const f = await fixture(t, { heartbeatMs: 1000 }, {}, true); const { agent } = await register(f);
  const id = randomUUID(), now = Date.now();
  await f.workspace.projectMcpOrder({ id, title: 'MCP', createdAt: now, updatedAt: now, status: 'queued', request: 'original' });
  const seen = []; await f.workspace.channel.start(async input => { seen.push(input); });
  await f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: id, id: randomUUID(), text: 'next' });
  assert.deepEqual(seen.map(input => input.text), ['next']);
});
test('pre-delivery rejection remains definite through workspace and outbound relay', async t => {
  const f = await fixture(t, { heartbeatMs: 1000 }); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Isolated', idempotencyKey: randomUUID() });
  const seen = [];
  await f.workspace.channel.start(async input => { seen.push(input); throw Object.assign(Error('isolated API or literal turn'), { code: 'PRE_DELIVERY_REJECTED' }); });
  for (const mode of ['steer', 'followUp']) {
    const id = randomUUID();
    await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id, text: 'test', mode }), error => {
      assert.equal(error.reason, 'not-delivered');
      assert.deepEqual(describeAgentFailure(error), { status: 409, error: 'Input was not delivered.' });
      return true;
    });
    assert.equal(f.workspace.stream('operator', stream.id).messages.find(m => m.id === id).accepted, false);
  }
  assert.deepEqual(seen.map(input => input.deliveryMode), ['steer', 'followUp']);
  let calls = 0;
  await f.workspace.channel.start(async () => { calls++; throw Error('unclassified failure'); });
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'test', mode: 'steer' }), error => {
    assert.equal(error.reason, 'send-unknown');
    assert.deepEqual(describeAgentFailure(error), { status: 502, error: 'The message may or may not have been delivered. Check the chat before sending it again.' });
    return true;
  });
  assert.equal(calls, 1);

  // Validation happens before the delivery callback is invoked.
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: '   ' }), error => {
    assert.equal(error.reason, 'not-delivered');
    return true;
  });
  assert.equal(calls, 1);
  await f.workspace.channel.start(async () => { throw Object.assign(Error('callback failed'), { status: 403 }); });
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'test' }), error => {
    assert.equal(error.reason, 'send-unknown');
    return true;
  });

  // Delivery succeeds, then the accepted-state write fails with a refusal-like status.
  const change = f.workspace.store.change.bind(f.workspace.store);
  let delivered = 0;
  await f.workspace.channel.start(async () => {
    delivered++;
    f.workspace.store.change = async () => { throw Object.assign(Error('write failed'), { status: 409 }); };
  });
  try {
    await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'test' }), error => {
      assert.equal(error.reason, 'send-unknown');
      assert.deepEqual(describeAgentFailure(error), { status: 502, error: 'The message may or may not have been delivered. Check the chat before sending it again.' });
      return true;
    });
    assert.equal(delivered, 1);
  } finally { f.workspace.store.change = change; }
  f.workspace.page = () => { throw Error('unclassified read failure'); };
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id }), error => {
    assert.equal(error.reason, 'unavailable');
    assert.deepEqual(describeAgentFailure(error), { status: 502, error: 'The agent could not read it right now; try again in a moment.' });
    return true;
  });
});

test('image-read crosses the outbound WSS relay in bounded chunks and is refused for other streams', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  f.workspace.imageUploads = true;
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Pictures', idempotencyKey: randomUUID() });
  // Real, decodable PNG (stored deflate blocks, random pixels) without extra dependencies.
  const { deflateSync, crc32 } = await import('node:zlib'); const { randomBytes } = await import('node:crypto');
  const chunkOf = (type, body) => { const head = Buffer.alloc(8); head.writeUInt32BE(body.length); head.write(type, 4); const tail = Buffer.alloc(4); tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body]))); return Buffer.concat([head, body, tail]); };
  const side = 250, rows = Buffer.concat(Array.from({ length: side }, () => Buffer.concat([Buffer.from([0]), randomBytes(side * 3)])));
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(side, 0); ihdr.writeUInt32BE(side, 4); ihdr[8] = 8; ihdr[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunkOf('IHDR', ihdr), chunkOf('IDAT', deflateSync(rows, { level: 0 })), chunkOf('IEND', Buffer.alloc(0))]);
  const uploadId = randomUUID(); let image;
  for (let i = 0, offset = 0; offset < png.length; i++, offset += 30000) image = await f.central.request('operator', agent.id, 'messages', { action: 'media-chunk', streamId: stream.id, chunk: { uploadId, index: i, data: png.subarray(offset, offset + 30000).toString('base64'), mimeType: 'image/png', final: offset + 30000 >= png.length } });
  const messageId = randomUUID();
  await f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: messageId, text: 'a picture', attachments: [{ id: image.id }] });
  const page = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.deepEqual(page.messages.find(m => m.id === messageId).images, [{ mimeType: 'image/png', bytes: png.length }]);
  const parts = []; let offset = 0;
  for (;;) { const chunk = await f.central.request('operator', agent.id, 'messages', { action: 'image-read', streamId: stream.id, messageId, index: 0, offset }); parts.push(Buffer.from(chunk.data, 'base64')); offset = chunk.next; if (chunk.done) break; }
  assert.ok(parts.length >= 2); assert.equal(Buffer.concat(parts).compare(png), 0);
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'image-read', streamId: stream.id, messageId: 'nope', index: 0, offset: 0 }), /refused/i);
});

test('TLS verification, one-use invitation and operator scope are enforced', async t => {
  const f = await fixture(t); const invite = await f.relay.invite('operator', { name: 'Scoped', capabilities: ['activity'] });
  const invalid = new OutboundAgentLink({ home: path.join(f.home, 'untrusted'), agent: 'Untrusted', workspace: f.workspace, credentials: f.targetVault, config: { projects: {}, capabilities: ['activity'], allowOperatorRelays: true } }); await invalid.open();
  await assert.rejects(invalid.enroll(f.origin, invite.code), /failed/); await invalid.stop();
  const { connection, agent } = await (async () => { const connection = await f.client.enroll(f.origin, invite.code); await wait(() => f.client.status().connected); const agent = await f.relay.accept('operator', connection.id, f.central); return { connection, agent }; })();
  assert.deepEqual(connection.capabilities, ['activity']);
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'send' }), /unavailable/);
  assert.deepEqual((await f.central.request('operator', agent.id, 'activity', { action: 'list' })).streams, []);
  const second = new OutboundAgentLink({ home: path.join(f.home, 'replay'), agent: 'Replay', workspace: f.workspace, credentials: f.targetVault, config: { projects: {}, capabilities: ['activity'], relays: [{ origin: f.origin, caFile: f.config.certFile }] } }); await second.open();
  await assert.rejects(second.enroll(f.origin, invite.code), /refused/); await second.stop();
});

test('connection loss rejects uncertain work; reconnect never replays a productive request', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Pending acknowledgement', idempotencyKey: randomUUID() });
  let entered, release; const active = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  await f.workspace.channel.start(async message => { f.received.push(message); entered(); await gate; });
  const request = f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'Exactly one productive request' });
  const rejected = assert.rejects(request, /unknown/); await active;
  await f.relay.stop(); await rejected; release();
  await f.restartRelay(); await wait(() => f.relay.list('operator')[0]?.connected);
  const response = await f.central.request('operator', agent.id, 'streams', { action: 'list' });
  assert.equal(response.streams.length, 1); assert.equal(f.received.length, 1);
  await new Promise(resolve => setTimeout(resolve, 200)); assert.equal(f.received.length, 1);
});

test('legacy approved pairing still lists existing chats after its former deadline and restarts', async t => {
  const f = await fixture(t); const { invite, connection, agent } = await register(f);
  assert.ok(f.client.store.read().connection.expiresAt > invite.expiresAt + 31 * 86400000, 'v1 clients receive a durable pairing deadline');
  assert.equal(f.relay.list('operator')[0].expiresAt, undefined);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Retained chat', idempotencyKey: randomUUID() });
  const past = Date.now() - 1000;
  await f.relay.store.change(data => { data.agents.find(entry => entry.id === connection.id).expiresAt = past; });
  await f.client.store.change(data => { data.connection.expiresAt = past; });
  await f.client.stop(); await f.restartRelay(); await f.restartClient();
  await wait(() => f.relay.list('operator')[0]?.connected);
  const result = await f.central.request('operator', agent.id, 'streams', { action: 'list' });
  assert.deepEqual(result.streams.map(item => item.id), [stream.id]);
  assert.equal(f.client.status().revoked, false);
});

test('passing the approval deadline still blocks unapproved enrollments', async t => {
  const f = await fixture(t);
  const invite = await f.relay.invite('operator', { name: 'Pending' });
  const { id } = await f.client.enroll(f.origin, invite.code);
  assert.equal(f.relay.list('operator')[0].expiresAt, invite.expiresAt);
  await f.relay.store.change(data => { data.agents[0].expiresAt = Date.now() - 1; });
  await assert.rejects(f.relay.accept('operator', id, f.central), /refused/);
  assert.equal(f.central.list('operator').length, 0);
});

test('removal revokes outbound authorization, closes the live socket and survives restart', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  await f.central.remove('operator', agent.id);
  await wait(() => !f.client.status().connected && f.client.status().revoked);
  assert.equal(f.relay.list('operator')[0].revoked, true);
  await f.restartRelay(); await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(f.relay.list('operator')[0].connected, false);
  await f.client.disconnect(); assert.equal(f.client.status().configured, false);
});

test('authenticated frames are bounded and malformed protocols are refused without productive work', async t => {
  const f = await fixture(t); await register(f); const record = f.client.store.read().connection;
  await f.client.stop();
  const socket = await f.targetVault.withSecret('operator', record.credential, token => new Promise((resolve, reject) => {
    const socket = new WebSocket(f.origin.replace('https:', 'wss:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', { ca: undefined, headers: { Authorization: 'Bearer ' + token, 'X-Hayate-Agent-ID': record.id }, rejectUnauthorized: true });
    socket.once('open', () => resolve(socket)); socket.once('error', reject);
  })).catch(() => null);
  assert.equal(socket, null, 'A raw client without the explicit fixture CA is refused');
  const open = () => f.targetVault.withSecret('operator', record.credential, token => new Promise((resolve, reject) => {
    const socket = new WebSocket(f.origin.replace('https:', 'wss:') + '/api/agent-link/v1/connect', 'hayate.agent-link.v1', { ca: f.tlsCert, headers: { Authorization: 'Bearer ' + token, 'X-Hayate-Agent-ID': record.id } });
    socket.once('open', () => resolve(socket)); socket.once('error', reject);
  }));
  const malformed = await open();
  const closed = new Promise(resolve => malformed.once('close', resolve)); malformed.send(JSON.stringify({ type: 'request', id: randomUUID() }));
  assert.equal(await closed, 1008); assert.equal(f.received.length, 0);
  const oversized = await open(); oversized.on('error', () => {});
  const limited = new Promise(resolve => oversized.once('close', resolve)); oversized.send('x'.repeat(300000));
  assert.equal(await limited, 1009); assert.equal(f.received.length, 0);
  // These raw connections do not advertise durable-chat-v1, so the relay records the
  // downgrade; drain that store write before the fixture removes the home directory.
  await f.relay.stop();
});

test('stop drains entered target work rather than releasing ownership on socket close', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Drain', idempotencyKey: randomUUID() });
  let entered, release; const active = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  await f.workspace.channel.start(async () => { entered(); await gate; });
  const request = f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'Keep ownership' }); const rejected = assert.rejects(request, /unknown/);
  await active; let stopped = false; const stop = f.client.stop().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(stopped, false);
  release(); await stop; await rejected; assert.equal(stopped, true);
});


test('missing server heartbeats destroy a silent channel without revoking or replaying work', async t => {
  const f = await fixture(t, { heartbeatMs: 10000 }, { heartbeatTimeoutMs: 200 });
  await register(f);
  let reconnects = 0; const original = f.targetVault.withSecret.bind(f.targetVault);
  f.targetVault.withSecret = (...args) => { reconnects++; return original(...args); };
  await wait(() => reconnects > 0);
  assert.notEqual(f.client.status().revoked, true);
  assert.equal(f.workspace.snapshot('operator').streams.length, 0);
});

test('regular server pings keep idle channels live without productive ownership', async t => {
  const f = await fixture(t, { heartbeatMs: 50 }, { heartbeatTimeoutMs: 300 });
  await register(f);
  await new Promise(resolve => setTimeout(resolve, 750));
  assert.equal(f.client.status().connected, true);
  assert.equal(f.relay.list('operator')[0].connected, true);
  assert.equal(f.client.status().activeRequests, 0);
});

test('Hayate agents stream seq events over outbound WSS like the PI connector, and repair via changes', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const events = []; const stop = f.relay.subscribe('operator', event => { if (event.type === 'event') events.push(event.envelope); });
  t.after(stop);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Streaming', idempotencyKey: randomUUID() });
  const before = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.ok(before.stream?.epoch && before.stream.seq === 0, 'a read page carries the stream head');
  await f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: 'Stream me' });
  await wait(() => events.some(e => e.kind === 'entry.appended' && e.data.message.role === 'assistant'));
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i + 1), 'contiguous per-session seq');
  assert.ok(events.every(e => e.session === stream.id && e.epoch === before.stream.epoch && e.v === 1));
  assert.equal(events[0].data.message.role, 'user');
  // `changes` returns exactly the missing events; an unknown epoch resets.
  const repair = await f.central.request('operator', agent.id, 'messages', { action: 'changes', streamId: stream.id, since: 1, epoch: before.stream.epoch });
  assert.deepEqual(repair.events.map(e => e.seq), events.slice(1).map(e => e.seq));
  const stale = await f.central.request('operator', agent.id, 'messages', { action: 'changes', streamId: stream.id, since: 1, epoch: 'other' });
  assert.equal(stale.reset, true);
  // Streams outside the shared project never leak into the event feed.
  const hidden = await f.workspace.createStream('operator', { projectId: f.other.id, title: 'Hidden' });
  const count = events.length; f.workspace.events.append(hidden.id, 'turn.status', { busy: true });
  await new Promise(resolve => setTimeout(resolve, 150)); assert.equal(events.length, count);
});

test('read pages are bounded and paginate with an immutable before cursor', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Long', idempotencyKey: randomUUID() });
  await f.workspace.store.change(data => { const s = data.streams.find(x => x.id === stream.id); for (let i = 0; i < 100; i++) s.messages.push({ id: randomUUID(), role: i % 2 ? 'assistant' : 'user', text: 'm' + i, at: i + 1 }); });
  const newest = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.equal(newest.messages.length, 40); assert.equal(newest.messages.at(-1).text, 'm99'); assert.equal(newest.historyTruncated, true);
  const older = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id, before: newest.before });
  assert.equal(older.messages.at(-1).text, 'm59'); assert.equal(older.immutable, true);
  const oldest = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id, before: older.before });
  assert.equal(oldest.messages.length, 20); assert.equal(oldest.historyTruncated, false); assert.equal(oldest.before, null);
});

test('long messages are delivered complete (page and live event), repair answers are byte-bounded, legacy changes reset', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const events = []; t.after(f.relay.subscribe('operator', event => { if (event.type === 'event') events.push(event.envelope); }));
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Long text', idempotencyKey: randomUUID() });
  const long = 'x'.repeat(30000) + 'END';
  await f.central.request('operator', agent.id, 'messages', { action: 'send', streamId: stream.id, id: randomUUID(), text: long });
  await wait(() => events.some(e => e.kind === 'entry.appended' && e.data.message.role === 'user'));
  assert.equal(events.find(e => e.data.message?.role === 'user').data.message.text, long, 'live event carries the full text');
  const page = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.equal(page.messages.find(m => m.role === 'user').text, long, 'page carries the full text');
  for (let i = 0; i < 20; i++) f.workspace.events.append(stream.id, 'text.delta', { delta: 'y'.repeat(30000) });
  const repair = await f.central.request('operator', agent.id, 'messages', { action: 'changes', streamId: stream.id, since: 0, epoch: page.stream.epoch });
  assert.ok(JSON.stringify(repair).length < 200000 && repair.more === true, 'bounded repair answer continues with more');
  assert.equal(repair.seq, repair.events.at(-1).seq, 'a truncated answer continues from its last returned event');
  // Following the cursor page by page yields every event exactly once, in order.
  const seen = []; let cursor = 0, pages = 0, result;
  do { result = await f.central.request('operator', agent.id, 'messages', { action: 'changes', streamId: stream.id, since: cursor, epoch: page.stream.epoch }); seen.push(...result.events.map(e => e.seq)); cursor = result.events.at(-1)?.seq ?? cursor; pages++; } while (result.more && pages < 20);
  assert.ok(pages > 1, 'needed more than one page');
  assert.deepEqual(seen, Array.from({ length: seen.length }, (_, i) => i + 1), 'no event skipped or repeated across pages');
  assert.equal(seen.at(-1), f.workspace.events.head(stream.id).seq);
});

test('event streaming needs the messages capability on both the grant and the target configuration', async t => {
  for (const mode of ['grant', 'config']) {
    const f = await fixture(t, {}, mode === 'config' ? {} : {});
    let subscriptions = 0; const original = f.workspace.events.subscribe;
    f.workspace.events.subscribe = listener => { subscriptions++; const stop = original(listener); return () => { subscriptions--; stop(); }; };
    const restricted = mode === 'grant' ? ['projects', 'streams', 'activity'] : CAPABILITIES;
    if (mode === 'config') { await f.client.stop(); }
    const client = mode === 'config' ? new OutboundAgentLink({ home: path.join(f.home, 'restricted'), agent: 'Restricted', workspace: f.workspace, credentials: f.targetVault, config: { projects: { 'central-project': f.project.id }, capabilities: ['projects', 'streams', 'activity'], relays: [{ origin: f.origin, caFile: f.config.certFile }] }, reconnectMinMs: 50, reconnectMaxMs: 100 }) : f.client;
    if (mode === 'config') { await client.open(); t.after(() => client.stop()); }
    const invite = await f.relay.invite('operator', { name: 'Restricted ' + mode, capabilities: restricted.filter(c => CAPABILITIES.includes(c)) });
    const connection = await client.enroll(f.origin, invite.code);
    await wait(() => client.status().connected && f.relay.list('operator')[0]?.connected);
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(subscriptions, 0, `${mode}: a connection without messages never subscribes to workspace events`);
    assert.ok(connection.capabilities.length > 0);
  }
});

test('the invitation comes with a complete prompt, lives one hour, and the agent tool really enrolls', async t => {
  const f = await fixture(t);
  const before = Date.now();
  const invite = await f.relay.invite('operator', { name: 'Minerva' });
  assert.ok(invite.expiresAt - before >= 3600000 - 1000 && invite.expiresAt - before <= 3600000 + 5000, 'one hour, not five minutes');
  assert.ok(invite.prompt.includes(invite.code), 'the code is inside the prompt');
  assert.ok(invite.prompt.includes(f.origin), 'the dashboard URL is inside the prompt');
  assert.ok(invite.prompt.includes('"Minerva"'), 'the agent name is inside the prompt');
  assert.match(invite.prompt, /plugin_agent_link_connect/, 'it names a real tool, not a slash command');
  assert.ok(invite.prompt.includes(`/component install agent-link latest relay=${f.origin}`), 'the operator gets the supported component installation command for this relay');
  assert.match(invite.prompt, /installing code is reserved to the operator/, 'the agent cannot install its own connection component');
  assert.match(invite.prompt, /\/sudo/);
  assert.match(invite.prompt, /\/restart/);
  assert.doesNotMatch(invite.prompt, /agent-link-outbound\.json|agent-link\/outbound\.mjs/, 'no obsolete manual plugin configuration');
  assert.doesNotMatch(invite.prompt, /\/agent-link-outbound enroll/, 'no command the agent cannot run');
  assert.doesNotMatch(await readFile(path.join(f.centralHome, 'agent-link-relay/state.json'), 'utf8'), new RegExp(invite.code), 'the relay still stores only a hash');
  const tool = connectTool(f.client);
  assert.match(tool.name, /^plugin_[a-z][a-z0-9_]*$/, 'valid host tool name');
  assert.equal(tool.parameters.type, 'object');
  await assert.rejects(tool.execute({ action: 'enroll', endpoint: f.origin }, {}), /needs endpoint and code/);
  await assert.rejects(tool.execute({ action: 'nope' }, {}), /action enroll or status/);
  assert.equal(JSON.parse(await tool.execute({ action: 'status' }, {})).connected, false);
  await assert.rejects(tool.execute({ action: 'enroll', endpoint: f.origin, code: '   ' }, {}), /needs endpoint and code/, 'a blank code never reaches the relay');
  const status = JSON.parse(await tool.execute({ action: 'enroll', endpoint: f.origin, code: ` ${invite.code}\n` }, {}));
  assert.ok(status.id, 'enrolled through the tool');
  await wait(() => f.client.status().connected && f.relay.list('operator')[0]?.connected);
  assert.equal(JSON.parse(await tool.execute({ action: 'status' }, {})).connected, true);
  await assert.rejects(tool.execute({ action: 'enroll', endpoint: f.origin, code: invite.code }, {}), /already configured|refused/, 'the code is single use');
});

test('typed invitations persist type and reject unsupported types without creating invitations', async t => {
  const f = await fixture(t);
  for (const agentType of ['pi', 'hermes']) {
    const invite = await f.relay.invite('operator', { name: 'Typed host', agentType });
    assert.equal(invite.agentType, agentType); assert.match(invite.prompt, new RegExp(agentType + ':pair'));
    const state = JSON.parse(await readFile(path.join(f.centralHome, 'agent-link-relay/state.json'), 'utf8'));
    assert.equal(state.invitations.at(-1).agentType, agentType);
    assert.ok(!JSON.stringify(state).includes(invite.code));
  }
  const before = f.relay.store.read().invitations.length;
  await assert.rejects(f.relay.invite('operator', { name: 'Bad', agentType: 'openai' }), /Invalid outbound invitation/);
  assert.equal(f.relay.store.read().invitations.length, before);
});

test('an invitation expires after its lifetime and the lifetime is bounded', async t => {
  const f = await fixture(t, { invitationLifetimeMs: 1000 });
  const invite = await f.relay.invite('operator', { name: 'Short' });
  assert.ok(invite.expiresAt - Date.now() <= 1000);
  // Persist expiration before attempting enrollment; a host/container clock jump
  // must not turn a guessed 1.1-second sleep into a still-valid invitation.
  await f.relay.store.change(data => {
    assert.equal(data.invitations.length, 1);
    data.invitations[0].expiresAt = Date.now() - 1;
  });
  await assert.rejects(f.client.enroll(f.origin, invite.code), /refused|failed|Invalid/);
  assert.throws(() => new AgentRelay({ home: f.centralHome, origin: f.origin, host: '127.0.0.1', port: 1, invitationLifetimeMs: 999 }), /Invalid invitation lifetime/);
  assert.throws(() => new AgentRelay({ home: f.centralHome, origin: f.origin, host: '127.0.0.1', port: 1, invitationLifetimeMs: 86400001 }), /Invalid invitation lifetime/);
});

test('loading the outbound plugin registers the connect tool next to the command', async t => {
  const f = await fixture(t);
  await writeFile(path.join(f.targetHome, 'agent-link-outbound.json'), JSON.stringify({ relays: [{ origin: f.origin, caFile: f.config.certFile }], capabilities: CAPABILITIES, projects: {}, shareStandalone: true }));
  const tools = [], commands = [], stops = [];
  const services = new Map([['workspaces', { version: 1, implementation: f.workspace }], ['credentials', { version: 1, implementation: f.targetVault }]]);
  await outboundPlugin.activate({ foregroundWork: work => work(), services: { get: name => services.get(name) }, home: path.join(f.targetHome, '.'), agent: 'Minerva', onStop: fn => stops.push(fn), registerService() {}, registerChannel() {}, registerCommand: c => commands.push(c.name), registerTool: x => tools.push(x.name) });
  t.after(async () => { for (const stop of stops) await stop(); });
  assert.deepEqual(tools, ['plugin_agent_link_connect'], 'the agent has a real tool for it');
  assert.deepEqual(commands, ['agent-link-outbound']);
});

test('an operator-released configuration overlay (Core api.config) changes the relay allowlist live, no restart', async t => {
  const f = await fixture(t);
  const base = { relays: [{ origin: 'https://other.example' }], capabilities: CAPABILITIES, projects: {}, shareStandalone: true };
  let effective = base; const listeners = [];
  const config = { read: async file => { assert.equal(file, 'agent-link-outbound.json'); return structuredClone(effective); }, onChange: (file, fn) => { listeners.push(fn); return () => listeners.splice(listeners.indexOf(fn), 1); } };
  const stops = []; let client;
  const services = new Map([['workspaces', { version: 1, implementation: f.workspace }], ['credentials', { version: 1, implementation: f.targetVault }]]);
  await outboundPlugin.activate({ config, foregroundWork: work => work(), services: { get: name => services.get(name) }, home: f.targetHome, agent: 'Minerva', onStop: fn => stops.push(fn), registerService: (name, version, impl) => { client = impl; }, registerChannel() {}, registerCommand() {}, registerTool() {} });
  t.after(async () => { for (const stop of stops.reverse()) await stop(); });
  const invite = await f.relay.invite('operator', { name: 'Overlay' });
  await assert.rejects(client.enroll(f.origin, invite.code), /not in the operator allowlist/, 'installation allowlist applies first');
  // The agent sets the released key; Core reports the change.
  effective = { ...base, relays: [...base.relays, { origin: f.origin, caFile: f.config.certFile }] };
  for (const fn of listeners) fn(); await new Promise(resolve => setTimeout(resolve, 20));
  const connection = await client.enroll(f.origin, invite.code);
  assert.equal(connection.endpoint, f.origin);
  // An invalid overlay value is refused; the previous policy stays.
  effective = { ...base, relays: 'not-a-list' };
  for (const fn of listeners) fn(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(client.policy.has(f.origin), 'invalid change rejected, previous policy kept');
  // Connected and approved: the relay reads data through the link.
  for (let i = 0; i < 100 && !f.relay.list('operator')[0]?.connected; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const agent = await f.relay.accept('operator', connection.id, f.central);
  await f.central.request('operator', agent.id, 'streams', { action: 'list', projectId: f.project.id });
  // Removing the relay from the allowlist cuts the live connection: no further requests, no reconnect.
  effective = base;
  for (const fn of listeners) fn(); await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(client.status().connected, false);
  await assert.rejects(f.central.request('operator', agent.id, 'streams', { action: 'list', projectId: f.project.id }));
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(client.status().connected, false, 'no reconnect to a relay that is no longer allowed');
  assert.equal(listeners.length, 1); for (const stop of stops.reverse()) await stop(); stops.length = 0;
  assert.equal(listeners.length, 0, 'unsubscribed on stop');
});

test('the relay passes the fixed reason "limit" on (a chat limit of the agent is not "older connector"), and still drops unknown words', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../websocket-relay.mjs', import.meta.url), 'utf8');
  const reasons = /const REFUSAL_REASONS = new Set\(\[([^\]]*)\]\)/.exec(source)?.[1].split(',').map(item => item.trim().replace(/'/g, ''));
  assert.ok(reasons, 'the list of refusal reasons exists');
  for (const word of ['limit', 'conflict', 'not-found', 'too-large', 'timeout', 'unavailable', 'invalid', 'forbidden']) assert.ok(reasons.includes(word), `${word} travels on`);
  assert.equal(reasons.includes('anything-else'), false);
});

test('a refusal names its reason end to end (not found is not "older connector"); the reason is one fixed word', async t => {
  const f = await fixture(t); const { agent } = await register(f);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Reasons', idempotencyKey: randomUUID() });
  const refusal = request => f.central.request('operator', agent.id, 'messages', request).then(() => null, error => error);
  // A picture that does not exist in a chat that does: the agent says "not found" (it is NOT an old connector).
  const missing = await refusal({ action: 'image-read', streamId: stream.id, messageId: 'nope', index: 0, offset: 0 });
  assert.ok(missing, 'refused'); assert.match(missing.message, /Target refused/); assert.equal(missing.reason, 'not-found');
  // A chat that does not exist (anymore) is "not found" as well.
  const gone = await refusal({ action: 'read', streamId: 'does-not-exist' });
  assert.equal(gone.reason, 'not-found');
  for (const error of [missing, gone]) assert.deepEqual(Object.keys(error).filter(key => !['code'].includes(key)), ['reason'], 'only the fixed word is attached');
});
