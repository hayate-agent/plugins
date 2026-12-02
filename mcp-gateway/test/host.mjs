import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';
// End to end against the real host: Harness + PluginHost + literal channel + scoped cancel.
const core = path.resolve(process.argv[2]); const load = file => import(pathToFileURL(path.join(core, file)).href);
const { Harness } = await load('src/harness.ts'); const { FakeRuntime } = await load('test/fakes.ts'); const { PluginHost } = await load('src/plugins.ts');
const home = await mkdtemp(path.join(os.tmpdir(), 'mcp-host-'));
const idp = await fakeProvider();
const runtime = new FakeRuntime();
const harness = new Harness({ runtime, tickMs: 60000, log: () => {}, admins: ['operator'] }); const plugins = new PluginHost();
try {
  await writeFile(path.join(home, 'mcp-gateway.json'), JSON.stringify({ listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp' },
    clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'claude', match: { clientIds: ['claude-code'] } }] }), { mode: 0o600 });
  await plugins.load([fileURLToPath(new URL('../index.mjs', import.meta.url))], { home, cwd: home, agent: 'Fixture' }, []);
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
  await until(async () => (await call('codex-cli', 'hayate_get', { id: order.id })).status === 'done', 'order done');
  const done = await call('codex-cli', 'hayate_get', { id: order.id });
  assert.match(done.result, /summarise the repo/); assert.match(done.result, /^echo: /);
  assert.ok(harness.state('plugin:mcp:codex'), 'own conversation per client');

  // 2. A command is a literal text, never executed, and the client is never the operator.
  const command = await call('codex-cli', 'hayate_submit', { text: '/sudo' });
  await until(async () => (await call('codex-cli', 'hayate_get', { id: command.id })).status === 'done', 'literal done');
  assert.match((await call('codex-cli', 'hayate_get', { id: command.id })).result, /^echo: .*\/sudo/s, 'reached the model as text, not as a command');

  // 3. Stop: queued order removed before it runs; foreign client cannot touch it.
  const release = runtime.sessions.get('plugin:mcp:codex').hold();
  const running = await call('codex-cli', 'hayate_submit', { text: 'long one' });
  await until(() => harness.state('plugin:mcp:codex').running, 'running');
  const queued = await call('codex-cli', 'hayate_submit', { text: 'queued one' });
  assert.equal((await call('claude-code', 'hayate_stop', { id: queued.id })).error, 'No such order');
  assert.equal((await call('codex-cli', 'hayate_stop', { id: queued.id })).status, 'cancelled');
  assert.equal(harness.state('plugin:mcp:codex').queue.length, 0, 'removed from the host queue');
  // Running order: the host aborts it, the status follows.
  const stopping = await call('codex-cli', 'hayate_stop', { id: running.id });
  assert.equal(stopping.stopping, true);
  release();
  await until(async () => (await call('codex-cli', 'hayate_get', { id: running.id })).status === 'cancelled', 'running cancelled');
  assert.deepEqual((await call('claude-code', 'hayate_list', {})).orders, []);
  assert.equal(service.list().length, 4, 'the operator sees every order');
  console.log('MCP gateway native host: literal channel, per-client conversation, poll result, scoped stop passed.');
} finally { await harness.stop(0); await plugins.stop(); await idp.stop(); await rm(home, { recursive: true, force: true }); }
