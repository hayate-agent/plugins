import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { WebSocket } from '../../agent-link/vendor/websocket.mjs';
import { SUBPROTOCOL } from '../../browser-bridge/service.mjs';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';
// End to end against the real host: Harness + PluginHost + literal channel + scoped cancel.
const core = path.resolve(process.argv[2]); const load = file => import(pathToFileURL(path.join(core, file)).href);
const { Harness } = await load('src/harness.ts'); const { FakeRuntime } = await load('test/fakes.ts'); const { PluginHost } = await load('src/plugins.ts');
const { ExecutionContexts } = await load('src/execution-contexts.ts');
const home = await mkdtemp(path.join(os.tmpdir(), 'mcp-host-'));
const idp = await fakeProvider();
const runtime = new FakeRuntime(text => text === 'summarise the repo'
  ? 'The repository has three modules; verified against the package manifests.\nAPI_KEY="fixture value"'
  : text === 'silence' ? 'NO_REPLY' : `echo: ${text}`);
const plugins = new PluginHost();
const harness = new Harness({ runtime, tickMs: 60000, log: () => {}, admins: ['operator'], updateBlockers: () => plugins.updateBlockers() });
let browserHttp;
try {
  await writeFile(path.join(home, 'mcp-gateway.json'), JSON.stringify({ listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp' },
    clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'claude', match: { clientIds: ['claude-code'] } }] }), { mode: 0o600 });
  const contexts = new ExecutionContexts(path.join(home, 'contexts.json'), home);
  await contexts.load();
  await plugins.load([
    fileURLToPath(new URL('../../workspace/index.mjs', import.meta.url)),
    fileURLToPath(new URL('../index.mjs', import.meta.url)),
    fileURLToPath(new URL('../../browser-bridge/index.mjs', import.meta.url)),
  ], { home, cwd: home, agent: 'Fixture', executionContexts: {
    get: key => contexts.get(key), bind: (key, value) => harness.withForegroundWork(() => contexts.bind(key, value)),
  }, foregroundWork: work => harness.withForegroundWork(work) }, []);
  for (const channel of plugins.channels.values()) harness.addChannel(channel);
  await harness.start();
  // Externally loaded owners must not make native update admission unavailable (Peter: 'plugin 1', 'plugin 2').
  if (typeof plugins.updateBlockers === 'function') assert.deepEqual(plugins.updateBlockers(), []);
  const service = plugins.services.get('mcp-gateway').implementation;
  const url = `http://127.0.0.1:${service.port()}/mcp`;
  let seq = 0;
  const call = async (azp, name, args) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + idp.token({ aud: 'hayate-mcp', azp }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await response.json();
    return body.result.isError ? { error: body.result.content[0].text } : body.result.structuredContent;
  };
  const until = async (check, what) => { for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 10)); } throw Error('Timed out: ' + what); };

  // Real host admission for both plugin owners, with a loopback device and OAuth client.
  assert.deepEqual(plugins.updateBlockers(), []);
  const { bridge, handleRequest, handleUpgrade } = plugins.services.get('browser-bridge').implementation;
  browserHttp = createServer(handleRequest);
  browserHttp.on('upgrade', handleUpgrade);
  browserHttp.listen(0, '127.0.0.1');
  await once(browserHttp, 'listening');
  const deviceBase = `http://127.0.0.1:${browserHttp.address().port}/api/browser/v1/`;
  const device = { name: 'fixture', browser: 'chromium', version: '1' };
  const devicePost = (route, body, credential) => fetch(deviceBase + route, { method: 'POST', headers: {
    'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}),
  }, body: JSON.stringify(body) });
  const { code, pairingId } = await bridge.issuePairing('operator');
  const { credential } = await (await devicePost('pairings/claim', { code, device })).json();
  await bridge.approve('operator', pairingId);
  const { ticket } = await (await devicePost('tickets', {}, credential)).json();
  const socketUrl = deviceBase.replace('http:', 'ws:') + 'socket';
  const connect = () => new WebSocket(socketUrl, [SUBPROTOCOL, `ticket.${ticket}`]);
  await until(() => harness.updateAdmissionStatus().status === 'idle', 'startup and pairing settled');
  const lease = harness.acquireUpdateAdmission(10000);
  assert.equal(lease.status, 'admitted');
  assert.equal((await devicePost('tickets', {}, credential)).status, 503);
  const partialClaim = request(deviceBase + 'pairings/claim', { method: 'POST', headers: {
    'content-type': 'application/json', 'content-length': 10,
  } });
  try {
    const refusal = once(partialClaim, 'response');
    partialClaim.flushHeaders(); // do not send a body: rejection must precede body I/O
    const [rejectedClaim] = await refusal;
    assert.equal(rejectedClaim.statusCode, 503);
    rejectedClaim.resume();
  } finally { partialClaim.destroy(); }
  await assert.rejects(bridge.issuePairing('operator'), { code: 'UNAVAILABLE', status: 503 });
  await assert.rejects(service.stop('no-order'), { code: 'MCP_UPDATE_UNAVAILABLE', status: 503 });
  const refusedSocket = await new Promise(resolve => {
    const ws = connect(); ws.on('error', () => {});
    ws.once('unexpected-response', (_req, response) => { response.resume(); resolve(response.statusCode); });
  });
  assert.equal(refusedSocket, 503);
  const token = idp.token({ aud: 'hayate-mcp', azp: 'codex-cli' });
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const submit = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hayate_submit', arguments: { text: 'not admitted' } } });
  assert.equal((await fetch(url, { method: 'POST', headers, body: submit })).status, 503);
  assert.deepEqual(service.list(), [], 'fenced request never committed an order');
  assert.equal(harness.releaseUpdateAdmission(lease.lease_id), true);

  // The rejected upgrade did not consume the ticket. An idle open socket does not block admission.
  const socket = connect();
  await once(socket, 'open');
  let frameReady = once(socket, 'message');
  socket.send(JSON.stringify({ type: 'hello', v: 1 }));
  assert.equal(JSON.parse((await frameReady)[0]).type, 'welcome');
  assert.equal(harness.updateAdmissionStatus().status, 'idle');
  frameReady = once(socket, 'message');
  const pendingCommand = bridge.open('fixture', 'operator', { url: 'https://example.test/' });
  const frame = JSON.parse((await frameReady)[0]);
  assert.equal(harness.acquireUpdateAdmission(10000).status, 'busy');
  socket.send(JSON.stringify({ type: 'result', requestId: frame.requestId, status: 'completed' }));
  assert.equal((await pendingCommand).status, 'completed');
  assert.equal(harness.updateAdmissionStatus().status, 'idle');

  // A request owns its work before authentication/body IO, even before a turn exists.
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' });
  const http = request(url, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(ping) } });
  const pingResult = once(http, 'response');
  try {
    http.write(ping.slice(0, 1));
    await until(() => harness.updateAdmissionStatus().status === 'busy', 'MCP HTTP request enters foreground work');
    assert.deepEqual(service.list(), []);
    assert.equal(harness.acquireUpdateAdmission(10000).status, 'busy');
  } finally { http.end(ping.slice(1)); }
  const [response] = await pingResult;
  assert.equal(response.statusCode, 200);
  for await (const _chunk of response) { /* drain */ }
  await until(() => harness.updateAdmissionStatus().status === 'idle', 'entered MCP HTTP work settled');

  // 1. Submit -> the agent works on it in the client's own conversation -> poll the result.
  const order = await call('codex-cli', 'hayate_submit', { text: 'summarise the repo' });
  assert.equal(order.status, 'queued');
  // Compatibility runs on older Cores too. On a paired host, the first
  // terminal poll must already be sufficient; do not wait for both fields.
  const { readFile } = await import('node:fs/promises');
  const types = await readFile(path.join(core, 'src/types.ts'), 'utf8');
  const reliable = types.includes('finalReplies?: 1');
  const marksFinal = types.includes('finalReply?: true');
  let done;
  await until(async () => (done = await call('codex-cli', 'hayate_get', { id: order.id })).status === 'done', 'first terminal poll');
  const expected = 'The repository has three modules; verified against the package manifests.\n[redacted credential detail]';
  if (reliable) {
    assert.equal(done.resultStatus, 'released');
    assert.equal(done.result, expected);
  } else {
    assert.ok(done.result === undefined || marksFinal && done.result === expected);
  }
  const silent = await call('codex-cli', 'hayate_submit', { text: 'silence' });
  let empty;
  await until(async () => (empty = await call('codex-cli', 'hayate_get', { id: silent.id })).status === 'done', 'empty reply settled');
  assert.equal(empty.resultStatus, 'unavailable');
  assert.equal(empty.result, undefined);
  assert.equal((await call('claude-code', 'hayate_get', { id: order.id })).error, 'No such order');
  const sessionKeys = [...runtime.sessions.keys()];
  const scope = sessionKeys.find(key => key.endsWith(`:chat-${order.id}`));
  assert.match(scope ?? '', /^plugin:mcp:oauth-[a-f0-9]{64}:chat-[0-9a-f-]{36}$/);
  assert.ok(sessionKeys.includes(`${scope.split(':chat-')[0]}:chat-${silent.id}`), 'another chat of the same principal has its own session');
  assert.equal(runtime.sessions.get(scope).prompts.length, 1, 'the other chat did not enter the first model session');

  // 2. A command is a literal text, never executed, and the client is never the operator.
  const command = await call('codex-cli', 'hayate_submit', { text: '/sudo' });
  await until(async () => (await call('codex-cli', 'hayate_get', { id: command.id })).status === 'done', 'literal done');
  assert.match(service.get(command.id).result, /^echo: .*\/sudo/s, 'reached the model as text, not as a command');

  // 3. Queue both follow-ups in the original chat; a new conversation would have its own queue.
  const release = runtime.sessions.get(scope).hold();
  const running = await call('codex-cli', 'hayate_submit', { text: 'long one', conversationId: order.id });
  assert.equal(running.status, 'queued');
  await until(() => harness.state(scope).running, 'running');
  const queued = await call('codex-cli', 'hayate_submit', { text: 'queued one', conversationId: order.id });
  assert.equal(queued.status, 'queued');
  assert.equal(harness.state(scope).queue.length, 1, 'follow-up is queued in the original host session');
  assert.equal((await call('claude-code', 'hayate_stop', { id: queued.id })).error, 'No such order');
  assert.equal((await call('codex-cli', 'hayate_stop', { id: queued.id })).status, 'cancelled');
  assert.equal(harness.state(scope).queue.length, 0, 'removed from the host queue');
  // Running order: the host aborts it, the status follows.
  const stopping = await call('codex-cli', 'hayate_stop', { id: running.id });
  // Cancellation can become terminal before the stop response is serialized.
  assert.ok(stopping.stopping === true || stopping.status === 'cancelled', `stop must be acknowledged or already cancelled: ${JSON.stringify(stopping)}`);
  release();
  await until(async () => (await call('codex-cli', 'hayate_get', { id: running.id })).status === 'cancelled', 'running cancelled');
  assert.deepEqual((await call('claude-code', 'hayate_list', {})).orders, []);
  assert.equal(service.list().length, 5, 'the operator sees every order');
  console.log('Browser Bridge and MCP native host: update admission, literal channel, isolated conversations, poll result, scoped stop passed.');
} finally {
  await harness.stop(0);
  await plugins.stop();
  if (browserHttp) await new Promise(resolve => { browserHttp.close(resolve); browserHttp.closeAllConnections(); });
  await idp.stop();
  await rm(home, { recursive: true, force: true });
}
