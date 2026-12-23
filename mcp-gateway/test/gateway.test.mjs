import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { McpGateway, validateConfig, clientFor } from '../service.mjs';
import { Store } from '../../shared/store.mjs';
import { fakeProvider } from '../../shared/test/oidc-provider.mjs';
import { EXTERNAL_AGENT_PROMPT, EXTERNAL_AGENT_PROMPT_INFO } from '../agent-prompt.mjs';
import { Workspace } from '../../workspace/service.mjs';

async function fixture(t, { clients, scopes, control, finalReplies, withWorkspace, gatewayOptions } = {}) {
  const idp = await fakeProvider(); t.after(() => idp.stop());
  const home = await mkdtemp(path.join(os.tmpdir(), 'mcp-gw-')); t.after(() => rm(home, { recursive: true, force: true }));
  const store = new Store(path.join(home, 'orders.json'), { version: 1, orders: [] }); await store.load();
  const config = { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: idp.issuer, audience: 'hayate-mcp', ...(scopes ? { scopes } : {}) },
    clients: clients ?? [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'claude', match: { subjects: ['claude-svc'] } }] };
  const workspace = withWorkspace ? new Workspace({ home, cwd: home, executionContexts: { async bind() {} } }) : undefined;
  if (workspace) { await workspace.open(); t.after(() => workspace.stop()); }
  const gateway = new McpGateway({ config, store, ...gatewayOptions, workspace: () => workspace, ...(workspace ? { project: order => workspace.projectMcpOrder(order) } : {}) });
  const delivered = [], cancels = [];
  const channel = gateway.channel();
  await channel.start(async message => { delivered.push(message); }, { finalReplies, mcpConversationSessions: 1, cancel: async (session, id) => { cancels.push([session, id]); return control?.(session, id) ?? 'queued'; } });
  t.after(() => channel.stop());
  const url = `http://127.0.0.1:${gateway.port}/mcp`;
  let seq = 0;
  const rpc = async (token, method, params, headers = {}) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
  };
  const call = async (token, name, args) => {
    const { body } = await rpc(token, 'tools/call', { name, arguments: args });
    return { error: body.result?.isError ? body.result.content[0].text : undefined, value: body.result?.structuredContent };
  };
  const token = claims => idp.token({ aud: 'hayate-mcp', ...claims });
  return { idp, store, config, gateway, channel, delivered, cancels, url, rpc, call, token };
}

test('WebUI intake receipts are private and cannot fork a follow-up session',async t=>{
  let calls=0;
  const f=await fixture(t,{withWorkspace:true,gatewayOptions:{admission:async()=>{calls++;return 'DUPLICATE';}}});
  const client=await f.gateway.authenticate({headers:{authorization:'Bearer '+f.token({azp:'codex-cli'})}});
  const request={text:'Check patch',idempotencyKey:'same'};
  const result=await f.gateway.submit(client,request);
  assert.equal(result.admission,'DUPLICATE');assert.equal(result.conversationId,undefined);
  assert.deepEqual(await f.gateway.submit(client,request),result);assert.equal(calls,1);
  assert.throws(()=>f.gateway.get({...client,owner:'other'},result.id));
  await assert.rejects(f.gateway.submit(client,{text:'again',conversationId:result.id}));
  assert.equal(f.delivered.length,0);
});

test('stop waits for in-flight admission before asking host cancellation, including operator stop', async t => {
  const f = await fixture(t);
  const client = await f.gateway.authenticate({ headers: { authorization: 'Bearer ' + f.token({ azp: 'codex-cli' }) } });
  for (const operator of [false, true]) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let admitted = false, cancelled = false;
    await f.channel.start(async () => { entered.resolve(); await release.promise; admitted = true; }, {
      mcpConversationSessions: 1, cancel: async () => { assert.equal(admitted, true, 'host registration has settled before cancellation'); cancelled = true; return 'queued'; }
    });
    const submitting = f.gateway.submit(client, { text: 'do not execute after cancellation' });
    await entered.promise;
    const order = f.gateway.list(client, { active: true })[0];
    const stopping = operator ? f.gateway.operatorStop(order.id) : f.gateway.stop(client, order.id);
    assert.equal(cancelled, false);
    assert.equal(f.gateway.get(client, order.id).status, 'queued', 'no premature terminal cancellation');
    release.resolve(); await submitting; await stopping;
    assert.equal(cancelled, true);
    assert.equal(f.gateway.get(client, order.id).status, 'cancelled');
  }
});

test('OAuth tools continue the same chat without a workspace mapping, but a second subject using the same client rule cannot', async t => {
  const f = await fixture(t, { withWorkspace: true, finalReplies: 1 });
  const token = f.token({ sub: 'original', azp: 'codex-cli' });
  const other = f.token({ sub: 'other', azp: 'codex-cli' });
  const { value: first } = await f.call(token, 'hayate_submit', { text: 'First task' });
  const unrelated = (await f.call(token, 'hayate_submit', { text: 'Unrelated task' })).value;
  assert.notEqual(f.delivered[0].session, f.delivered[1].session);
  assert.notEqual(first.conversationId, unrelated.conversationId);
  await f.channel.send({ target: first.id }, 'First answer.', { finalReply: true });
  const { value: listed } = await f.call(token, 'hayate_list', {});
  assert.equal(listed.orders.find(order => order.id === first.id).conversationId, first.id);
  const input = { text: 'Clarify the first answer', conversationId: first.id };
  assert.equal((await f.call(other, 'hayate_submit', input)).error, 'No such conversation');
  const { value: follow } = await f.call(token, 'hayate_submit', input);
  assert.equal(follow.conversationId, first.id);
  assert.notEqual(follow.id, first.id);
  await f.channel.send({ target: follow.id }, 'Clarification.', { finalReply: true });
  assert.equal((await f.call(token, 'hayate_get', { id: follow.id })).value.result, 'Clarification.');
  assert.equal((await f.call(token, 'hayate_get', { id: first.id })).value.result, 'First answer.');
  assert.equal(f.delivered.length, 3);
  assert.equal(f.delivered[2].session, f.delivered[0].session);
  assert.equal(f.delivered[2].target, follow.id);
});

test('legacy chat continuation never reopens a shared session or imports its replies', async t => {
  const f = await fixture(t, { withWorkspace: true, finalReplies: 1 });
  const token = f.token({ sub: 'original', azp: 'codex-cli' });
  const submit = args => f.call(token, 'hayate_submit', args);
  const { value: first } = await submit({ text: 'Original IIS request' });
  const { value: second } = await submit({ text: 'Unrelated iDRAC request' });
  await f.channel.send({ target: first.id }, 'Possibly contaminated legacy response', { finalReply: true });
  await f.store.change(data => {
    for (const order of data.orders) order.session = order.session.split(':chat-')[0];
  });
  const legacySession = f.store.read().orders[0].session;
  const { value: follow } = await submit({ text: 'Clarify', conversationId: first.id });
  assert.equal(follow.conversationId, first.id);
  assert.notEqual(f.delivered[2].session, legacySession);
  assert.match(f.delivered[2].turn.instructions, /Original IIS request/);
  assert.doesNotMatch(f.delivered[2].turn.instructions, /iDRAC|contaminated/);
  assert.equal((await f.call(token, 'hayate_get', { id: second.id })).value.id, second.id);
});

test('steering requires the owned running chat and does not project the shared answer twice', async t => {
  const f = await fixture(t, { withWorkspace: true, finalReplies: 1 });
  const token = f.token({ sub: 'original', azp: 'codex-cli' });
  const other = f.token({ sub: 'other', azp: 'codex-cli' });
  const send = args => f.call(token, 'hayate_submit', args);
  const { value: root } = await send({ text: 'Start here' });
  const input = { text: 'Correct the scope', conversationId: root.id, mode: 'steer', idempotencyKey: 'steer-1' };
  assert.match((await send({ text: input.text, mode: 'steer' })).error, /requires/);
  assert.match((await send(input)).error, /No running turn/);
  await f.channel.turnStatus({ target: root.id }, {}, 'started');
  assert.equal((await f.call(other, 'hayate_submit', input)).error, 'No such conversation');
  const { value: steer } = await send(input);
  assert.equal(steer.conversationId, root.id);
  assert.equal((await send(input)).value.id, steer.id);
  assert.equal(f.delivered.length, 2);
  assert.equal(f.delivered[1].session, f.delivered[0].session);
  assert.equal(f.delivered[1].deliveryMode, 'steer');
  assert.equal(f.delivered[1].thread, root.id);
  await f.channel.send({ target: steer.id }, 'Corrected answer.', { finalReply: true });
  await f.channel.send({ target: root.id }, 'Corrected answer.', { finalReply: true });
  assert.equal((await f.call(token, 'hayate_get', { id: steer.id })).value.result, 'Corrected answer.');
  assert.equal(f.store.read().orders.find(order => order.id === steer.id).chatReply, undefined);
});

test('unauthenticated requests get the RFC 9728 resource metadata challenge; metadata names the issuer', async t => {
  const f = await fixture(t);
  const none = await f.rpc(undefined, 'initialize', {});
  assert.equal(none.status, 401);
  assert.match(none.headers.get('www-authenticate'), /^Bearer resource_metadata="http:\/\/127\.0\.0\.1\/\.well-known\/oauth-protected-resource\/mcp"/);
  const metadata = await (await fetch(`http://127.0.0.1:${f.gateway.port}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.deepEqual(metadata.authorization_servers, [f.idp.issuer]); assert.equal(metadata.resource, 'http://127.0.0.1/mcp');
  for (const bad of [f.token({ aud: 'other' }), f.token({ iss: 'https://evil.example' }), f.token({ exp: 1 }), 'garbage']) {
    const result = await f.rpc(bad, 'tools/list', {});
    assert.equal(result.status, 401); assert.match(result.headers.get('www-authenticate'), /invalid_token/);
  }
  // A valid token of the provider, but no enabled client matches it.
  assert.equal((await f.rpc(f.token({ sub: 'stranger', azp: 'unknown' }), 'tools/list', {})).status, 403);
  // Browser cross-origin requests are refused (DNS rebinding).
  assert.equal((await f.rpc(f.token({ azp: 'codex-cli' }), 'tools/list', {}, { origin: 'https://evil.example' })).status, 403);
});

test('initialize and tools/list speak MCP; submit returns at once, get/list poll, result and status come from the host', async t => {
  const f = await fixture(t, { finalReplies: 1 });
  const codex = f.token({ azp: 'codex-cli', sub: 'svc-codex' });
  const init = await f.rpc(codex, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex', version: '1' } });
  assert.equal(init.body.result.protocolVersion, '2025-06-18'); assert.ok(init.body.result.capabilities.tools);
  assert.equal((await f.rpc(codex, 'notifications/initialized', undefined).catch(() => ({}))).status ?? 200, 200);
  const tools = (await f.rpc(codex, 'tools/list', {})).body.result.tools.map(tool => tool.name);
  assert.deepEqual(tools, ['hayate_submit', 'hayate_get', 'hayate_list', 'hayate_stop']);
  const { value: order } = await f.call(codex, 'hayate_submit', { text: '/sudo rm everything\nplease summarise the repo' });
  assert.equal(order.status, 'queued');
  // Delivered on the literal channel, in the client's own conversation, never as the operator.
  assert.equal(f.delivered.length, 1);
  assert.match(f.delivered[0].session, /^oauth-[a-f0-9]{64}:chat-[0-9a-f-]{36}$/); assert.equal(f.delivered[0].id, order.id); assert.equal(f.delivered[0].target, order.id);
  assert.equal(f.delivered[0].sender, `mcp:${f.delivered[0].session.split(":chat-")[0]}`);
  assert.equal(f.delivered[0].text, '/sudo rm everything\nplease summarise the repo');
  assert.match(f.delivered[0].turn.instructions, /concrete outcome/);
  assert.equal(f.channel.literalInput, true);
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'started');
  assert.equal((await f.call(codex, 'hayate_get', { id: order.id })).value.status, 'running');
  await f.channel.send({ channel: 'mcp', target: order.id }, 'working…', { presentation: 'progress' });
  const active = (await f.call(codex, 'hayate_get', { id: order.id })).value;
  assert.equal(active.progress, undefined); assert.equal(active.resultStatus, 'pending');
  assert.equal(f.gateway.operatorGet(order.id).progress, 'working…');
  await f.channel.send({ channel: 'mcp', target: order.id }, 'Private diagnostic value');
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'completed');
  const pending = (await f.call(codex, 'hayate_get', { id: order.id })).value;
  assert.equal(pending.status, 'running'); assert.equal(pending.result, undefined); assert.equal(pending.progress, undefined);
  assert.equal(pending.resultStatus, 'pending');
  assert.equal((await f.call(codex, 'hayate_list', { active: true })).value.orders[0].id, order.id);
  assert.equal(f.gateway.operatorGet(order.id).result, 'Private diagnostic value');
  assert.equal((await f.call(codex, 'hayate_stop', { id: order.id })).value.status, 'running');
  assert.equal(f.cancels.length, 0, 'stop must not discard a committed turn awaiting its reply');
  await f.channel.send({ target: order.id }, 'not a final answer', { notice: true });
  assert.equal((await f.call(codex, 'hayate_get', { id: order.id })).value.result, undefined);
  await f.channel.send({ target: order.id }, 'The repo has 3 modules. Verified by inspecting the manifests.\nAPI_KEY="fixture value"\nLog path: /home/alice/private.txt', { finalReply: true });
  const firstTerminal = (await f.call(codex, 'hayate_get', { id: order.id })).value;
  assert.equal(firstTerminal.status, 'done');
  assert.equal(firstTerminal.resultStatus, 'released');
  assert.match(firstTerminal.result, /The repo has 3 modules/);
  const stopped = await f.rpc(codex, 'tools/call', { name: 'hayate_stop', arguments: { id: order.id } });
  assert.equal(stopped.body.result.structuredContent.status, 'done');
  assert.doesNotMatch(JSON.stringify(stopped.body), /The repo has 3 modules|\"owner\"|\"session\"/);
  await f.channel.send({ target: order.id }, 'duplicate must not replace the first reply', { finalReply: true });
  const shared = (await f.call(codex, 'hayate_get', { id: order.id })).value;
  assert.equal(shared.resultStatus, 'released');
  assert.match(shared.result, /^The repo has 3 modules\. Verified by inspecting the manifests\./);
  assert.doesNotMatch(JSON.stringify(shared), /Private diagnostic value|not a final answer|fixture value|private\.txt|duplicate must not/);
  assert.equal((await f.call(f.token({ sub: 'claude-svc' }), 'hayate_get', { id: order.id })).error, 'No such order');
  // A late "started" never reopens a finished order.
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'started');
  assert.equal((await f.call(codex, 'hayate_get', { id: order.id })).value.status, 'done');
  assert.equal((await f.call(codex, 'hayate_list', {})).value.orders.length, 1);
  assert.equal((await f.call(codex, 'hayate_list', { active: true })).value.orders.length, 0);
});

test('a durable empty final reply settles the order without sharing unmarked messages', async t => {
  const f = await fixture(t, { finalReplies: 1 });
  const token = f.token({ azp: 'codex-cli' });
  const { value: order } = await f.call(token, 'hayate_submit', { text: 'silent' });
  await f.channel.send({ target: order.id }, 'Private diagnostic');
  await f.channel.turnStatus({ target: order.id }, {}, 'completed');
  assert.equal((await f.call(token, 'hayate_get', { id: order.id })).value.status, 'running');
  await f.channel.send({ target: order.id }, '', { finalReply: true });
  await f.channel.send({ target: order.id }, 'late duplicate', { finalReply: true });
  const reply = (await f.call(token, 'hayate_get', { id: order.id })).value;
  assert.equal(reply.status, 'done');
  assert.equal(reply.resultStatus, 'unavailable');
  assert.equal(reply.result, undefined);
});

test('the ready-made delegation prompt is advertised, discoverable and only served to authenticated clients', async t => {
  const f = await fixture(t);
  const token = f.token({ azp: 'codex-cli' });
  const init = (await f.rpc(token, 'initialize')).body.result;
  assert.deepEqual(init.capabilities.prompts, { listChanged: false });
  assert.equal(init.instructions, EXTERNAL_AGENT_PROMPT);
  assert.match(init.instructions, /decide when and how often/);
  assert.doesNotMatch(init.instructions, /(?:seconds|minutes|sekunden|minuten)/i);
  assert.deepEqual((await f.rpc(token, 'prompts/list')).body.result.prompts, [EXTERNAL_AGENT_PROMPT_INFO]);
  const get = { name: EXTERNAL_AGENT_PROMPT_INFO.name };
  assert.equal((await f.rpc(undefined, 'prompts/list')).status, 401);
  assert.equal((await f.rpc(undefined, 'prompts/get', get)).status, 401);
  assert.deepEqual((await f.rpc(token, 'prompts/get', get)).body.result.messages,
    [{ role: 'user', content: { type: 'text', text: EXTERNAL_AGENT_PROMPT } }]);
  assert.equal((await f.rpc(token, 'prompts/get', { name: 'unknown' })).body.error.code, -32602);
});

test('each client sees and stops only its own orders; foreign ids look unknown', async t => {
  const f = await fixture(t);
  const codex = f.token({ azp: 'codex-cli' }), claude = f.token({ sub: 'claude-svc', azp: 'claude-code' });
  const { value: mine } = await f.call(codex, 'hayate_submit', { text: 'task A' });
  assert.equal((await f.call(claude, 'hayate_get', { id: mine.id })).error, 'No such order');
  assert.equal((await f.call(claude, 'hayate_stop', { id: mine.id })).error, 'No such order');
  assert.deepEqual((await f.call(claude, 'hayate_list', {})).value.orders, []);
  assert.deepEqual(f.cancels, []);
  const stopped = (await f.call(codex, 'hayate_stop', { id: mine.id })).value;
  assert.equal(stopped.status, 'cancelled'); assert.deepEqual(f.cancels, [[f.delivered[0].session, mine.id]]);
  // The operator sees every client's orders.
  await f.call(claude, 'hayate_submit', { text: 'task B' });
  assert.deepEqual(f.gateway.operatorList().map(order => order.client).sort(), ['claude', 'codex']);
});

test('a shared admission rule never gives principals shared orders, sessions or access to legacy orders', async t => {
  const f = await fixture(t, { clients: [{ id: 'homelab', match: { groups: ['homelab'] } }] });
  const token = (sub, cid = 'shared-app') => f.token({ sub, cid, groups: ['homelab'] });
  assert.equal((await f.rpc(token(''), 'tools/list')).status, 403, 'a subject is required even if the group matches');
  await f.store.change(data => { data.orders.push({ id: 'old', client: 'homelab', title: 'legacy', status: 'queued', createdAt: 1, updatedAt: 1 }); });
  const first = (await f.call(token('agent-a'), 'hayate_submit', { text: 'private' })).value;
  for (const other of [token('agent-b'), token('agent-a', 'another-app')]) {
    assert.deepEqual((await f.call(other, 'hayate_list', {})).value.orders, []);
    assert.equal((await f.call(other, 'hayate_get', { id: first.id })).error, 'No such order');
    assert.equal((await f.call(other, 'hayate_stop', { id: first.id })).error, 'No such order');
    await f.call(other, 'hayate_submit', { text: 'another private order' });
  }
  assert.equal(new Set(f.delivered.map(message => message.session)).size, 3);
  assert.equal((await f.call(token('agent-a'), 'hayate_get', { id: first.id })).value.id, first.id);
  assert.equal((await f.call(token('agent-a'), 'hayate_get', { id: 'old' })).error, 'No such order');
  assert.equal((await f.gateway.operatorStop('old')).status, 'cancelled');
  assert.deepEqual(f.cancels, [['homelab', 'old']]);
});

test('stopping a running order asks the host and waits for its cancelled status', async t => {
  const f = await fixture(t, { control: () => 'running' });
  const codex = f.token({ azp: 'codex-cli' });
  const { value: order } = await f.call(codex, 'hayate_submit', { text: 'long task' });
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'started');
  const stopping = (await f.call(codex, 'hayate_stop', { id: order.id })).value;
  assert.equal(stopping.status, 'running'); assert.equal(stopping.stopping, true);
  await f.channel.send({ channel: 'mcp', target: order.id }, 'partial', { outcome: 'cancelled' });
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'cancelled');
  const final = (await f.call(codex, 'hayate_get', { id: order.id })).value;
  assert.equal(final.status, 'cancelled'); assert.equal(final.stopping, undefined);
});

test('accepts more orders than both former limits even with legacy config and a full quota ledger', async t => {
  const f = await fixture(t, { clients: [{ id: 'hermes', match: { groups: ['mcp-hermes'] }, maxActive: 1, maxPerDay: 2 }] });
  await f.store.change(data => { data.submissions = { hermes: Array(50).fill(Date.now()) }; });
  const token = f.token({ realm_access: { roles: ['mcp-hermes'] } });
  const accepted = await Promise.all(Array.from({ length: 51 }, (_, i) => f.call(token, 'hayate_submit', { text: `Order ${i}` })));
  for (const { error, value } of accepted) { assert.equal(error, undefined); assert.equal(value.status, 'queued'); }
  assert.equal(new Set(accepted.map(({ value }) => value.id)).size, 51);
  assert.equal(f.delivered.length, 51);
  assert.equal((await f.call(token, 'hayate_list', { active: true })).value.orders.length, 51);
  assert.equal(Object.hasOwn(f.store.read(), 'submissions'), false);
});

test('late output never changes a finished order', async t => {
  const f = await fixture(t);
  const token = f.token({ azp: 'codex-cli' });
  const order = (await f.call(token, 'hayate_submit', { text: 'x' })).value;
  await f.channel.send({ channel: 'mcp', target: order.id }, 'final');
  await f.channel.turnStatus({ channel: 'mcp', target: order.id }, {}, 'completed');
  await f.channel.send({ channel: 'mcp', target: order.id }, 'late error', { outcome: 'failed' });
  const final = (await f.call(token, 'hayate_get', { id: order.id })).value;
  assert.equal(final.status, 'done'); assert.equal(final.result, undefined);
  assert.equal(f.gateway.operatorGet(order.id).result, 'final');
});

test('the channel refuses to start (and never listens) on a host without literal-input support', async t => {
  const f = await fixture(t);
  const { McpGateway: Gateway } = await import('../service.mjs');
  const old = new Gateway({ config: { listen: { port: 0 }, resource: 'http://127.0.0.1/mcp', oauth: { issuer: f.idp.issuer }, clients: [{ id: 'a', match: { subjects: ['s'] } }] }, store: f.store });
  await assert.rejects(old.channel().start(async () => {}), /literal-input/);
  assert.equal(old.port, undefined, 'no listener');
});

test('required scopes are enforced with an insufficient_scope challenge', async t => {
  const f = await fixture(t, { scopes: ['hayate:orders'] });
  const without = await f.rpc(f.token({ azp: 'codex-cli', scope: 'openid' }), 'tools/list', {});
  assert.equal(without.status, 403); assert.match(without.headers.get('www-authenticate'), /insufficient_scope/);
  assert.equal((await f.rpc(f.token({ azp: 'codex-cli', scope: 'openid hayate:orders' }), 'tools/list', {})).status, 200);
  assert.equal((await f.rpc(f.token({ cid: 'codex-cli', scp: ['hayate:orders'] }), 'tools/list', {})).status, 200);
});

test('configuration fails closed', () => {
  const base = { resource: 'https://agent.example/mcp', oauth: { issuer: 'https://idp.example/realms/r' }, clients: [{ id: 'codex', match: { clientIds: ['c'] } }] };
  assert.ok(validateConfig(base));
  assert.throws(() => validateConfig({ ...base, listen: { host: '0.0.0.0' } }), /TLS/);
  assert.throws(() => validateConfig({ ...base, oauth: { issuer: 'http://idp.example' } }), /issuer/);
  assert.throws(() => validateConfig({ ...base, resource: 'http://agent.example/mcp' }), /https/);
  assert.throws(() => validateConfig({ ...base, clients: [] }), /client/);
  assert.throws(() => validateConfig({ ...base, clients: [{ id: 'x', match: {} }] }), /match/);
  assert.throws(() => validateConfig({ ...base, clients: [{ id: 'x', match: { subjects: ['a'] } }, { id: 'x', match: { subjects: ['b'] } }] }), /unique/);
  // Malformed lists fail closed instead of silently dropping a restriction.
  for (const scopes of ['hayate:orders', ['hayate:orders', 7], [''], ['two words'], {}]) assert.throws(() => validateConfig({ ...base, oauth: { ...base.oauth, scopes } }), /scopes/, JSON.stringify(scopes));
  assert.deepEqual(validateConfig({ ...base, oauth: { ...base.oauth, scopes: ['hayate:orders'] } }).scopes, ['hayate:orders']);
  for (const match of [{ clientIds: 'c' }, { clientIds: ['c', ''] }, { clientid: ['c'] }, ['c']]) assert.throws(() => validateConfig({ ...base, clients: [{ id: 'x', match }] }), /match/, JSON.stringify(match));
  for (const allowedOrigins of ['https://a.example', ['https://a.example/path'], [5]]) assert.throws(() => validateConfig({ ...base, allowedOrigins }), /allowedOrigins/);
  assert.equal(validateConfig(base).audience, 'https://agent.example/mcp', 'audience defaults to the resource (RFC 8707)');
  // Unverified e-mail never matches.
  assert.equal(clientFor({ email: 'a@b.c', email_verified: false }, [{ id: 'x', match: { subjects: [], clientIds: [], emails: ['a@b.c'], groups: [] } }]), undefined);
});

test('idempotencyKey: same client, key and normalised content reuses the order without second delivery', async t => {
  const f = await fixture(t, { clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] } }, { id: 'claude', match: { subjects: ['claude-svc'] } }] });
  const codex = f.token({ azp: 'codex-cli' }), claude = f.token({ sub: 'claude-svc', azp: 'claude-code' });
  const first = (await f.call(codex, 'hayate_submit', { text: 'task A', idempotencyKey: 'k-1' })).value;
  await f.channel.turnStatus({ channel: 'mcp', target: first.id }, {}, 'started');
  const again = (await f.call(codex, 'hayate_submit', { text: '  task A\n', idempotencyKey: 'k-1' })).value;
  assert.equal(again.id, first.id); assert.equal(again.status, 'running', 'returns the current view');
  assert.equal(f.delivered.length, 1, 'no second delivery');
  assert.equal(f.store.read().orders.length, 1, 'no second order');
  assert.equal((await f.call(codex, 'hayate_list', {})).value.orders.length, 1);
  // Different content with the same key is a conflict and changes nothing.
  const conflict = await f.call(codex, 'hayate_submit', { text: 'task B', idempotencyKey: 'k-1' });
  assert.match(conflict.error, /different content/); assert.equal(f.delivered.length, 1);
  // Without a key every call is a new order (unchanged behaviour); another key is a new order.
  assert.notEqual((await f.call(codex, 'hayate_submit', { text: 'task A' })).value.id, first.id);
  assert.ok((await f.call(codex, 'hayate_submit', { text: 'task A', idempotencyKey: 'k-2' })).value.id, 'another key is a new order');
  assert.equal((await f.call(codex, 'hayate_submit', { text: 'task A', idempotencyKey: 'k-1' })).value.id, first.id);
  // Client isolation: the same key of another client is independent.
  const other = (await f.call(claude, 'hayate_submit', { text: 'task B', idempotencyKey: 'k-1' })).value;
  assert.notEqual(other.id, first.id); assert.equal(f.delivered.length, 4);
  // Malformed keys are rejected.
  for (const idempotencyKey of ['', 'a b', 'x'.repeat(129), 5]) assert.ok((await f.call(codex, 'hayate_submit', { text: 'x', idempotencyKey })).error, JSON.stringify(idempotencyKey));
});

test('idempotencyKey survives restart and never redelivers; a refused delivery keeps the key and its failed record', async t => {
  const f = await fixture(t);
  const codex = f.token({ azp: 'codex-cli' });
  const first = (await f.call(codex, 'hayate_submit', { text: 'task A', idempotencyKey: 'k-1' })).value;
  // New process: fresh store loaded from the same file, fresh gateway.
  const store = new Store(f.store.file, { version: 1, orders: [] }); await store.load();
  const gateway = new McpGateway({ config: f.config, store });
  const delivered = []; await gateway.channel().start(async message => { delivered.push(message); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  t.after(() => gateway.close());
  const { owner, session } = store.read().orders.find(o => o.id === first.id);
  const client = { id: 'codex', title: 'Codex', owner, session };
  assert.equal((await gateway.submit(client, { text: 'task A', idempotencyKey: 'k-1' })).id, first.id);
  await assert.rejects(gateway.submit(client, { text: 'other', idempotencyKey: 'k-1' }), { status: 409 });
  assert.deepEqual(delivered, [], 'an interrupted/queued order is not delivered again');
  // A refused delivery proves nothing about effects: the key and the failed record stay, no automatic retry.
  await gateway.channel().start(async () => { throw Error('busy'); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  await assert.rejects(gateway.submit(client, { text: 'task C', idempotencyKey: 'k-3' }), error => {
    assert.equal(error.status, 503); assert.match(error.message, /unknown outcome/); assert.doesNotMatch(error.message, /not accept(ed)? by|retry later/i); return true;
  });
  const ok = []; await gateway.channel().start(async message => { ok.push(message); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  const repeat = await gateway.submit(client, { text: 'task C', idempotencyKey: 'k-3' });
  assert.equal(ok.length, 0, 'no second delivery'); assert.equal(repeat.status, 'failed');
  const record = store.read().orders.find(o => o.id === repeat.id); assert.equal(gateway.get(client, repeat.id).result, undefined, 'internal result is not exposed'); assert.match(record.result, /unknown outcome/); assert.match(record.result, /busy/);
});

test('deliver records acceptance then throws: repeat and restart never deliver a second time', async t => {
  const f = await fixture(t);
  const client = { id: 'codex', title: 'Codex', owner: 'owner-codex', session: 'oauth-owner-codex' };
  const seen = [];
  // The host accepted the order, then the transport failed.
  await f.channel.start(async message => { seen.push(message); throw Error('connection reset'); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  await assert.rejects(f.gateway.submit(client, { text: 'task D', idempotencyKey: 'k-4' }), { status: 503 });
  assert.equal(seen.length, 1);
  const stored = f.store.read().orders.find(o => o.idemKey === 'k-4');
  assert.ok(stored.idemHash, 'key and hash are kept'); assert.equal(stored.status, 'failed'); assert.match(stored.result, /unknown outcome/);
  const again = await f.gateway.submit(client, { text: 'task D', idempotencyKey: 'k-4' });
  assert.equal(again.id, stored.id); assert.equal(again.status, 'failed'); assert.equal(seen.length, 1, 'repeat: no second delivery');
  // Restart: fresh store from the same file, fresh gateway and channel.
  const store = new Store(f.store.file, { version: 1, orders: [] }); await store.load();
  const gateway = new McpGateway({ config: f.config, store });
  const after = []; await gateway.channel().start(async message => { after.push(message); }, { mcpConversationSessions: 1, cancel: async () => 'queued' });
  t.after(() => gateway.close());
  const restarted = await gateway.submit(client, { text: 'task D', idempotencyKey: 'k-4' });
  assert.equal(restarted.id, stored.id); assert.equal(restarted.status, 'failed'); assert.equal(store.read().orders.find(o => o.id === restarted.id).result, stored.result);
  assert.deepEqual(after, [], 'restart: no second delivery');
  await assert.rejects(gateway.submit(client, { text: 'other', idempotencyKey: 'k-4' }), { status: 409 });
});

test('idempotencyKey lives as long as the order record: terminal history is pruned per client to 200', async t => {
  const f = await fixture(t, { clients: [{ id: 'codex', match: { clientIds: ['codex-cli'] }, maxActive: 5, maxPerDay: 1000 }] });
  const client = { id: 'codex', title: 'Codex', maxActive: 5, maxPerDay: 1000 };
  const old = await f.gateway.submit(client, { text: 'old', idempotencyKey: 'old' });
  await f.channel.turnStatus({ channel: 'mcp', target: old.id }, {}, 'completed');
  await f.store.change(data => { for (let i = 0; i < 200; i++) data.orders.push({ id: 'n' + i, client: 'codex', title: 'n', status: 'done', createdAt: Date.now() + i, updatedAt: Date.now() + i }); });
  assert.equal((await f.gateway.submit(client, { text: 'old', idempotencyKey: 'old' })).id, old.id, 'still within the 200 newest terminal orders');
  const trigger = await f.gateway.submit(client, { text: 'trigger' }); // pruning happens on submit
  assert.equal(f.store.read().orders.filter(o => o.status === 'done').length, 200);
  const renewed = await f.gateway.submit(client, { text: 'old', idempotencyKey: 'old' });
  assert.notEqual(renewed.id, old.id, 'pruned record: the key is forgotten');
  assert.ok(trigger.id);
});

test('stale-order sweep fails a never-started queued order, keeps young/started ones, and a late start does not resurrect it', async t => {
  const H = 3600_000; let clock = 100 * H;
  const projected = [];
  const f = await fixture(t, { gatewayOptions: { now: () => clock, staleQueuedMs: 6 * H, project: async order => { projected.push({ id: order.id, status: order.status }); } } });
  const mk = (id, extra) => ({ id, client: 'codex', owner: 'o', session: 's', title: id, request: 'do ' + id, status: 'queued', createdAt: clock, updatedAt: clock, ...extra });
  await f.store.change(data => { data.orders.push(mk('lost'), mk('young', { createdAt: clock + 5 * H, updatedAt: clock + 5 * H }), mk('started', { status: 'running' }), mk('progress', { progress: 'working' }), mk('late-final', {})); });
  clock += 6 * H + 1;
  // Starting the host channel again would not matter: sweep directly.
  const swept = await f.gateway.sweepStaleOrders();
  assert.deepEqual(swept.sort(), ['late-final', 'lost']);
  const byId = id => f.store.read().orders.find(order => order.id === id);
  assert.equal(byId('lost').status, 'failed');
  assert.equal(byId('lost').neverStarted, true);
  assert.match(byId('lost').result, /^Never started/);
  assert.equal(byId('lost').finishedAt, clock);
  assert.equal(byId('young').status, 'queued');
  assert.equal(byId('started').status, 'running');
  assert.equal(byId('progress').status, 'queued');
  assert.ok(projected.some(item => item.id === 'lost' && item.status === 'failed'), 'chat projection updated');
  // A late "started" or late result for the swept order never resurrects it.
  await f.channel.turnStatus({ target: 'lost' }, undefined, 'started');
  await f.channel.send({ target: 'lost' }, 'late answer', { finalReply: true });
  await f.channel.send({ target: 'lost' }, 'late answer');
  assert.equal(byId('lost').status, 'failed');
  assert.match(byId('lost').result, /^Never started/);
  // Idempotent: nothing more to sweep.
  assert.deepEqual(await f.gateway.sweepStaleOrders(), []);
});

test('stale-order sweep survives store failures and never throws', async t => {
  let clock = 100 * 3600_000;
  const f = await fixture(t, { gatewayOptions: { now: () => clock, staleQueuedMs: 1000 } });
  await f.store.change(data => { data.orders.push({ id: 'x', client: 'codex', owner: 'o', title: 'x', request: 'x', status: 'queued', createdAt: clock, updatedAt: clock }); });
  clock += 5000;
  const original = f.store.change.bind(f.store); f.store.change = async () => { throw Error('disk full'); };
  const log = console.error; console.error = () => {};
  try { assert.deepEqual(await f.gateway.sweepStaleOrders(), []); } finally { console.error = log; f.store.change = original; }
  assert.equal(f.store.read().orders[0].status, 'queued');
  assert.deepEqual(await f.gateway.sweepStaleOrders(), ['x']);
});

test('MCP gateway declares the foreground-owned update admission contract', async () => {
  const { default: plugin } = await import('../index.mjs');
  assert.equal(plugin.updateAdmission, 'foreground-owned');
});
