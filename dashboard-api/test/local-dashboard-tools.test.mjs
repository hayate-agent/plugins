import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebUIChannel } from '../index.mjs';
import { Workspace } from '../../workspace/service.mjs';

// The agent's OWN dashboard (Peter): generated dashboards reach the MCP tools of this agent through /api/workspace/dashboard-tools.
async function fixture(t, mode = 'all') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'local-tools-'));
  const bindings = new Map(), calls = [];
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind(key, value) { bindings.set(key, value); }, get: key => bindings.get(key) } });
  await workspace.open(); await workspace.channel.start(async () => {});
  workspace.dashboardTools = { async list() { return [{ name: 'mcp__itops__itops_tickets', kind: 'read' }, { name: 'mcp__itops__close', kind: 'write' }]; }, async call(name, args, options) { calls.push([name, args, options?.readOnly === true]); return { rows: [name] }; } };
  workspace.dashboardToolsMode = mode;
  const channel = new WebUIChannel({ home, port: 0, services: { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : undefined } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const headers = { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' };
  const post = (route, value) => fetch(channel.url + '/api/workspace' + route, { method: 'POST', headers, body: JSON.stringify(value) });
  const read = input => fetch(channel.url + '/api/workspace/dashboard-tools?' + new URLSearchParams({ input: JSON.stringify(input) }));
  const stream = (await (await post('/streams', { title: 'Tickets' })).json()).id;
  return { post, read, stream, calls };
}

test('own dashboard: lists the agent tools and calls them; a read polls over GET, a write only over POST', async t => {
  const f = await fixture(t);
  const listed = await (await f.read({ action: 'dashboard-tools', op: 'list', streamId: f.stream })).json();
  assert.deepEqual(listed, { tools: [{ name: 'mcp__itops__itops_tickets', kind: 'read' }, { name: 'mcp__itops__close', kind: 'write' }] });
  const call = await f.read({ action: 'dashboard-tools', op: 'call', streamId: f.stream, tool: 'mcp__itops__itops_tickets', args: { status: 'open' }, readOnly: true });
  assert.equal(call.status, 200); assert.deepEqual(await call.json(), { result: { rows: ['mcp__itops__itops_tickets'] } });
  assert.deepEqual(f.calls, [['mcp__itops__itops_tickets', { status: 'open' }, true]]);
  // A write never travels the GET path, and the agent refuses a read-only claim for a write tool.
  assert.equal((await f.read({ action: 'dashboard-tools', op: 'call', streamId: f.stream, tool: 'mcp__itops__close', args: {} })).status, 405);
  assert.equal((await f.post('/dashboard-tools', { action: 'dashboard-tools', op: 'call', streamId: f.stream, tool: 'mcp__itops__close', args: { id: 1 }, readOnly: true })).status, 403);
  const written = await f.post('/dashboard-tools', { action: 'dashboard-tools', op: 'call', streamId: f.stream, tool: 'mcp__itops__close', args: { id: 1 } });
  assert.equal(written.status, 200); assert.deepEqual(f.calls.at(-1), ['mcp__itops__close', { id: 1 }, false]);
});

test('own dashboard: unknown chat, wrong action and workspace.json "off" give no tools', async t => {
  const f = await fixture(t);
  assert.equal((await f.read({ action: 'dashboard-tools', op: 'list', streamId: 'nope' })).status >= 400, true);
  assert.equal((await f.post('/dashboard-tools', { action: 'send', streamId: f.stream })).status, 400);
  const off = await fixture(t, 'off');
  assert.deepEqual(await (await off.read({ action: 'dashboard-tools', op: 'list', streamId: off.stream })).json(), { tools: [] });
  assert.equal((await off.post('/dashboard-tools', { action: 'dashboard-tools', op: 'call', streamId: off.stream, tool: 'mcp__itops__itops_tickets', args: {} })).status, 403);
});
