import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fakeProvider } from '../shared/test/oidc-provider.mjs';
import { start } from './main.mjs';
import { Store } from '../shared/store.mjs';
import { HermesOrders } from './orders.mjs';

const run = n => 'run_' + String(n).padStart(32, '0');

const owner = (dir, action) => new Promise((resolve, reject) => {
  const req = request({ socketPath: path.join(dir, 'owner.sock'), path: '/' + action, method: action === 'status' ? 'GET' : 'POST' }, res => {
    let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
    res.on('end', () => resolve([res.statusCode, JSON.parse(body)])); res.on('error', reject);
  });
  req.on('error', reject); req.end();
});

test('private owner socket toggles only this profile and persists across restart', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'hm-'));
  const idp = await fakeProvider();
  const config = { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', nativeUrl: 'http://127.0.0.1:49100/p/fixture',
    oauth: { issuer: idp.issuer, audience: 'hermes-test', scopes: ['orders'] }, clients: [{ id: 'group', match: { groups: ['fixture'] } }] };
  let srv;
  t.after(async () => { await srv?.close(); await idp.stop(); await rm(home, { recursive: true, force: true }); });
  const launch = async () => { srv = await start({ dir: home, config, key: 'fixture-key' }); await srv.bindOwnerSocket(); };
  const http = (route, method) => fetch(`http://127.0.0.1:${srv.port}${route}`, { method });
  await launch();
  assert.deepEqual(await owner(home, 'status'), [200, { enabled: true, accountSetup: false }]);
  assert.equal((await http('/disable', 'POST')).status, 404);
  assert.equal((await http('/mcp', 'POST')).status, 401);
  assert.deepEqual(await owner(home, 'disable'), [200, { enabled: false, accountSetup: false }]);
  assert.equal((await http('/mcp', 'POST')).status, 503);
  assert.equal((await owner(home, 'setup'))[0], 409);
  await srv.close(); srv = undefined;
  await launch();
  assert.deepEqual(await owner(home, 'status'), [200, { enabled: false, accountSetup: false }]);
  assert.deepEqual(await owner(home, 'enable'), [200, { enabled: true, accountSetup: false }]);
  assert.equal((await http('/mcp', 'POST')).status, 401);
});

test('Hermes MCP HTTP: auth, four tools, dedup, isolation, native run lifecycle and restart', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-mcp-test-'));
  const idp = await fakeProvider();
  const runs = new Map(), calls = [];
  const native = createServer(async (req, res) => {
    calls.push(req.url);
    const reply = (code, value) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== 'Bearer fixture-key') return reply(401, {});
    if (req.method === 'POST' && req.url === '/p/fixture/v1/runs') {
      let body = ''; for await (const chunk of req) body += chunk;
      if (!req.headers['idempotency-key']?.startsWith('mcp-') || Object.keys(JSON.parse(body)).join() !== 'input') return reply(400, {});
      if (JSON.parse(body).input === 'lost receipt') { req.socket.destroy(); return; }
      const run_id = run(runs.size + 1);
      runs.set(run_id, { run_id, status: 'queued' });
      return reply(202, runs.get(run_id));
    }
    const [, id, stop] = /^\/p\/fixture\/v1\/runs\/(run_[a-f0-9]+)(\/stop)?$/.exec(req.url) ?? [];
    if (!runs.has(id)) return reply(404, {});
    if (stop && req.method === 'POST') runs.get(id).status = 'stopping';
    return reply(200, runs.get(id));
  });
  await new Promise(resolve => native.listen(0, '127.0.0.1', resolve));
  const config = { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', nativeUrl: `http://127.0.0.1:${native.address().port}/p/fixture`,
    oauth: { issuer: idp.issuer, audience: 'hermes-test', scopes: ['orders'] }, clients: [{ id: 'group', match: { groups: ['fixture'] } }] };
  let server;
  t.after(async () => { await server?.close(); await idp.stop(); await new Promise(resolve => native.close(resolve)); await rm(dir, { recursive: true, force: true }); });
  server = await start({ dir, config, key: 'fixture-key' });
  const token = (sub = 'one', azp = 'app') => idp.token({ aud: 'hermes-test', scope: 'orders', groups: ['fixture'], sub, azp });
  const rpc = (method, params, bearer = token()) => fetch(`http://127.0.0.1:${server.port}/mcp`, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(bearer && { authorization: `Bearer ${bearer}` }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const result = async response => (await (await response).json()).result;
  const tool = async (name, args, bearer) => {
    const value = await result(rpc('tools/call', { name, arguments: args }, bearer));
    return value.isError ? { error: value.content[0].text } : value.structuredContent;
  };
  assert.equal((await rpc('tools/list', {}, null)).status, 401);
  assert.equal((await rpc('tools/list', {}, idp.token({ aud: 'hayate' }))).status, 401);
  assert.equal((await rpc('tools/list', {}, idp.token({ aud: 'hermes-test' }))).status, 403);
  assert.equal((await result(rpc('initialize'))).serverInfo.name, 'hermes-mcp-gateway');
  assert.deepEqual((await result(rpc('tools/list'))).tools.map(t => t.name), ['hermes_submit', 'hermes_get', 'hermes_list', 'hermes_stop']);
  assert.equal((await (await rpc('tools/call', { name: 'hayate_submit' })).json()).error.code, -32602);
  const args = { text: '/help', idempotencyKey: 'same' };
  const [order, duplicate] = await Promise.all([tool('hermes_submit', args), tool('hermes_submit', args)]);
  assert.equal(order.id, duplicate.id);
  assert.equal(runs.size, 1);
  assert.match((await tool('hermes_submit', { ...args, text: 'different' })).error, /different content/);
  for (const foreign of [token('two'), token('one', 'other-app')]) {
    assert.deepEqual((await tool('hermes_list', {}, foreign)).orders, []);
    const before = calls.length;
    assert.deepEqual(await tool('hermes_get', { id: order.id }, foreign), { error: 'No such order' });
    assert.deepEqual(await tool('hermes_stop', { id: order.id }, foreign), { error: 'No such order' });
    assert.equal(calls.length, before);
  }
  runs.set(run(1), { run_id: run(1), status: 'completed', output: 'The result.\nAPI_KEY=fixture secret' });
  assert.doesNotMatch((await tool('hermes_get', { id: order.id })).result, /fixture secret/);
  assert.deepEqual((await tool('hermes_list', { active: true })).orders, []);
  const second = await tool('hermes_submit', { text: 'another' });
  const stop = await tool('hermes_stop', { id: second.id });
  assert.equal(stop.status, 'running'); assert.equal(stop.stopRequested, true);
  runs.get(run(2)).status = 'cancelled';
  assert.equal((await tool('hermes_get', { id: second.id })).status, 'cancelled');
  const racing = await tool('hermes_submit', { text: 'finish before interruption' });
  assert.equal((await tool('hermes_stop', { id: racing.id })).stopRequested, true);
  runs.set(run(3), { run_id: run(3), status: 'completed', output: 'won the race' });
  const finished = await tool('hermes_get', { id: racing.id });
  assert.equal(finished.status, 'done');
  assert.equal(finished.result, 'won the race');
  const lost = { text: 'lost receipt', idempotencyKey: 'lost' };
  const uncertain = await tool('hermes_submit', lost);
  assert.equal(uncertain.outcomeUnknown, true);
  await server.close();
  await assert.rejects(start({ dir, config: { ...config, nativeUrl: config.nativeUrl.replace(/fixture$/, 'other') }, key: 'fixture-key' }), /different upstream/);
  server = await start({ dir, config, key: 'fixture-key' });
  assert.equal((await tool('hermes_submit', args)).id, order.id);
  assert.equal((await tool('hermes_submit', lost)).id, uncertain.id);
  assert.equal(calls.filter(route => route === '/p/fixture/v1/runs').length, 4);
  const before = calls.length;
  assert.deepEqual(await tool('hermes_get', { id: order.id }, token('two')), { error: 'No such order' });
  assert.equal((await tool('hermes_get', { id: order.id })).resultStatus, 'released');
  assert.equal(calls.length, before, 'persisted terminal result is available without native refresh');
});

test('restart with admission in flight fences replay before touching native API', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'hermes-mcp-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'orders.json');
  const initial = { version: 1, orders: [] };
  const client = { owner: '1'.repeat(64) };
  const args = { text: 'request', idempotencyKey: 'key' };
  const store = new Store(file, initial);
  let enter, finish;
  const entered = new Promise(resolve => { enter = resolve; });
  const suspended = new Promise(resolve => { finish = resolve; });
  const first = new HermesOrders(store, async () => { enter(); return suspended; });
  const intake = first.call(client, 'hermes_submit', args);
  await entered;
  const checkpoint = store.read().orders[0];
  assert.equal(checkpoint.admitting, true);
  // Model a complete process exit by disabling its outstanding ledger writer.
  await store.stop();
  finish({ run_id: run(1) });
  await assert.rejects(intake, /stopping/);
  const reopened = new Store(file, initial);
  await reopened.load();
  const recovered = new HermesOrders(reopened, () => assert.fail('native must not be called'));
  await recovered.recover();
  const replay = await recovered.call(client, 'hermes_submit', args);
  assert.equal(replay.id, checkpoint.id);
  assert.equal(replay.status, 'failed');
  assert.equal(replay.outcomeUnknown, true);
});
