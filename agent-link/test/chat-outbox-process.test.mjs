// Backend restart across real OS processes: the WebUI administration backend
// (dashboard-api/standalone.mjs: identity login, TLS, REST/WSS, AgentHub, Agent Link
// relay, chat outbox) runs as a child process and is killed and started fresh against
// its persisted home. The disposable agent (Workspace + OutboundAgentLink) runs here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setup } from './fixture.mjs';
import { OutboundAgentLink } from '../websocket-client.mjs';
import { CAPABILITIES } from '../workspace-protocol.mjs';
import { WebSocket } from '../vendor/websocket.mjs';
import { passwordRecord } from '../../identity/service.mjs';

const STANDALONE = fileURLToPath(new URL('../../dashboard-api/standalone.mjs', import.meta.url));
const PASSWORD = 'fixture-password-process';

async function wait(fn, timeout = 15_000) { const until = Date.now() + timeout; while (!(await fn())) { if (Date.now() > until) throw Error('Condition did not become true'); await new Promise(resolve => setTimeout(resolve, 25)); } }

async function processStack(t) {
  const f = await setup(t); await f.server.stop();
  const home = path.join(f.home, 'administration'); await mkdir(home, { mode: 0o700 });
  await writeFile(path.join(home, 'identity.json'), JSON.stringify({ username: 'operator', password: await passwordRecord(PASSWORD) }), { mode: 0o600 });
  const ca = await readFile(f.config.certFile);
  const env = { ...process.env, HAYATE_ADMIN_HOME: home, HAYATE_ADMIN_ORIGIN: f.origin, HAYATE_ADMIN_HOST: '127.0.0.1', HAYATE_ADMIN_PORT: String(f.config.port), HAYATE_ADMIN_TLS_KEY: f.config.keyFile, HAYATE_ADMIN_TLS_CERT: f.config.certFile };
  const backends = [];
  const startBackend = async () => {
    const child = spawn(process.execPath, [STANDALONE], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    backends.push(child); let output = '';
    child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
    await wait(() => output.includes('administration ready') || child.exitCode !== null, 20_000);
    if (child.exitCode !== null) throw Error('Backend exited: ' + output);
    return child;
  };
  const killBackend = async (child, signal = 'SIGKILL') => { const exited = once(child, 'exit'); child.kill(signal); const [code, sig] = await exited; return { code, signal: sig }; };
  let client;
  t.after(async () => { await client?.stop(); for (const child of backends) if (child.exitCode === null && child.signalCode === null) await killBackend(child); });
  const call = (method, route, body, cookie) => new Promise((resolve, reject) => {
    const req = request(f.origin + route, { ca, method, headers: { ...(method !== 'GET' ? { Origin: f.origin, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) } }, res => {
      const chunks = []; res.on('data', data => chunks.push(data));
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); let parsed; try { parsed = JSON.parse(text); } catch { parsed = text; } resolve({ status: res.statusCode, headers: res.headers, body: parsed }); });
    }); req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const login = async () => { const res = await call('POST', '/api/auth/login', { username: 'operator', password: PASSWORD }); assert.equal(res.status, 200); return res.headers['set-cookie'][0].split(';')[0]; };
  const makeClient = () => new OutboundAgentLink({ home: f.targetHome, agent: 'Disposable process-test agent', workspace: f.workspace, credentials: f.targetVault,
    config: { projects: { 'central-project': f.project.id }, capabilities: CAPABILITIES, relays: [{ origin: f.origin, caFile: f.config.certFile }] }, reconnectMinMs: 50, reconnectMaxMs: 200 });
  const live = cookie => {
    const socket = new WebSocket(f.origin.replace('https:', 'wss:') + '/api/workspace/live', 'hayate.workspace.v1', { origin: f.origin, ca, headers: { Cookie: cookie } });
    const frames = []; socket.on('message', data => frames.push(JSON.parse(data.toString()))); socket.on('error', () => {});
    t.after(() => socket.terminate());
    return { socket, frames, opened: once(socket, 'open') };
  };
  let backend = await startBackend(); let cookie = await login();
  // Enrollment through the real backend REST + Agent Link WSS (invite, enroll, accept).
  const invite = await call('POST', '/api/workspace/agent-relay', { name: 'Disposable agent' }, cookie); assert.equal(invite.status, 201);
  client = makeClient(); await client.open();
  const connection = await client.enroll(f.origin, invite.body.code);
  await wait(async () => client.status().connected && (await call('GET', '/api/workspace/agent-relay', undefined, cookie)).body.agents?.find(entry => entry.id === connection.id)?.connected);
  const accepted = await call('POST', `/api/workspace/agent-relay/${connection.id}/accept`, {}, cookie); assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const agent = accepted.body;
  const created = await call('POST', `/api/workspace/agents/${agent.id}/request`, { capability: 'streams', input: { action: 'create', projectId: f.project.id, title: 'Process restart', idempotencyKey: randomUUID() } }, cookie);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const stream = created.body;
  const roster = async () => (await call('GET', '/api/workspace/agents', undefined, cookie)).body.agents.find(entry => entry.id === agent.id);
  const status = async id => (await call('GET', '/api/workspace/chat-outbox/' + id, undefined, cookie)).body;
  const stored = id => f.workspace.stream('operator', stream.id).messages.filter(message => message.id === id);
  return { f, home, agent, stream, call, roster, status, stored, live, startBackend, killBackend, makeClient,
    get backend() { return backend; }, set backend(value) { backend = value; },
    get cookie() { return cookie; }, async relogin() { cookie = await login(); return cookie; },
    get client() { return client; },
    async stopAgent() { await client.stop(); await wait(async () => (await roster())?.connected === false); },
    async startAgent() { client = makeClient(); await client.open(); } };
}

test('separate processes: a chat queued while the agent is offline survives SIGKILL of the backend and is delivered once by a fresh backend process', { timeout: 120_000 }, async t => {
  const s = await processStack(t);
  const online = await s.roster();
  assert.equal(online.connected, true); assert.ok(online.features.includes('durable-chat-v1'), JSON.stringify(online.features));
  await s.stopAgent();
  // Offline roster read: listed, offline, still durable-eligible.
  const offline = await s.roster();
  assert.equal(offline.connected, false); assert.ok(offline.features.includes('durable-chat-v1'));
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Queued offline, survives a killed backend process' };
  // Without the operator session the outbox refuses and queues nothing.
  assert.equal((await s.call('POST', '/api/workspace/chat-outbox', message)).status, 401);
  const queued = await s.call('POST', '/api/workspace/chat-outbox', message, s.cookie);
  assert.equal(queued.status, 202, JSON.stringify(queued.body)); assert.equal(queued.headers['x-hayate-op-duplicate'], '0'); assert.equal(queued.body.message.state, 'queued');
  const journal = JSON.parse(await readFile(path.join(s.home, 'webui', 'chat-outbox.json'), 'utf8'));
  assert.equal(journal.entries.filter(entry => entry.id === message.id).length, 1);
  const firstPid = s.backend.pid;
  const killed = await s.killBackend(s.backend);
  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(s.f.received.length, 0); assert.equal(s.stored(message.id).length, 0);
  // Fresh backend process + fresh stores against the persisted home.
  s.backend = await s.startBackend(); assert.notEqual(s.backend.pid, firstPid);
  await s.relogin();
  const ws = s.live(s.cookie); await ws.opened;
  const afterRestart = await s.status(message.id);
  assert.equal(afterRestart.state === 'queued' || afterRestart.state === 'sending', true, JSON.stringify(afterRestart));
  assert.equal((await s.roster()).connected, false);
  // Reconnect the disposable agent: the new process delivers the journaled chat.
  await s.startAgent();
  await wait(async () => (await s.status(message.id)).state === 'delivered', 30_000);
  await wait(() => ws.frames.some(frame => frame.type === 'chat-status' && frame.message.id === message.id && frame.message.state === 'delivered'));
  assert.ok(ws.frames.some(frame => frame.type === 'roster'), 'reconnect signalled a roster refresh over WSS');
  assert.equal((await s.roster()).connected, true);
  assert.equal(s.f.received.length, 1, 'exactly one admission at the agent'); assert.equal(s.stored(message.id).length, 1); assert.equal(s.stored(message.id)[0].accepted, true);
  // A stale browser repeat after the restart is the same message, never a second admission.
  const again = await s.call('POST', '/api/workspace/chat-outbox', message, s.cookie);
  assert.equal(again.status, 202); assert.equal(again.headers['x-hayate-op-duplicate'], '1'); assert.equal(again.body.message.state, 'delivered');
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(s.f.received.length, 1);
  // Clean stop of the second process (SIGTERM path).
  assert.equal((await s.killBackend(s.backend, 'SIGTERM')).code, 0);
});

test('separate processes: the backend is killed while the agent processes the chat (lost receipt); the fresh process retries the same id and the agent admits it once', { timeout: 120_000 }, async t => {
  const s = await processStack(t);
  let entered, release; const active = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  await s.f.workspace.channel.start(async input => { s.f.received.push(input); entered(); await gate; });
  const message = { id: randomUUID(), agentId: s.agent.id, streamId: s.stream.id, text: 'Receipt lost with the backend process' };
  assert.equal((await s.call('POST', '/api/workspace/chat-outbox', message, s.cookie)).status, 202);
  await active;
  // The agent holds the message; the backend dies before its receipt arrives.
  await s.killBackend(s.backend);
  s.backend = await s.startBackend(); await s.relogin();
  const ws = s.live(s.cookie); await ws.opened;
  assert.notEqual((await s.status(message.id)).state, 'delivered');
  release();
  await wait(async () => (await s.status(message.id)).state === 'delivered', 30_000);
  await wait(() => ws.frames.some(frame => frame.type === 'chat-status' && frame.message.id === message.id && frame.message.state === 'delivered'));
  assert.ok((await s.status(message.id)).attempts >= 2, 'the fresh process had to retry the uncertain attempt');
  assert.equal(s.f.received.length, 1, 'Core received the message exactly once'); assert.equal(s.stored(message.id).length, 1);
});
