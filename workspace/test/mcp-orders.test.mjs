import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import plugin from '../index.mjs';
import { McpGateway } from '../../mcp-gateway/service.mjs';
import { Store } from '../../shared/store.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';

async function setup(t) {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  const home = await mkdtemp(path.join(os.tmpdir(), 'ws-mcp-')); t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'orders.json'), { version: 1, orders: [] }); await store.load();
  const gateway = new McpGateway({ config: { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'a' }, clients: [{ id: 'codex', match: { clientIds: ['c'] } }] }, store });
  const channel = gateway.channel(); await channel.start(async () => {}, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  t.after(() => channel.stop?.());
  const services = new Map(), stops = [];
  const api = { home, cwd: home, agent: 'Hayate', services, executionContexts: { async bind() {} }, onStop: fn => stops.push(fn),
    registerService: (name, version, implementation) => services.set(name, { version, implementation }), registerChannel() {}, registerCommand() {}, registerPanel() {}, registerHttp() {}, registerRoute() {}, registerTool() {} };
  await plugin.activate(api);
  t.after(async () => { for (const fn of stops) await fn(); });
  const workspace = services.get('workspaces').implementation;
  const register = () => services.set('mcp-gateway', { version: 1, implementation: { overview: () => gateway.operatorOverview() } });
  return { gateway, channel, workspace, register, services };
}

test('mcpOrders: lazy service lookup, live records, operator only, no leaks', async t => {
  const { gateway, channel, workspace, register } = await setup(t);
  const order = await gateway.submit({ id: 'codex', title: 'Codex', owner: 'owner-codex', session: 'oauth-owner-codex' }, { text: 'summarise', title: 'Sum' });
  // Gateway registered AFTER the workspace: activation order must not matter, but absence leaks nothing.
  assert.equal('mcpOrders' in workspace.allOrders('operator'), false);
  register();
  const first = workspace.allOrders('operator');
  assert.deepEqual({ orders: first.orders, total: first.total }, { orders: [], total: 0 }, 'orders/total semantics unchanged');
  assert.equal(first.mcpOrders.length, 1);
  const [view] = first.mcpOrders;
  assert.deepEqual(Object.keys(view).sort(), ['client', 'createdAt', 'id', 'status', 'title', 'updatedAt']);
  assert.equal(view.client, 'codex'); assert.equal(view.id, order.id); assert.equal(view.status, 'queued');
  // Status change in the gateway store is visible without any copy in the workspace.
  await channel.send({ channel: 'mcp', target: order.id }, 'working', { presentation: 'progress' });
  await channel.send({ channel: 'mcp', target: order.id }, 'done text');
  const next = workspace.allOrders('operator').mcpOrders[0];
  assert.equal(next.progress, 'working'); assert.equal(next.result, 'done text');
  // Anyone but exactly "operator" gets nothing.
  for (const principal of ['codex', 'peer:codex', 'Operator', 'operator ']) assert.equal('mcpOrders' in workspace.allOrders(principal), false, principal);
});

test('mcpOrders: capped at 200 records, result tail-capped, failing or foreign-version service leaks nothing', async t => {
  const { gateway, channel, workspace, services } = await setup(t);
  services.set('mcp-gateway', { version: 2, implementation: { overview: () => [{ id: 'x' }] } });
  assert.equal('mcpOrders' in workspace.allOrders('operator'), false, 'unsupported version');
  services.set('mcp-gateway', { version: 1, implementation: { overview: () => { throw Error('secret detail'); } } });
  assert.equal('mcpOrders' in workspace.allOrders('operator'), false);
  services.set('mcp-gateway', { version: 1, implementation: { overview: () => Array.from({ length: 500 }, (_, i) => ({ id: String(i) })) } });
  assert.equal(workspace.allOrders('operator').mcpOrders.length, 200);
  const order = await gateway.submit({ id: 'codex', title: 'Codex', owner: 'owner-codex', session: 'oauth-owner-codex' }, { text: 'big' });
  await channel.send({ channel: 'mcp', target: order.id }, 'y'.repeat(50000));
  const [item] = gateway.operatorOverview();
  assert.equal(item.result.length, 2000);
  assert.equal(gateway.get({ id: 'codex', owner: 'owner-codex' }, order.id).result, undefined, 'external get exposes no unreleased result');
  assert.equal(gateway.operatorGet(order.id).result.length, 24000, 'operator detail view is bounded');
});
