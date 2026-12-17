import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { setup } from './fixture.mjs';
import { AgentRelay } from '../websocket-relay.mjs';

for (const mode of ['legacy', 'native']) test(`actual Core outbound plugin routes one host turn without inbound target listener and retains update ownership (${mode})`, { skip: !process.env.HARNESS_CORE_ROOT }, async t => {
  const root = path.resolve(process.env.HARNESS_CORE_ROOT); const load = file => import(pathToFileURL(path.join(root, file)).href);
  const { Harness } = await load('src/harness.ts'), { PluginHost } = await load('src/plugins.ts'), { FakeRuntime } = await load('test/fakes.ts'), { ExecutionContexts } = await load('src/execution-contexts.ts');
  // Hooks run in registration order. Stop the live host/relay before setup's
  // fixture hook removes the shared stores, including after an assertion fails.
  let harness, host, relay;
  t.after(async () => { await harness?.stop(); await host?.stop(); await relay?.stop(); });
  const f = await setup(t); await f.server.stop(); await f.workspace.stop();
  relay = new AgentRelay({ home: f.centralHome, origin: f.origin, port: f.config.port, host: '127.0.0.1', tls: { key: await readFile(f.config.keyFile), cert: await readFile(f.config.certFile) } }); await relay.open(); f.central.registerAdapter('hayate-wss', relay.adapter);
  const runtime = new FakeRuntime(); host = new PluginHost();
  const {ExecutionStore}=await load('src/execution.ts');
  const ledger=new ExecutionStore(path.join(f.targetHome,'test-assignments.json'));await ledger.load();
  const actualOpen=runtime.open.bind(runtime);
  runtime.open=async (...args)=>{
    const session=await actualOpen(...args), prompt=session.prompt.bind(session);
    session.dispatchFenced=true;
    session.prompt=async (text,options)=>{
      options.onEvent?.({type:'execution',selection:{model:'test/model',thinking:'off'}});
      if(text==='provider failure')throw Object.assign(Error('unavailable'),{providerStatus:503});
      return prompt(text,options);
    };
    return session;
  };
  harness = new Harness({ runtime, executionStore:ledger, taskLifecycle:{enabled:true,explicitChatJobs:true}, tickMs: 60000, updateBlockers: () => host.updateBlockers() });
  harness.onStateChange=async()=>{};
  const contexts = new ExecutionContexts(path.join(f.targetHome, 'contexts.json'), f.targetHome); await contexts.load();
  await writeFile(path.join(f.targetHome, 'agent-link-outbound.json'), JSON.stringify({ capabilities: ['streams', 'messages', 'activity'], projects: { explicit: f.project.id }, relays: [{ origin: f.origin, caFile: f.config.certFile }] }));
  const files = ['credentials/index.mjs', 'workspace/index.mjs', 'agent-link/outbound.mjs'].map(file => fileURLToPath(new URL('../../' + file, import.meta.url)));
  // Compatibility CI pins Core main independently. Never advertise receipts on
  // behalf of a pre-v2 ledger; also exercise that boundary on a current Core.
  const receipts = mode === 'native' && typeof ledger.directReceipt === 'function';
  const orders = { list: () => [], ...(receipts ? {
    assignmentVersion: 2,
    assignmentState: (key, id, version) => ({ version, direct: ledger.directReceipt(key, id) }),
  } : {}) };
  await host.load(files, { home: f.targetHome, cwd: f.targetHome, agent: 'Actual outbound Core', orders, executionContexts: { get: key => contexts.get(key), bind: (key, value) => harness.withForegroundWork(() => contexts.bind(key, value)) }, foregroundWork: work => harness.withForegroundWork(work) }, []);
  for (const channel of host.channels.values()) harness.addChannel(channel); await harness.start();
  const client = host.services.get('agent-link-outbound').implementation;
  const invite = await relay.invite('operator', { name: 'Actual outbound', capabilities: ['streams', 'messages', 'activity'] });
  const connection = await client.enroll(f.origin, invite.code);
  for (let i = 0; i < 100 && !relay.list('operator')[0]?.connected; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const agent = await relay.accept('operator', connection.id, f.central);
  const stream = await f.central.request('operator', agent.id, 'streams', { action: 'create', projectId: f.project.id, title: 'Actual outbound host', idempotencyKey: randomUUID() });
  const input = { action: 'send', streamId: stream.id, id: randomUUID(), text: 'Run through outbound WSS' };
  await f.central.request('operator', agent.id, 'messages', input); await harness.drained();
  await f.central.request('operator', agent.id, 'messages', input); await harness.drained();
  assert.equal(runtime.sessions.get(`plugin:workspaces:${stream.id}`).prompts.length, 1);
  assert.equal(contexts.get(`plugin:workspaces:${stream.id}`).cwd, await realpath(f.targetHome));
  const result = await f.central.request('operator', agent.id, 'messages', { action: 'read', streamId: stream.id });
  assert.equal(result.messages.filter(message => message.role === 'assistant').length, 1);
  const probe=async (event,text)=>{
    const chat=await f.central.request('operator',agent.id,'streams',{action:'create',projectId:f.project.id,title:'Inspection',idempotencyKey:randomUUID()});
    const submit={action:'send',streamId:chat.id,id:randomUUID(),text,assignment:{event,task:'task.webui-0123456789abcdef.'+'a'.repeat(48),
      requirement:{capability:'forgejo.review',account:'bot',repository:'https://forge.example/dev/repo'}}};
    await f.central.request('operator',agent.id,'messages',submit);await harness.drained();
    return async()=> (await f.central.request('operator',agent.id,'messages',{action:'submission-status',streamId:chat.id,id:submit.id,assignmentState:2})).assignmentState?.direct;
  };
  if (receipts) {
    const failed=await probe(156,'provider failure');
    assert.deepEqual(await failed(),{state:'unavailable',effects:'clear'});
    const ok=await probe(157,'read only');assert.equal((await ok()).state,'result');
    assert.deepEqual(await failed(),{state:'unavailable',effects:'clear',recovered:true});
  } else {
    await assert.rejects(probe(156, 'provider failure'), /Target refused the scoped request/);
    const status = await f.central.request('operator', agent.id, 'messages', {
      action: 'submission-status', streamId: stream.id, id: input.id, assignmentState: 2,
    });
    assert.deepEqual(status, { status: 'accepted' });
  }
  const lease = harness.acquireUpdateAdmission(1000); assert.equal(lease.status, 'admitted', 'Idle WSS socket must not block update admission');
});
