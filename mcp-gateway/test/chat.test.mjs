import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpGateway, validateConfig } from '../service.mjs';
import { Store } from '../../shared/store.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';
import { Workspace } from '../../workspace/service.mjs';

// The real Workspace service behind the MCP chat tools: same persisted chat, same submit path.
async function fixture(t, { mapping = true } = {}) {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mcp-chat-'))); t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } }); await workspace.open(); t.after(() => workspace.stop());
  const project = await workspace.createProject('mcp-principal', { title: 'Mapped', cwd: home });
  const foreign = await workspace.createProject('operator', { title: 'Operator private', cwd: home });
  const chat = await workspace.createStream('mcp-principal', { projectId: project.id, title: 'Shared chat' });
  const secret = await workspace.createStream('operator', { projectId: foreign.id, title: 'Operator chat' });
  const received = [];
  let failNext;
  await workspace.channel.start(async message => { if (failNext) { const error = failNext; failNext = undefined; throw error; } received.push(message); });
  const store = new Store(path.join(home, 'orders.json'), { version: 1, orders: [] }); await store.load();
  const config = { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp' },
    clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'plain', match: { clientIds: ['plain-cli'] } }],
    ...(mapping ? { workspace: { clients: [{ client: 'codex', principal: 'mcp-principal', projects: [project.id] }] } } : {}) };
  const gateway = new McpGateway({ config, store, workspace: () => workspace });
  const channel = gateway.channel(); await channel.start(async () => {}, { mcpConversationSessions: 1, cancel: async () => 'queued' }); t.after(() => channel.stop());
  const url = `http://127.0.0.1:${gateway.port}/mcp`; let seq = 0;
  const rpc = async (azp, method, params) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + idp.token({ aud: 'hayate-mcp', azp }) },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) });
    return (await response.json()).result;
  };
  const call = async (azp, name, args) => { const result = await rpc(azp, 'tools/call', { name, arguments: args }); return result.isError ? { error: result.content[0].text } : result.structuredContent; };
  return { workspace, chat, secret, project, received, rpc, call, fail: error => { failNext = error; } };
}
const uuid = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('mapped client lists, reads and sends in the same persisted chat; accepted without any agent reply; reply shows in the same chat', async t => {
  const f = await fixture(t);
  const listed = await f.call('codex-cli', 'hayate_chat_list', {});
  assert.deepEqual(listed.streams.map(s => s.id), [f.chat.id]);
  const sent = await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(1), text: 'hello from MCP' });
  assert.deepEqual(sent, { accepted: true, id: uuid(1), deliveryStatus: 'accepted' });
  assert.equal(f.received.length, 1);
  assert.match(f.received[0].text, /hello from MCP/);
  assert.equal(f.received[0].session, f.chat.id);
  assert.equal(f.received[0].target, f.chat.id);
  assert.equal(f.workspace.channel.literalInputFor(f.received[0]), true, 'authenticated MCP peer uses the host literal-input hook');
  assert.equal(f.workspace.channel.literalInputFor({ ...f.received[0], sender: 'operator' }), false, 'normal operator commands keep their existing route');
  assert.equal(f.workspace.channel.literalInputFor({}), false);
  // no agent answer yet, yet the message is persisted in the very chat the WebUI uses
  assert.ok(f.workspace.stream('mcp-principal', f.chat.id).messages.some(m => m.id === uuid(1)));
  await f.workspace.channel.send({ target: f.chat.id }, 'agent answer', { deliveryId: f.received[0].id });
  const page = await f.call('codex-cli', 'hayate_chat_read', { streamId: f.chat.id });
  assert.ok(page.messages.some(m => m.id === uuid(1)));
  assert.ok(JSON.stringify(page.messages).includes('agent answer'));
});

test('same message id is not delivered twice; identity conflict and uncertain delivery are classified', async t => {
  const f = await fixture(t);
  await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(2), text: 'once' });
  assert.deepEqual(await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(2), text: 'once' }), { accepted: true, id: uuid(2), deliveryStatus: 'accepted' });
  assert.equal(f.received.length, 1);
  assert.match((await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(2), text: 'different' })).error, /MESSAGE_IDENTITY_CONFLICT/);
  f.fail(Error('socket reset'));
  assert.match((await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(3), text: 'unsure' })).error, /SEND_OUTCOME_UNKNOWN/);
  // retry with the same id after an uncertain outcome is accepted exactly once
  assert.equal((await f.call('codex-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(3), text: 'unsure' })).accepted, true);
  assert.equal(f.received.filter(m => /unsure/.test(m.text)).length, 1);
});

test('foreign chats, unmapped clients and operator identity are refused', async t => {
  const f = await fixture(t);
  assert.ok((await f.call('codex-cli', 'hayate_chat_read', { streamId: f.secret.id })).error);
  assert.ok((await f.call('codex-cli', 'hayate_chat_send', { streamId: f.secret.id, id: uuid(4), text: 'x' })).error);
  assert.equal(f.received.length, 0);
  // a client without mapping gets neither the tools nor access
  assert.ok(!(await f.rpc('plain-cli', 'tools/list', {})).tools.some(tool => tool.name.startsWith('hayate_chat_')));
  assert.match((await f.call('plain-cli', 'hayate_chat_send', { streamId: f.chat.id, id: uuid(5), text: 'x' })).error, /not enabled/);
  // standalone orders remain
  assert.ok((await f.rpc('codex-cli', 'tools/list', {})).tools.some(tool => tool.name === 'hayate_submit'));
  assert.equal((await f.call('codex-cli', 'hayate_submit', { text: 'order' })).status, 'queued');
});

test('without workspace configuration the gateway is unchanged; invalid mapping fails closed', async t => {
  const f = await fixture(t, { mapping: false });
  assert.deepEqual((await f.rpc('codex-cli', 'tools/list', {})).tools.map(tool => tool.name), ['hayate_submit', 'hayate_get', 'hayate_list', 'hayate_stop']);
  const base = { resource: 'http://127.0.0.1/mcp', oauth: { issuer: 'https://sso.example.org/r' }, clients: [{ id: 'a', match: { clientIds: ['a'] } }] };
  for (const workspace of [{ clients: [{ client: 'nope', principal: 'p', projects: ['x'] }] }, { clients: [{ client: 'a', principal: 'p', projects: [] }] }, { clients: [{ client: 'a', principal: '', projects: ['x'] }] }, { clients: [{ client: 'a', principal: 'p', projects: ['x'], operator: true }] }])
    assert.throws(() => validateConfig({ ...base, workspace }));
  assert.doesNotThrow(() => validateConfig({ ...base, workspace: { clients: [{ client: 'a', principal: 'p', projects: ['x'] }] } }));
});
