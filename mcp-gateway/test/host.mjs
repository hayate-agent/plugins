import assert from 'node:assert/strict';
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
const harness = new Harness({ runtime, tickMs: 60000, log: () => {}, admins: ['operator'] }); const plugins = new PluginHost();
try {
  await writeFile(path.join(home, 'mcp-gateway.json'), JSON.stringify({ listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp' },
    clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'claude', match: { clientIds: ['claude-code'] } }] }), { mode: 0o600 });
  const contexts = new ExecutionContexts(path.join(home, 'contexts.json'), home);
  await contexts.load();
  await plugins.load([
    fileURLToPath(new URL('../../workspace/index.mjs', import.meta.url)),
    fileURLToPath(new URL('../index.mjs', import.meta.url)),
  ], { home, cwd: home, agent: 'Fixture', executionContexts: {
    get: key => contexts.get(key), bind: (key, value) => harness.withForegroundWork(() => contexts.bind(key, value)),
  }, foregroundWork: work => harness.withForegroundWork(work) }, []);
  for (const channel of plugins.channels.values()) harness.addChannel(channel);
  await harness.start();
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
  console.log('MCP gateway native host: literal channel, isolated conversations, poll result, scoped stop passed.');
} finally { await harness.stop(0); await plugins.stop(); await idp.stop(); await rm(home, { recursive: true, force: true }); }
