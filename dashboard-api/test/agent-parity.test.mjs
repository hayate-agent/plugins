import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../../workspace/service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';
import { WorkspaceHTTP } from '../workspace-http.mjs';
import { WebUIChannel } from '../index.mjs';

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agent-parity-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  workspace.gitCatalog = { list: () => [{ id: 'forge' }], organizations: async () => ({ entries: [{ name: 'team' }] }), repositories: async () => ({ entries: [{ name: 'team/repo', directory: home }] }) };
  workspace.agentHub = { syncProject: async (owner, project) => [{ agent: 'other', ok: true, owner, project: project.id }] };
  const privateProject = await workspace.createProject('operator', { title: 'Private project', cwd: home });
  const sharedProject = await workspace.createProject('operator', { title: 'Shared project', cwd: home, shared: true });
  const privateChat = await workspace.createStream('operator', { title: 'Private chat', projectId: privateProject.id });
  const sharedChat = await workspace.createStream('operator', { title: 'Shared chat', projectId: sharedProject.id });
  const delivered = [];
  const services = { get: name => name === 'workspaces' ? { version: 1, implementation: workspace } : name === 'agent-hub' ? { version: 1, implementation: {
    request: (owner, agentId, capability, input) => { delivered.push(agentId); return workspaceRequest(workspace, { shareStandalone: true }, owner, capability, input); },
  } } : undefined };
  const http = new WorkspaceHTTP(services);
  const channel = new WebUIChannel({ home, port: 0, services }); await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const request = async (agent, capability, input, method = 'POST') => {
    const route = `/api/workspace/agents/${agent}/`;
    return fetch(channel.url + route + (method === 'GET' ? `read?${new URLSearchParams({ capability, input: JSON.stringify(input) })}` : 'request'), method === 'GET' ? {} : {
      method, headers: { Origin: channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ capability, input }),
    });
  };
  return { home, workspace, http, channel, request, privateProject, sharedProject, privateChat, sharedChat, delivered };
}

test('account setup requires authenticated HTTP and cannot use durable commands', async t => {
  const f = await fixture(t);
  let calls = 0;
  f.workspace.mcpOAuth = { accountSetup: () => { calls++; return { url: 'https://gateway.invalid/account' }; } };
  const input = { action: 'mcp-oauth', operation: 'account-setup', server: 'hermes' };
  for (const agent of ['local', 'relay']) {
    assert.equal((await f.request(agent, 'messages', input)).status, 401);
    const outcome = await f.http.command('operator', { agentId: agent, opId: randomUUID(), capability: 'messages', input });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.executed, false);
  }
  assert.equal(calls, 0);
  assert.deepEqual(f.delivered, []);
});

test('own agent and operator relay use the exact same feature contract, without widening peer or principal access', async t => {
  const f = await fixture(t);
  const own = await f.http.agentRequest('operator', 'local', 'streams', { action: 'list' });
  const remote = await f.http.agentRequest('operator', 'relay', 'streams', { action: 'list' });
  assert.deepEqual(own.features, remote.features);
  assert.ok(own.streams.some(s => s.id === f.privateChat.id));
  assert.equal(remote.streams.some(s => s.id === f.privateChat.id), false);
  assert.deepEqual((await f.http.agentRequest('another-owner', 'local', 'streams', { action: 'list' })).streams, []);
  await assert.rejects(() => f.http.agentRequest('another-owner', 'local', 'messages', { action: 'read', streamId: f.privateChat.id }));
  await assert.rejects(() => workspaceRequest(f.workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'read', streamId: f.privateChat.id, operatorLocal: true }));
  const none = new WorkspaceHTTP(f.http.services, { localAgent: false });
  assert.equal(none.capabilities()['local-agent-protocol-v1'], null);
  assert.throws(() => none.agentRequest('operator', 'local', 'streams', { action: 'list' }), /No local/);
});

test('runtime versions use the authorized read route for local and remote and acknowledgements require same-origin writes', async t => {
  const f = await fixture(t);
  const id = randomUUID(), part = { component: 'core', revision: 'a'.repeat(40) };
  const snapshot = { schema: 1, installation: id, sequence: 0, active: [part], events: [] };
  const query = { action: 'runtime-versions' };
  assert.equal((await f.request('local', 'messages', query, 'GET')).status, 403);
  f.workspace.runtimeVersions = () => snapshot;
  for (const agent of ['local', 'relay']) {
    const response = await f.request(agent, 'messages', query, 'GET');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), snapshot);
  }
  const endpoint = f.channel.url + '/api/workspace/runtime-versions/v1';
  const { scope } = await (await fetch(endpoint)).json();
  assert.match(scope, /^[a-f0-9]{64}$/);
  const write = (origin, binding = scope) => fetch(endpoint, { method: 'POST', headers: { Origin: origin, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'baseline', cursors: { [id]: 0 }, scope: binding }) });
  assert.equal((await write(f.channel.url, 'a'.repeat(64))).status, 409);
  assert.equal((await write('https://unrelated.invalid')).status, 403);
  assert.equal((await write(f.channel.url)).status, 200);
  assert.deepEqual(await (await fetch(endpoint)).json(), { schema: 1, scope, acknowledged: { [id]: 0 } });
});

test('same HTTP protocol reads and lifecycle mutations work for local and relay; GET cannot mutate', async t => {
  const f = await fixture(t);
  for (const agent of ['local', 'relay']) {
    const streamId = agent === 'local' ? f.privateChat.id : f.sharedChat.id;
    const result = await f.request(agent, 'messages', { action: 'read', streamId }, 'GET');
    assert.equal(result.status, 200);
    assert.equal((await result.json()).id, streamId);
    const no = await f.request(agent, 'streams', { action: 'lifecycle', streamId, archived: true }, 'GET');
    assert.equal(no.status, 405);
    const archived = await f.request(agent, 'streams', { action: 'lifecycle', streamId, archived: true });
    assert.equal(archived.status, 200); assert.equal((await archived.json()).archived, true);
    const listed = await f.request(agent, 'streams', { action: 'list' }, 'GET');
    assert.equal((await listed.json()).streams.find(s => s.id === streamId).archived, true);
    assert.equal((await f.request(agent, 'streams', { action: 'lifecycle', streamId, archived: false, deleted: false })).status, 200);
  }
  assert.ok(f.delivered.includes('relay')); assert.ok(!f.delivered.includes('local'), 'local never reaches the peer hub');
});

test('neutral project management, stream settings and conversion retain parity and sharing boundaries', async t => {
  const f = await fixture(t);
  for (const agent of ['local', 'relay']) {
    const invoke = (capability, input) => f.http.agentRequest('operator', agent, capability, input);
    assert.deepEqual(await invoke('projects', { action: 'catalog', operation: 'providers' }), { providers: [{ id: 'forge' }] });
    assert.equal((await invoke('projects', { action: 'catalog', operation: 'repositories', provider: 'forge' })).entries[0].directory, f.home);
    await invoke('projects', { action: 'settings', settings: { instructions: `Defaults ${agent}` } });
    assert.equal((await invoke('streams', { action: 'list' })).settings.instructions, `Defaults ${agent}`);
    const key = randomUUID();
    const project = await invoke('projects', { action: 'create', title: 'New project', cwd: f.home, directories: [f.home], idempotencyKey: key });
    assert.equal((await invoke('projects', { action: 'create', title: 'New project', cwd: f.home, idempotencyKey: key })).id, project.id);
    const stored = f.workspace.snapshot('operator').projects.find(p => p.id === project.id);
    assert.equal((await invoke('projects', { action: 'sync', projectId: project.id })).results[0].project, project.id);
    assert.equal(stored.shared === true, agent !== 'local', 'own project does not silently grant remote sharing');
    await invoke('projects', { action: 'update', projectId: project.id, patch: { title: 'Renamed', settings: { instructions: 'Be concise' } } });
    const child = await invoke('projects', { action: 'create', title: 'Child', cwd: f.home, parentId: project.id, idempotencyKey: randomUUID() });
    assert.equal(f.workspace.snapshot('operator').projects.find(p => p.id === child.id).parentId, project.id);
    const chat = await invoke('streams', { action: 'create', projectId: project.id, title: 'Chat', idempotencyKey: randomUUID() });
    await invoke('streams', { action: 'settings', streamId: chat.id, settings: { instructions: 'Chat settings' } });
    assert.equal(f.workspace.stream('operator', chat.id).settings.instructions, 'Chat settings');
    const converted = await invoke('streams', { action: 'convert', streamId: chat.id });
    assert.ok((await invoke('projects', { action: 'list' })).projects.some(p => p.id === converted.id));
    await invoke('projects', { action: 'update', projectId: project.id, patch: { archived: true } });
    await invoke('projects', { action: 'update', projectId: project.id, patch: { archived: false } });
  }
  await assert.rejects(() => workspaceRequest(f.workspace, { shareStandalone: true }, 'operator', 'projects', { action: 'update', projectId: f.sharedProject.id, patch: { deleted: true } }, { inbound: true }));
  await assert.rejects(() => workspaceRequest(f.workspace, { shareStandalone: true }, 'operator', 'projects', { action: 'settings', settings: { instructions: 'Not peer authority' } }, { inbound: true }));
  for (const input of [{ action: 'catalog', operation: 'providers' }, { action: 'sync', projectId: f.sharedProject.id }]) await assert.rejects(() => workspaceRequest(f.workspace, { shareStandalone: true }, 'operator', 'projects', input, { inbound: true }));
  assert.deepEqual(await workspaceRequest(f.workspace, { shareStandalone: true }, 'operator', 'projects', { action: 'create', title: 'No', cwd: f.home, parentId: f.privateProject.id, idempotencyKey: randomUUID() }), { error: 'not-allowed' });
});
