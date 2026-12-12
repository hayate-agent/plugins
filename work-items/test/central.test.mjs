// Central WebUI Work Items as native connections: registered from the agent's MCP servers (api.mcpTools), polled for
// assignments and dispatched when due in the agent backend, i.e. with no browser involved anywhere.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import plugin from '../index.mjs';
import { WorkItems, ops } from '../contract.mjs';
import { centralConnections, dashboardToolName, discoverCentral } from '../central.mjs';

const hexA = '0123456789abcdef', hexB = 'fedcba9876543210';

/**
 * One WebUI's central service as its MCP tools would answer them, for ONE agent grant: the same contract (WorkItems)
 * behind the same `{ ok, ... }` results. `account` mirrors the WebUI: the caller is `agent:<id>`; tasks carry the WebUI
 * author keys `operator` / `agent:<id>`.
 */
function fakeWebui(hex, agentId, { readable = () => true } = {}) {
  const id = `webui-${hex}`, tasks = [];
  const users = [{ id: 'operator', name: 'Operator' }, { id: `agent:${agentId}`, name: agentId }, { id: 'agent:other', name: 'Other' }];
  const adapter = {
    status: 'ready',
    list_tasks: () => tasks.filter(readable),
    get_task: ({ task }) => tasks.find(t => t.id === task),
    list_projects: () => [{ id: 'default', title: 'Inbox' }],
    list_assignable_users: () => users,
    describe: ({ task, project }) => ({ ...(task || project ? {} : { account: `agent:${agentId}` }), actions: [] }),
    complete_task: ({ task }) => Object.assign(tasks.find(t => t.id === task), { completed: true, nativeStatus: 'done' }),
  };
  const items = new WorkItems({ defaultConnection: id, events: { list: () => ({ events: [], next: 0, latest: 0, truncated: false }) } });
  items.register({ id, provider: 'webui', label: id, adapter });
  const server = `work-items-${id}`;
  const names = Object.fromEntries(Object.keys(ops).map(op => [dashboardToolName(server, op), op]));
  return {
    id, tasks, calls: [],
    add: (title, { assignees = [`agent:${agentId}`], author = 'operator', due = null } = {}) => { const t = { id: `t${tasks.length + 1}`, title, assignees, author, due, completed: false, project: null }; tasks.push(t); return t; },
    tools: () => Object.keys(names).map(name => ({ name, kind: 'write' })),
    async call(name, args) {
      const op = names[name]; if (!op) throw Error('Dashboard tool not found');
      this.calls.push(op);
      try { return { ok: true, ...await items.run(op, args) }; } catch (e) { throw Error(JSON.stringify({ ok: false, error: { code: e.code ?? 'unavailable', message: e.message } })); }
    },
  };
}
/** The host's api.mcpTools over several WebUIs (and one unrelated MCP server). */
function mcpHost(...webuis) {
  const host = { fail: false, listed: 0,
    async list() { host.listed++; if (host.fail) throw Error('MCP down'); return [{ name: 'mcp__github__list_issues', kind: 'read' }, ...webuis.flatMap(w => w.tools())]; },
    async call(name, args) { for (const w of webuis) if (w.tools().some(t => t.name === name)) return w.call(name, args); throw Error('Dashboard tool not found'); } };
  return host;
}
async function home(t, config) {
  const d = await mkdtemp(path.join(os.tmpdir(), 'work-items-central-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  if (config) await writeFile(path.join(d, 'work-items.json'), JSON.stringify(config));
  return d;
}
async function activate(t, dir, mcpTools) {
  const tools = new Map(), services = new Map(), channels = new Map(), stops = [];
  await plugin.activate({ home: dir, services, mcpTools, foregroundWork: f => f(), registerService: (n, version, implementation) => services.set(n, { version, implementation }),
    registerTool: x => tools.set(x.name, x), registerChannel: c => channels.set(c.name, c), registerCommand() {}, onStop: cb => stops.push(cb) });
  const stop = async () => { while (stops.length) await stops.pop()(); }; t.after(stop);
  const inputs = []; await channels.get('work-items').start(async x => { inputs.push(x); });
  return { service: services.get('work-items').implementation, inputs, stop, run: async (name, args = {}) => JSON.parse(await tools.get(`plugin_work_items_${name}`).execute(args, {})) };
}

test('discovery: only exact work-items-webui-<hash> servers with the WebUI tools, never a look-alike or another server', async () => {
  const a = fakeWebui(hexA, 'raiden');
  const lookalike = { name: `mcph_${'0'.repeat(16)}_work_items_webui_${hexB}_list_tasks`, kind: 'write' }; // wrong hash for that pair
  const found = await discoverCentral({ list: async () => [...a.tools(), lookalike, { name: 'mcp__work_items_x__list_tasks', kind: 'read' }] }, Object.keys(ops));
  assert.deepEqual(found.map(c => [c.id, c.server]), [[`webui-${hexA}`, `work-items-webui-${hexA}`]]);
  assert.equal(Object.keys(found[0].names).length, Object.keys(ops).length);
});

test('native registration: the central WebUI connection appears in list_providers and works with the plugin tools', async t => {
  const a = fakeWebui(hexA, 'raiden'); a.add('Central task');
  const h = await activate(t, await home(t), mcpHost(a));
  const { providers } = await h.run('list_providers');
  assert.deepEqual(providers.map(p => p.connection).sort(), ['internal', `webui-${hexA}`]);
  const caps = await h.run('describe_capabilities', { connection: `webui-${hexA}` });
  assert.equal(caps.ok, true, JSON.stringify(caps)); assert.equal(caps.connection, `webui-${hexA}`);
  const { tasks } = await h.run('list_tasks', { connection: `webui-${hexA}` });
  assert.deepEqual(tasks.map(x => [x.title, x.connection, x.author]), [['Central task', `webui-${hexA}`, 'operator']]);
  // References are the WebUI's own: the agent addresses the same task on both sides.
  assert.equal(tasks[0].ref, `task.webui-${hexA}.${Buffer.from('t1').toString('base64url')}`);
  const done = await h.run('complete_task', { task: tasks[0].ref });
  assert.equal(done.ok, true, JSON.stringify(done)); assert.equal(a.tasks[0].completed, true);
});

test('own central assignments become assignment events in the agent backend, no browser; foreign ones never do', async t => {
  const a = fakeWebui(hexA, 'raiden');
  const h = await activate(t, await home(t), mcpHost(a));
  await h.service.pollAssignments(); // baseline
  a.add('For Raiden'); a.add('For someone else', { assignees: ['agent:other'] });
  await h.service.pollAssignments();
  const { events } = await h.run('list_assignment_events', {});
  assert.deepEqual(events.map(e => [e.type, e.task.title, e.task.connection]), [['assignment_added', 'For Raiden', `webui-${hexA}`]]);
  await h.service.pollAssignments();
  assert.equal((await h.run('list_assignment_events', {})).events.length, 1); // exactly once
});

test('due dispatch on the central connection keeps the author rules: operator full, unknown author ignored by default', async t => {
  const a = fakeWebui(hexA, 'raiden');
  a.add('Operator task', { due: '2020-01-01' });
  a.add('Agent task', { due: '2020-01-01', author: 'agent:stranger' });
  const dir = await home(t, { due: { enabled: true, timezone: 'UTC', groups: [{ id: 'operator', label: 'Operator', permission: 'full', authors: [`webui-${hexA}:operator`] }] } });
  const h = await activate(t, dir, mcpHost(a));
  const result = await h.service.dispatchDue();
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.delivered.map(d => d.permission), ['full']);
  assert.deepEqual(result.skipped.map(s => s.group), ['default']);
  assert.equal(h.inputs.length, 1); assert.match(h.inputs[0].text, /Operator task/); assert.doesNotMatch(h.inputs[0].text, /Agent task/);
  assert.equal((await h.service.dispatchDue()).delivered.length, 0); // one due value fires once
});

test('two WebUI instances stay separate connections with separate assignments and references', async t => {
  const a = fakeWebui(hexA, 'raiden'), b = fakeWebui(hexB, 'raiden');
  const h = await activate(t, await home(t), mcpHost(a, b));
  await h.service.pollAssignments();
  a.add('Only in A'); b.add('Only in B');
  await h.service.pollAssignments();
  const events = (await h.run('list_assignment_events', {})).events.map(e => [e.task.connection, e.task.title]).sort();
  assert.deepEqual(events, [[`webui-${hexA}`, 'Only in A'], [`webui-${hexB}`, 'Only in B']]);
  const inA = (await h.run('list_tasks', { connection: `webui-${hexA}` })).tasks;
  assert.deepEqual(inA.map(x => x.title), ['Only in A']);
  // A reference of WebUI A is never resolved by WebUI B.
  assert.equal(a.calls.includes('get_task'), false);
  const got = await h.run('get_task', { task: inA[0].ref });
  assert.equal(got.task.title, 'Only in A'); assert.equal(b.calls.includes('get_task'), false);
});

test('a failed MCP discovery is not an empty result: connections stay registered; a removed server is unregistered', async t => {
  const a = fakeWebui(hexA, 'raiden'); let present = true;
  const host = mcpHost(a); const list = host.list.bind(host);
  host.list = async () => present ? list() : (await list()).filter(x => x.name.startsWith('mcp__github'));
  const items = new WorkItems({});
  const central = centralConnections({ items, mcpTools: host, ops: Object.keys(ops) });
  assert.deepEqual(await central.refresh(), [`webui-${hexA}`]);
  host.fail = true;
  assert.deepEqual(await central.refresh(), [`webui-${hexA}`]);
  assert.deepEqual(items.connections().map(c => c.id), [`webui-${hexA}`]);
  host.fail = false; present = false;
  assert.deepEqual(await central.refresh(), []);
  assert.deepEqual(items.connections(), []);
});

test('ACL of the WebUI decides: a task the agent may not read is neither listed nor dispatched', async t => {
  const a = fakeWebui(hexA, 'raiden', { readable: t => t.title !== 'Restricted' });
  a.add('Restricted', { due: '2020-01-01' }); a.add('Visible', { due: '2020-01-01' });
  const dir = await home(t, { due: { enabled: true, timezone: 'UTC', groups: [{ id: 'operator', label: 'Operator', permission: 'full', authors: [`webui-${hexA}:operator`] }] } });
  const h = await activate(t, dir, mcpHost(a));
  const result = await h.service.dispatchDue();
  assert.deepEqual(result.delivered.length, 1); assert.match(h.inputs[0].text, /Visible/);
});

test('without the host MCP tool API, or with central disabled, only the configured connections exist', async t => {
  const a = fakeWebui(hexA, 'raiden');
  const off = await activate(t, await home(t, { central: false }), mcpHost(a));
  assert.deepEqual((await off.run('list_providers')).providers.map(p => p.connection), ['internal']);
  const none = await activate(t, await home(t), undefined);
  assert.deepEqual((await none.run('list_providers')).providers.map(p => p.connection), ['internal']);
});
