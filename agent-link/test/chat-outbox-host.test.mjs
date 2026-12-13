import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setup } from './fixture.mjs';
import { AgentRelay } from '../websocket-relay.mjs';
import { createChatOutbox } from '../../dashboard-api/chat-outbox.mjs';

// The chat outbox against the actual Core harness behind the outbound WSS
// relay: the agent's answer is lost after Core admitted the message, the outbox
// retries under the same id and Core still runs exactly one turn.
test('actual Core: a lost agent receipt is retried under the same id and admitted exactly once', { skip: !process.env.HARNESS_CORE_ROOT }, async t => {
  const root = path.resolve(process.env.HARNESS_CORE_ROOT); const load = file => import(pathToFileURL(path.join(root, file)).href);
  const { Harness } = await load('src/harness.ts'), { PluginHost } = await load('src/plugins.ts'), { FakeRuntime } = await load('test/fakes.ts'), { ExecutionContexts } = await load('src/execution-contexts.ts');
  let harness, host, relay, outbox;
  t.after(async () => { await outbox?.close(); await harness?.stop(); await host?.stop(); await relay?.stop(); });
  const f = await setup(t); await f.server.stop(); await f.workspace.stop();
  relay = new AgentRelay({ home: f.centralHome, origin: f.origin, port: f.config.port, host: '127.0.0.1', tls: { key: await readFile(f.config.keyFile), cert: await readFile(f.config.certFile) } }); await relay.open();
  let lose = 1, calls = 0;
  f.central.registerAdapter('hayate-wss', { durableChat: true, pair: args => relay.adapter.pair(args), revoke: args => relay.adapter.revoke(args), request: async args => {
    const result = await relay.adapter.request(args);
    if (args.capability === 'messages' && args.input?.action === 'send' && (calls++, lose-- > 0)) throw Error('Agent response timed out; outcome unknown. No automatic retry');
    return result;
  } });
  const runtime = new FakeRuntime(); host = new PluginHost();
  harness = new Harness({ runtime, tickMs: 60000, updateBlockers: () => host.updateBlockers() });
  const contexts = new ExecutionContexts(path.join(f.targetHome, 'contexts.json'), f.targetHome); await contexts.load();
  await writeFile(path.join(f.targetHome, 'agent-link-outbound.json'), JSON.stringify({ capabilities: ['streams', 'messages', 'activity'], projects: { explicit: f.project.id }, relays: [{ origin: f.origin, caFile: f.config.certFile }] }));
  const files = ['credentials/index.mjs', 'workspace/index.mjs', 'agent-link/outbound.mjs'].map(file => fileURLToPath(new URL('../../' + file, import.meta.url)));
  await host.load(files, { home: f.targetHome, cwd: f.targetHome, agent: 'Actual outbound Core', executionContexts: { get: key => contexts.get(key), bind: (key, value) => harness.withForegroundWork(() => contexts.bind(key, value)) }, foregroundWork: work => harness.withForegroundWork(work) }, []);
  for (const channel of host.channels.values()) harness.addChannel(channel); await harness.start();
  const client = host.services.get('agent-link-outbound').implementation;
  const invite = await relay.invite('operator', { name: 'Actual outbound', capabilities: ['streams', 'messages', 'activity'] });
  const connection = await client.enroll(f.origin, invite.code);
  for (let i = 0; i < 100 && !relay.list('operator')[0]?.connected; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const agent = await relay.accept('operator', connection.id, f.central);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Durable chat on actual Core', idempotencyKey: randomUUID() });
  outbox = createChatOutbox({ file: path.join(f.centralHome, 'webui', 'chat-outbox.json'), minBackoffMs: 20, maxBackoffMs: 50,
    deliver: (principal, agentId, input, signal) => f.central.request(principal, agentId, 'messages', input, signal, { durableChat: true }) });
  const id = randomUUID();
  await outbox.enqueue('operator', { id, agentId: agent.id, streamId: stream.id, text: 'Exactly one Core turn' });
  for (let i = 0; i < 500 && (await outbox.status('operator', id))?.state !== 'delivered'; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const final = await outbox.status('operator', id);
  assert.equal(final.state, 'delivered'); assert.equal(final.attempts, 2); assert.equal(calls, 2);
  await harness.drained();
  assert.equal(runtime.sessions.get(`plugin:workspaces:${stream.id}`).prompts.length, 1, 'Core admitted the message exactly once');
  const result = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.equal(result.messages.filter(message => message.id === id).length, 1);
  assert.equal(result.messages.filter(message => message.role === 'assistant').length, 1);
});
