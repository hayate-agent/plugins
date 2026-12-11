import test from 'node:test';
import assert from 'node:assert/strict';
import { workspaceRequest } from '../workspace-protocol.mjs';
import { validateAgentRead } from '../../dashboard-api/workspace-http.mjs';

// The agent side of generated dashboards (WebUI docs/DASHBOARD-TOOLS.md). `host` plays the Core MCP bridge.
const calls = [];
const host = {
  async list() { return [{ name: 'mcp__ado__list_tickets', kind: 'read' }, { name: 'mcp__ado__close_ticket', kind: 'write' }]; },
  async call(name, args, options) { calls.push([name, args, options?.readOnly === true]); return { ok: name }; },
};
const workspace = { snapshot: () => ({ projects: [], streams: [] }), stream: () => ({ projectId: null }), dashboardTools: host, dashboardToolsMode: 'all' };
const config = { projects: {}, shareStandalone: true };
const ask = (input, ws = workspace) => workspaceRequest(ws, config, 'operator', 'messages', { streamId: 's', ...input });

test('a Hayate agent lists the MCP tools for dashboards and marks only declared reads as read', async () => {
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }), { tools: [{ name: 'mcp__ado__list_tickets', kind: 'read' }, { name: 'mcp__ado__close_ticket', kind: 'write' }] });
});

test('the Hayate dashboard catalog pages after policy filtering; a later write remains callable', async () => {
  const write = { name: 'close_ticket', kind: 'write' };
  const reads = Array.from({ length: 64 }, (_, i) => ({ name: `read_${i}`, kind: 'read' }));
  const ws = { ...workspace, dashboardTools: { list: async () => [...reads, write], call: async name => name } };
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, ws), { tools: reads, nextOffset: 64 });
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list', offset: 64 }, ws), { tools: [write] });
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'call', tool: write.name }, ws), { result: write.name });
  const readOnly = { ...ws, dashboardToolsMode: 'read' };
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, readOnly), { tools: reads });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: write.name }, readOnly), { status: 403 });
});

test('an agent without MCP tools offers none (never "all")', async () => {
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, { ...workspace, dashboardTools: undefined }), { tools: [] });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'x', args: {} }, { ...workspace, dashboardTools: undefined }), { status: 403 });
});

test('calls run through the host; the read path refuses everything that is not a declared read', async () => {
  calls.length = 0;
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__list_tickets', args: { team: 'it' }, readOnly: true }), { result: { ok: 'mcp__ado__list_tickets' } });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__close_ticket', args: { id: 1 }, readOnly: true }), { status: 403 });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__unknown', args: {}, readOnly: true }), { status: 403 });
  assert.deepEqual(calls, [['mcp__ado__list_tickets', { team: 'it' }, true]], 'the refused writes never reached the tool');
  // The write path (confirmed in the browser in strict mode) may run a write.
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__close_ticket', args: { id: 1 } }), { result: { ok: 'mcp__ado__close_ticket' } });
});

test('bad arguments and oversized input are refused before any tool runs', async () => {
  calls.length = 0;
  for (const args of [[], 'x', 5, { text: 'x'.repeat(70000) }]) await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__list_tickets', args }), { status: 403 });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'frobnicate' }), { status: 403 });
  assert.equal(calls.length, 0);
});

test('the HTTP read route accepts only list and declared-read calls; a plain call must use the command path', () => {
  const ok = input => validateAgentRead('messages', { action: 'dashboard-tools', ...input });
  assert.doesNotThrow(() => ok({ op: 'list' }));
  assert.doesNotThrow(() => ok({ op: 'call', tool: 'a', args: {}, readOnly: true }));
  assert.throws(() => ok({ op: 'call', tool: 'a', args: {} }), { status: 405 });
  assert.throws(() => ok({ op: 'call', tool: 'a', args: {}, readOnly: 'yes' }), { status: 405 });
});

test('a tool whose kind is missing or odd is listed as a write, never as a read', async () => {
  const odd = { ...workspace, dashboardTools: { async list() { return [{ name: 'a' }, { name: 'b', kind: 'READ' }, { name: 'c', kind: undefined }, { name: 'd', kind: 'read' }]; }, async call() { return 1; } } };
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, odd), { tools: [{ name: 'a', kind: 'write' }, { name: 'b', kind: 'write' }, { name: 'c', kind: 'write' }, { name: 'd', kind: 'read' }] });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'a', args: {}, readOnly: true }, odd), { status: 403 });
});

test('the operator decides per agent: off (default) offers nothing, read offers only reads, even to a peer with messages access', async () => {
  calls.length = 0;
  const off = { ...workspace, dashboardToolsMode: 'off' };
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, off), { tools: [] });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__list_tickets', args: {} }, off), { status: 403 });
  const read = { ...workspace, dashboardToolsMode: 'read' };
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'list' }, read), { tools: [{ name: 'mcp__ado__list_tickets', kind: 'read' }] });
  await assert.rejects(ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__close_ticket', args: { id: 1 } }, read), { status: 403 }, 'a write is refused even without the readOnly flag');
  assert.deepEqual(await ask({ action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__list_tickets', args: {} }, read), { result: { ok: 'mcp__ado__list_tickets' } });
  assert.deepEqual(calls, [['mcp__ado__list_tickets', {}, true]], 'in read mode the host is told to enforce read-only as well');
});

import { dashboardToolsSetting } from '../../workspace/dashboard-tools-setting.mjs';

test('EVERY agent offers dashboard tools by default; workspace.json can only narrow it', () => {
  const mcp = { list() {}, call() {} };
  assert.deepEqual(dashboardToolsSetting({}, mcp), { host: mcp, mode: 'all', explicit: false }, 'nothing configured = on');
  assert.deepEqual(dashboardToolsSetting(undefined, mcp), { host: mcp, mode: 'all', explicit: false });
  assert.deepEqual(dashboardToolsSetting({ dashboardTools: 'read' }, mcp), { host: mcp, mode: 'read', explicit: true });
  assert.deepEqual(dashboardToolsSetting({ dashboardTools: 'off' }, mcp), { host: undefined, mode: 'off', explicit: true });
  assert.deepEqual(dashboardToolsSetting({}, undefined), { host: undefined, mode: 'off', explicit: false }, 'a Core without MCP tools offers none');
  assert.throws(() => dashboardToolsSetting({ dashboardTools: 'yes' }, mcp), /must be/);
});

test('a directly paired peer gets reads only from the DEFAULT; writes need workspace.json to say "all" itself', async () => {
  const peer = (ws, input) => workspaceRequest(ws, config, 'operator', 'messages', { streamId: 's', ...input }, { inbound: true });
  const names = r => r.tools.map(tool => tool.name);
  assert.deepEqual(names(await peer(workspace, { action: 'dashboard-tools', op: 'list' })), ['mcp__ado__list_tickets'], 'default + peer = reads');
  await assert.rejects(peer(workspace, { action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__close_ticket', args: {} }), { status: 403 });
  const explicit = { ...workspace, dashboardToolsExplicit: true };
  assert.deepEqual(names(await peer(explicit, { action: 'dashboard-tools', op: 'list' })), ['mcp__ado__list_tickets', 'mcp__ado__close_ticket'], 'the operator said "all" himself');
  assert.deepEqual(names(await ask({ action: 'dashboard-tools', op: 'list' })), ['mcp__ado__list_tickets', 'mcp__ado__close_ticket'], 'the operator\'s own dashboard (outbound relay) gets the default');
  assert.deepEqual(names(await peer({ ...explicit, dashboardToolsMode: 'read' }, { action: 'dashboard-tools', op: 'list' })), ['mcp__ado__list_tickets']);
});

test('the setting says whether "all" was written by the operator', () => {
  const mcp = {};
  assert.equal(dashboardToolsSetting({}, mcp).explicit, false);
  assert.equal(dashboardToolsSetting({ dashboardTools: 'all' }, mcp).explicit, true);
});

import { randomUUID } from 'node:crypto';
import { setup } from './fixture.mjs';
test('over a REAL direct pairing (inbound server) the default offers a peer reads only; "all" in workspace.json is honoured', async t => {
  const f = await setup(t);
  f.workspace.dashboardTools = host; f.workspace.dashboardToolsMode = 'all'; f.workspace.dashboardToolsExplicit = false;
  const issued = await f.target.issueCode('operator', { name: 'Target', capabilities: ['projects', 'streams', 'messages', 'activity'] });
  const agent = await f.central.connect('operator', { adapter: 'hayate', endpoint: f.origin, code: issued.code, name: 'Remote target', color: '#112233' });
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Tools', idempotencyKey: randomUUID() });
  const list = () => f.central.request('operator', agent.id, 'messages', { action: 'dashboard-tools', op: 'list', streamId: stream.id });
  assert.deepEqual((await list()).tools.map(tool => tool.name), ['mcp__ado__list_tickets'], 'a paired peer: reads only by default');
  await assert.rejects(f.central.request('operator', agent.id, 'messages', { action: 'dashboard-tools', op: 'call', tool: 'mcp__ado__close_ticket', args: {}, streamId: stream.id }), /refused/);
  f.workspace.dashboardToolsExplicit = true;
  assert.deepEqual((await list()).tools.map(tool => tool.name), ['mcp__ado__list_tickets', 'mcp__ado__close_ticket'], 'the operator wrote "all" himself');
});

test('a Hayate agent never announces itself as a PI host: it keeps its own working directory and has no PI controls', async () => {
  for (const capability of ['projects', 'streams']) {
    const answer = await workspaceRequest(workspace, config, 'operator', capability, { action: capability === 'projects' ? 'resolve' : 'list' });
    assert.ok(Array.isArray(answer.features), `${capability} announces features`);
    assert.ok(!answer.features.includes('pi-live-v1') && !answer.features.includes('pi-host-v1'), `${capability}: no PI marker in ${answer.features}`);
  }
});

test('neutral protocol: a Hayate agent offers folders and turn control without exposing its harness', async () => {
  const calls = [];
  const ws = { ...workspace, cwd: '/agent/base', files: { roots: () => ['/work'], browse: async path => ({ directory: path, parent: '/work', entries: [] }) },
    createStream: async (owner, input) => { calls.push(['create', input]); return { id: 'n', ...input }; },
    stopTurn: async (owner, id) => { calls.push(['stop', id]); return { stopped: true }; },
    submit: async (owner, id, message) => { calls.push(['submit', message]); return { accepted: true }; } };
  const features = (await workspaceRequest(ws, config, 'operator', 'streams', { action: 'list' })).features;
  assert.ok(features.includes('working-directory-v1') && features.includes('turn-control-v1'));
  assert.ok(!features.some(name => name.startsWith('pi-')), 'no PI marker');
  assert.deepEqual(await workspaceRequest(ws, config, 'operator', 'streams', { action: 'directories' }), { roots: ['/work'], defaultCwd: '/agent/base' });
  assert.equal((await workspaceRequest(ws, config, 'operator', 'streams', { action: 'directories', path: '/work/a' })).directory, '/work/a');
  await assert.rejects(workspaceRequest(ws, config, 'operator', 'streams', { action: 'directories', path: 5 }), /refused/);
  await workspaceRequest(ws, config, 'operator', 'streams', { action: 'create', projectId: null, title: 't', idempotencyKey: 'k', cwd: '/work/a' });
  await workspaceRequest(ws, config, 'operator', 'streams', { action: 'create', projectId: null, title: 't', idempotencyKey: 'k' });
  assert.equal(calls[0][1].cwd, '/work/a'); assert.ok(!('cwd' in calls[1][1]), 'no choice: no cwd is sent on');
  await assert.rejects(workspaceRequest(ws, config, 'operator', 'streams', { action: 'create', projectId: null, cwd: {} }), /refused/);
  assert.deepEqual(await workspaceRequest(ws, config, 'operator', 'messages', { action: 'stop', streamId: 's' }), { stopped: true });
  await workspaceRequest(ws, config, 'operator', 'messages', { action: 'send', streamId: 's', id: 'i', text: 'x', mode: 'steer' });
  assert.equal(calls.at(-1)[1].mode, 'steer');
  assert.deepEqual(await workspaceRequest(ws, config, 'operator', 'messages', { action: 'send', streamId: 's', id: 'idle-id', text: 'idle text', mode: 'idle' }), { accepted: true });
  assert.deepEqual(calls.at(-1), ['submit', { id: 'idle-id', text: 'idle text', mode: 'idle' }]);
  await assert.rejects(workspaceRequest(ws, config, 'operator', 'messages', { action: 'send', streamId: 's', id: 'i', text: 'x', mode: 'rm -rf' }), /refused/);
});
