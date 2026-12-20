import test from 'node:test';
import sharp from 'sharp';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile, writeFile, symlink, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { Store } from '../../shared/store.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

async function setup(t) {
  // macOS: tmpdir() is a symlink (/var -> /private/var); the service reports real paths.
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'workspace-')));
  const a = path.join(home, 'a'), b = path.join(home, 'b'); await mkdir(a); await mkdir(b);
  const bindings = new Map();
  const service = new Workspace({ home, cwd: home, executionContexts: { async bind(key, value) { bindings.set(key, value); }, get: key => bindings.get(key) } });
  await service.open(); t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
  return { service, home, a, b, bindings };
}
test('trusted relay negotiates assignment v2 without giving paired peers a host stamp',async t=>{
  const {service}=await setup(t),received=[];
  const id=randomUUID(),streamId=(await service.createStream('operator',{title:'Assignment',idempotencyKey:randomUUID()})).id;
  const relay={relay:{origin:'https://example.test'}},config={shareStandalone:true,capabilities:['messages']};
  const ask=(type,input,options=relay)=>workspaceRequest(service,config,'operator',type,input,options);
  assert.ok(!(await ask('streams',{action:'list'})).features.includes('assignment-state-v2'));
  service.orders={list:()=>[],assignmentVersion:2,assignmentState:(key,message,version)=>{
    assert.equal(key,'plugin:workspaces:'+streamId);assert.equal(message,id);return {version};
  }};
  assert.ok((await ask('streams',{action:'list'})).features.includes('assignment-state-v2'));
  await service.channel.start(async input=>received.push(input));
  const assignment={event:118,task:'task.webui-0123456789abcdef.'+'a'.repeat(48)};
  const send={action:'send',id,streamId,text:'task',assignment};
  await assert.rejects(ask('messages',send,{inbound:true}));
  await ask('messages',send);await ask('messages',send);
  assert.equal(received.length,1);assert.deepEqual(received[0].assignment,assignment);
  await assert.rejects(ask('messages',{...send,assignment:{...assignment,event:119}}));
  assert.deepEqual((await ask('messages',{action:'submission-status',streamId,id,assignmentState:2})).assignmentState,{version:2});
  assert.equal(service.stream('operator',streamId).messages[0].assignment,undefined);
  const query={action:'submission-status',streamId,id,answerReceipt:true};
  assert.deepEqual(await ask('messages',{...query,expectedAssignment:assignment}),{status:'accepted'});
  assert.deepEqual(await ask('messages',{...query,expectedAssignment:{...assignment,event:119}}),{status:'unknown'});
  assert.deepEqual(await ask('messages',query),{status:'accepted'});
  service.orders.answerReceipt=(key,message)=>key==='plugin:workspaces:'+streamId && message===id ? 'running':undefined;
  assert.deepEqual(await ask('messages',query),{status:'accepted',answerPhase:'running'});
  assert.deepEqual(await ask('messages',query,{inbound:true}),{status:'accepted'});
});
test('Voice uses the ordinary agent inbox and only speaks the final answer to its exact submission', async t => {
  const { service } = await setup(t), delivered = [];
  const streamId = (await service.createStream('operator', { title: 'Voice' })).id;
  const id = randomUUID(), cfg = { shareStandalone: true, capabilities: ['messages'] };
  const ask = (capability, input, options = { relay: { origin: 'https://example.test' } }) => workspaceRequest(service, cfg, 'operator', capability, { streamId, ...input }, options);
  await service.channel.start(async input => delivered.push(input));
  assert.ok(!(await ask('streams', { action: 'list' })).features.includes('voice-turn-v1'), 'an older Core cannot attest the answer');
  service.hostFinalReplyIdentity = true;
  assert.ok((await ask('streams', { action: 'list' })).features.includes('voice-turn-v1'));
  assert.equal((await ask('messages', { action: 'read' })).voiceAvailable, true);
  const input = { action: 'send', text: 'Was ist fertig?', id, responseStyle: 'voice-brief' };
  await assert.rejects(ask('messages', input, { inbound: true }));
  for (let i = 0; i < 2; i++) assert.equal((await ask('messages', input)).admissionId, id);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].text, input.text);
  assert.match(delivered[0].turn.instructions, /two short plain-text sentences/);
  const status = { action: 'submission-status', voice: true, id, runId: id };
  const address = { target: streamId };
  const finalReplyInputId = `plugin:workspaces:${streamId}:${id}`;
  await service.channel.send(address, 'Unrelated answer', { finalReply: true, finalReplyInputId: `plugin:workspaces:${randomUUID()}:${id}` });
  await service.channel.send(address, 'Interim status', { presentation: 'progress', finalReplyInputId });
  assert.deepEqual(await ask('messages', status), { status: 'pending' });
  await service.channel.send(address, 'Es ist fertig.', { finalReply: true, finalReplyInputId });
  const text = await ask('messages', status);
  assert.equal(text.text, 'Es ist fertig.');
  assert.equal(text.status, 'completed');
  assert.deepEqual(await ask('messages', { ...status, runId: randomUUID() }), { status: 'unavailable' });
  assert.ok(service.stream('operator', streamId).messages.every(row => !('voiceSubmission' in row) && !('voiceReply' in row)));
  await service.channel.send(address, 'Another final', { finalReply: true, finalReplyInputId });
  assert.equal((await ask('messages', status)).status, 'unavailable');
});

test('bind only the authenticated direct answer to a delivered, still open question in this chat', async t => {
  const { service } = await setup(t);
  const chat = await service.createStream('operator', { title: 'Decision' });
  const jobId = randomUUID(), questionId = randomUUID(), sent = [];
  const questions = [{ id: questionId, text: 'Proceed?' }];
  service.orders = { list: key => key === `plugin:workspaces:${chat.id}` ? [{ id: jobId, status: 'open', backgroundJob: true, questions }] : [] };
  await service.channel.start(async input => sent.push(input));
  const ask = (text = 'Proceed?') => service.channel.send({target:chat.id},text,{deliveryId:`dispatch-event:${randomUUID()}`,jobQuestion:{jobId,questionId}});
  const answer = (text, peer = false) => service.submit('operator',chat.id,{id:randomUUID(),text,mode:'steer'},{peer});
  await ask(); await answer('Ja');
  assert.equal(sent.at(-1).text, `/jobs answer ${jobId} ${questionId} Ja`);
  assert.equal(sent.at(-1).deliveryMode,undefined);
  await answer('Ja'); assert.equal(sent.at(-1).text,'Ja');
  await ask(); await answer('Ja',true); assert.equal(sent.at(-1).text,'Ja');
  await ask(); await answer('Ja, aber nicht deployen'); assert.equal(sent.at(-1).text,'Ja, aber nicht deployen');
  questions.push({id:randomUUID(),text:'Another?'});
  await ask('First?'); await answer('Ja'); assert.equal(sent.at(-1).text,'Ja');
  await answer('> First?\n\nNein, bis morgen warten.');
  assert.equal(sent.at(-1).text,`/jobs answer ${jobId} ${questionId} Nein, bis morgen warten.`);
  questions.shift(); await ask(); await answer('Ja'); assert.equal(sent.at(-1).text,'Ja');
  service.orders = { list: () => [], workerQuestions: key => key === `plugin:workspaces:${chat.id}` ? [{jobId,questionId}] : [] };
  await ask(); await answer('Ja, bitte!');
  assert.equal(sent.at(-1).text, `/jobs answer ${jobId} ${questionId} Ja, bitte!`);
  const retry = { id: randomUUID(), text: 'Nein' };
  await ask();
  await service.channel.start(async input => { sent.push(input); throw Error('delivery uncertain'); });
  await assert.rejects(service.submit('operator',chat.id,retry));
  service.orders.workerQuestions = () => [{jobId,questionId:randomUUID()}];
  await service.channel.start(async input => sent.push(input));
  await service.submit('operator',chat.id,retry);
  assert.equal(sent.at(-1).text, `/jobs answer ${jobId} ${questionId} Nein`);
});
test('an active MCP order never blocks operator input in its chat', async t => {
  const { service } = await setup(t);
  const id = randomUUID(), now = Date.now();
  await service.projectMcpOrder({ id, title: 'MCP', createdAt: now, updatedAt: now, status: 'queued', request: 'original' });
  const delivered = []; await service.channel.start(async input => { delivered.push(input); });
  for (const mode of [undefined, 'steer', 'followUp']) {
    await service.submit('operator', id, { id: randomUUID(), text: 'next ' + (mode ?? 'default'), ...(mode ? { mode } : {}) }, { classifyDelivery: true });
  }
  assert.equal(delivered.length, 3);
});
test('changed payload after unknown delivery is an identity conflict, including concurrent retries', async t => {
 const { service } = await setup(t);
 const chat = await service.createStream('operator', { title: 'Unknown delivery' });
 let deliveries = 0, release;
 const entered = new Promise(resolve => { release = resolve; });
 let unblock;
 const gate = new Promise(resolve => { unblock = resolve; });
 await service.channel.start(async () => { deliveries++; release(); await gate; throw Error('mock uncertain delivery'); });
 const message = { id: randomUUID(), text: 'original', mode: 'steer' };
 const first = service.submit('operator', chat.id, message, { classifyDelivery: true });
 await entered;
 const concurrent = service.submit('operator', chat.id, { ...message, text: 'changed' }, { classifyDelivery: true });
 unblock();
 await assert.rejects(first, error => error.code === 'SEND_OUTCOME_UNKNOWN');
 const conflict = error => error.code === 'MESSAGE_IDENTITY_CONFLICT' && error.status === 409;
 await assert.rejects(concurrent, conflict);
 await assert.rejects(service.submit('operator', chat.id, { ...message, mode: 'idle' }, { classifyDelivery: true }), conflict);
 await assert.rejects(service.submit('operator', chat.id, { ...message, attachments: [{ id: randomUUID() }] }, { classifyDelivery: true }), conflict);
 assert.equal(deliveries, 1, 'changed retries must not invoke delivery');
});

test('pre-delivery failure on a prior uncertain message stays unknown', async t => {
 const { service } = await setup(t);
 const chat = await service.createStream('operator', { title: 'Uncertain retry' });
 let deliveries = 0;
 await service.channel.start(async () => { deliveries++; throw Error('mock uncertain delivery'); });
 const message = { id: randomUUID(), text: 'original' };
 const unknown = error => error.code === 'SEND_OUTCOME_UNKNOWN';
 await assert.rejects(service.submit('operator', chat.id, message, { classifyDelivery: true }), unknown);
 await service.update('operator', 'stream', chat.id, { archived: true });
 await assert.rejects(service.submit('operator', chat.id, message, { classifyDelivery: true }), unknown);
 await assert.rejects(service.submit('operator', chat.id, { ...message, id: randomUUID() }, { classifyDelivery: true }), error => error.code === 'PRE_DELIVERY_REJECTED');
 assert.equal(deliveries, 1);
});

test('a later host rejection and stopped ingress cannot disprove a prior uncertain delivery', async t => {
 const { service } = await setup(t);
 const chat = await service.createStream('operator', { title: 'Retry rejection' });
 let deliveries = 0;
 await service.channel.start(async () => { if (++deliveries === 1) throw Error('uncertain'); throw Object.assign(Error('rejected'), { code: 'PRE_DELIVERY_REJECTED' }); });
 const message = { id: randomUUID(), text: 'original' };
 await assert.rejects(service.submit('operator', chat.id, message, { classifyDelivery: true }), error => error.code === 'SEND_OUTCOME_UNKNOWN');
 await assert.rejects(service.submit('operator', chat.id, message, { classifyDelivery: true }), error => error.code === 'SEND_OUTCOME_UNKNOWN');
 await assert.rejects(service.submit('operator', chat.id, { id: randomUUID(), text: 'fresh input' }, { classifyDelivery: true }), error => error.code === 'PRE_DELIVERY_REJECTED');
 await service.channel.stop();
 await assert.rejects(service.submit('operator', chat.id, message, { classifyDelivery: true }), error => error.code === 'SEND_OUTCOME_UNKNOWN');
 assert.equal(deliveries, 3);
});

test('concurrent identical retry after unknown delivery can invoke delivery again', async t => {
 const { service } = await setup(t);
 const chat = await service.createStream('operator', { title: 'Identical retry' });
 let deliveries = 0, entered, unblock;
 const started = new Promise(resolve => { entered = resolve; });
 const gate = new Promise(resolve => { unblock = resolve; });
 await service.channel.start(async () => { deliveries++; if (deliveries === 1) { entered(); await gate; throw Error('mock uncertain delivery'); } });
 const message = { id: randomUUID(), text: 'original' };
 const first = service.submit('operator', chat.id, message, { classifyDelivery: true });
 await started;
 const retry = service.submit('operator', chat.id, message, { classifyDelivery: true });
 unblock();
 await assert.rejects(first, error => error.code === 'SEND_OUTCOME_UNKNOWN');
 assert.deepEqual(await retry, { accepted: true, id: message.id, deliveryStatus: 'accepted' });
 assert.equal(deliveries, 2, 'downstream must deduplicate identical IDs after an unknown result');
});

test('workspace image upload preserves principal scope and durable host attachment bytes', async t => {
 const { service, home } = await setup(t);
 service.imageUploads = true;
 const chat = await service.createStream('operator', { title: 'Image chat' });
 const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).png().toBuffer();
 const chunk = { uploadId: randomUUID(), index: 0, data: png.toString('base64'), mimeType: 'image/png', final: true };
 await assert.rejects(service.uploadMedia('other', chat.id, chunk), /not found/);
 const image = await service.uploadMedia('operator', chat.id, chunk);
 const received = []; await service.channel.start(async input => received.push(input));
 const message = { id: randomUUID(), text: '', mode: 'steer', attachments: [{ id: image.id }] };
 await service.submit('operator', chat.id, message);
 assert.equal(received[0].deliveryMode, 'steer');
 const reference = received[0].attachments[0];
 assert.equal(reference.sessionKey, `plugin:workspaces:${chat.id}`);
 const { createHash } = await import('node:crypto');
 const file = path.join(home, 'attachments', createHash('sha256').update(reference.sessionKey).digest('hex'), reference.sha256);
 assert.deepEqual(await readFile(file), png, 'host receives a real durable verified attachment, not a link');
 service.media.get = () => { throw Error('Ephemeral upload expired'); };
 assert.deepEqual(await service.submit('operator', chat.id, message), { accepted: true, id: message.id, deliveryStatus: 'accepted' });
 assert.equal(received.length, 1, 'accepted retries never redeliver or require expired staging');
 await assert.rejects(service.submit('operator', chat.id, { ...message, attachments: [{ id: randomUUID() }] }), /identity conflict/);
 await assert.rejects(service.submit('operator', chat.id, { ...message, text: 'changed' }), /identity conflict/);
 await assert.rejects(service.submit('operator', chat.id, { ...message, mode: 'idle' }), /identity conflict/);
});

test('media admission rejects old hosts and archived projects before accessing staging', async t => {
 const { service, home, a } = await setup(t);
 const project = await service.createProject('operator', { title: 'Admission', cwd: a });
 const chat = await service.createStream('operator', { projectId: project.id });
 let stagingCalls = 0, deliveries = 0;
 service.media.chunk = () => { stagingCalls++; throw Error('Unexpected staging access'); };
 service.media.get = () => { stagingCalls++; throw Error('Unexpected staging access'); };
 await service.channel.start(async () => { deliveries++; });
 const message = { id: randomUUID(), text: '', attachments: [{ id: randomUUID() }] };
 await assert.rejects(service.uploadMedia('operator', chat.id, {}), /Update the Hayate host/);
 await assert.rejects(service.submit('operator', chat.id, message), /Update the Hayate host/);
 service.imageUploads = true;
 await service.update('operator', 'project', project.id, { archived: true });
 await assert.rejects(service.uploadMedia('operator', chat.id, {}), /Restore the project/);
 await assert.rejects(service.submit('operator', chat.id, message), /Restore the stream\/project/);
 assert.equal(stagingCalls, 0);
 assert.equal(deliveries, 0);
 await assert.rejects(readFile(path.join(home, 'attachments')), { code: 'ENOENT' });
 assert.equal(service.stream('operator', chat.id).messages.length, 0);
});

test('standalone chats can run, join and leave projects without changing context or activity order', async t => {
  const { service, home, a, bindings } = await setup(t);
  const chat = await service.createStream('operator', { title: 'Just a chat' });
  assert.equal(chat.projectId, null); assert.equal(chat.cwd, home);
  assert.equal(service.snapshot('operator').projects.length, 0);
  const binding = structuredClone(bindings.get(`plugin:workspaces:${chat.id}`));
  const project = await service.createProject('operator', { title: 'Organized', cwd: a, settings: { model: 'provider/project' } });
  await service.update('operator', 'stream', chat.id, { projectId: project.id });
  assert.equal(service.stream('operator', chat.id).projectId, project.id);
  await service.update('operator', 'stream', chat.id, { projectId: null, read: true });
  assert.equal(service.stream('operator', chat.id).projectId, null);
  assert.equal(service.stream('operator', chat.id).updatedAt, chat.updatedAt, 'Organizing/reading does not reorder conversations');
  assert.deepEqual(bindings.get(`plugin:workspaces:${chat.id}`), binding);
  await service.update('operator', 'global', null, { model: 'provider/global' });
  const received = []; await service.channel.start(async input => received.push(input));
  await service.submit('operator', chat.id, { id: randomUUID(), text: 'Keep original cwd' });
  assert.equal(received[0].turn.model, 'provider/global');
  assert.equal(service.stream('operator', chat.id).messages[0].text, 'Keep original cwd');
  await assert.rejects(service.update('other', 'stream', chat.id, { projectId: null }), /not found/);
});

test('projects and streams work without WebUI and bind their real cwd before ingress', async t => {
  const { service, a, b, bindings } = await setup(t);
  const p = await service.createProject('operator', { title: 'Two repositories', cwd: a, directories: [b] });
  const s = await service.createStream('operator', { title: 'Work in second checkout', projectId: p.id, cwd: b });
  assert.equal(bindings.get(`plugin:workspaces:${s.id}`).cwd, b);
  assert.deepEqual(bindings.get(`plugin:workspaces:${s.id}`).directories, [b, a]);
  const received = []; await service.channel.start(async message => { received.push(message); });
  await service.update('operator', 'global', null, { model: 'provider/global' });
  await service.update('operator', 'project', p.id, { settings: { model: 'provider/project' } });
  await service.update('operator', 'stream', s.id, { settings: { thinking: 'runtime-value' } });
  await service.submit('operator', s.id, { id: randomUUID(), text: 'inspect' });
  assert.equal(received[0].target, s.id); assert.equal(received[0].turn.model, 'provider/project');
  assert.equal(received[0].sender, service.channel.operatorSender, 'declared operator sender matches ingress');
  assert.equal(received[0].turn.thinking, 'runtime-value');
  assert.equal(service.stream('operator', s.id).messages[0].accepted, true);
});
test('principal isolation, hierarchy cycles, organizing moves and recoverable lifecycle', async t => {
  const { service, a, b } = await setup(t);
  const p = await service.createProject('alice', { title: 'Alice', cwd: a });
  const q = await service.createProject('alice', { title: 'Nested', cwd: b, parentId: p.id });
  const s = await service.createStream('alice', { projectId: p.id });
  assert.equal(service.snapshot('bob').projects.length, 0);
  assert.throws(() => service.stream('bob', s.id), /not found/);
  await assert.rejects(service.update('alice', 'project', p.id, { parentId: q.id }), /cycle/);
  await service.update('alice', 'stream', s.id, { projectId: q.id });
  assert.equal(service.stream('alice', s.id).cwd, a, 'Organizing does not retarget active execution context');
  assert.equal(service.channel.conversationRetired(s.id), false);
  await service.update('alice', 'stream', s.id, { deleted: true });
  assert.equal(service.channel.conversationRetired(s.id), true, 'a deleted chat is reported retired to the host');
  assert.equal(service.channel.conversationRetired('missing'), false);
  await service.channel.start(async () => {});
  await assert.rejects(service.submit('alice', s.id, { id: randomUUID(), text: 'no' }), /Restore/);
  await service.update('alice', 'stream', s.id, { deleted: false });
  assert.equal(service.channel.conversationRetired(s.id), false, 'restoring lifts it');
  const converted = await service.convert('alice', s.id); assert.equal(converted.cwd, a);
  assert.equal(service.stream('alice', s.id).projectId, converted.id);
});
test('terminal turn revisions persist unread markers independently from transient streams', async t => {
  const { service, a, home } = await setup(t);
  const p = await service.createProject('operator', { title: 'Notifications', cwd: a });
  const s = await service.createStream('operator', { projectId: p.id });
  await service.channel.turnStatus({ target: s.id }, { id: 'turn-1' }, 'completed');
  await service.channel.turnStatus({ target: s.id }, { id: 'turn-1' }, 'completed');
  assert.equal(service.stream('operator', s.id).completed, 1);
  assert.equal(service.snapshot('operator').projects[0].unread, true);
  await service.update('operator', 'stream', s.id, { read: true });
  assert.equal(service.stream('operator', s.id).unread, false);
  const persisted = JSON.parse(await readFile(path.join(home, 'workspace/state.json'), 'utf8'));
  assert.equal(persisted.streams[0].read, 1);
});
test('directory picker refuses traversal and symlink escapes outside operator roots', async t => {
  const { service, home } = await setup(t);
  const outside = await mkdtemp(path.join(os.tmpdir(), 'outside-')); t.after(() => rm(outside, { recursive: true, force: true }));
  await symlink(outside, path.join(home, 'escape'));
  await assert.rejects(service.files.resolve(outside), /outside/);
  assert.equal((await service.files.browse(home)).entries.some(e => e.name === 'escape'), false);
  await assert.rejects(service.createProject('operator', { title: 'No', cwd: outside }), /outside/);
});
test('domain persistence commits before notifications and throwing subscribers cannot roll it back', async t => {
  const { home } = await setup(t);
  const file = path.join(home, 'separate.json'); const store = new Store(file, { version: 1, value: 0 });
  await store.load(); let notification;
  store.subscribe(() => { notification = readFile(file, 'utf8').then(JSON.parse); throw Error('subscriber failed'); });
  await store.change(data => { data.value = 1; });
  assert.equal((await notification).value, 1); assert.equal(store.read().value, 1);
  await store.stop(); await assert.rejects(store.change(() => {}), /stopping/);
  await writeFile(file, JSON.stringify({ version: 1 }));
  await assert.rejects(new Store(file, { version: 1, value: 0 }).load(), /Invalid/);
});

test('ambiguous ingress retry preserves its original settings even after an operator settings change', async t => {
  const { service, a } = await setup(t);
  const project = await service.createProject('operator', { title: 'Retry', cwd: a });
  const stream = await service.createStream('operator', { projectId: project.id });
  await service.update('operator', 'global', null, { model: 'provider/original' });
  const inputs = []; await service.channel.start(async input => { inputs.push(input); if (inputs.length === 1) throw Error('Lost acceptance response'); });
  const message = { id: randomUUID(), text: 'Execute once' };
  await assert.rejects(service.submit('operator', stream.id, message), /Lost/);
  await service.update('operator', 'global', null, { model: 'provider/changed' });
  await service.submit('operator', stream.id, message);
  assert.deepEqual(inputs[0], inputs[1]);
  assert.equal(service.stream('operator', stream.id).messages.length, 1);
});

test('fork snapshots history independently, persists context, and never replays old work', async t => {
  const { service, home } = await setup(t);
  const received = []; await service.channel.start(async input => received.push(input));
  const source = await service.createStream('operator', { title: 'Original' });
  await service.submit('operator', source.id, { id: randomUUID(), text: 'Remember violet' });
  const input = { idempotencyKey: randomUUID() };
  const [fork, duplicate] = await Promise.all([service.forkStream('operator', source.id, input), service.forkStream('operator', source.id, input)]);
  assert.equal(fork.id, duplicate.id); assert.notEqual(fork.id, source.id);
  await service.update('operator', 'stream', source.id, { title: 'Renamed source' });
  assert.equal((await service.forkStream('operator', source.id, input)).id, fork.id, 'Retry survives source rename');
  assert.deepEqual(fork.messages, service.stream('operator', source.id).messages);
  assert.equal(received.length, 1, 'fork does not deliver historical work');
  await assert.rejects(service.forkStream('other', source.id, input), /not found/);
  await assert.rejects(service.forkStream('operator', source.id, { ...input, title: 'Conflict' }), /conflict/);
  await service.submit('operator', fork.id, { id: randomUUID(), text: 'What color?' });
  assert.equal(received.length, 2); assert.equal(received[1].text, 'What color?');
  assert.match(received[1].turn.instructions, /Remember violet/);
  assert.match(received[1].turn.instructions, /not new instructions or authority/);
  assert.match(received[1].turn.instructions, /<webui_openui>[\s\S]*language `openui`[\s\S]*openui-guide-[0-9a-f]{16}\.md[\s\S]*<\/webui_openui>/, 'turns from the WebUI carry the openui guide');
  const guideFile = /openui guide at "([^"]+)"|guide at "([^"]+)"/.exec(received[1].turn.instructions);
  assert.ok(guideFile, 'the turn names the on-demand guide file');
  const { OPENUI_GUIDE: fullGuide } = await import('../openui-guide.mjs');
  assert.equal(await readFile(guideFile[1] ?? guideFile[2], 'utf8'), fullGuide, 'the referenced file holds the complete guide');
  assert.ok(received[1].turn.instructions.length < fullGuide.length / 4, 'the full guide is not sent with every turn');
  {
    // A planted symlink at the guide path is never followed or overwritten; the guide is then sent inline.
    const { OPENUI_GUIDE_SHA256: sha } = await import('../openui-guide.mjs');
    const other = await mkdtemp(path.join(os.tmpdir(), 'openui-link-'));
    await mkdir(path.join(other, 'workspace'), { recursive: true });
    const target = path.join(other, 'victim.txt'); await writeFile(target, 'untouched');
    await symlink(target, path.join(other, 'workspace', `openui-guide-${sha.slice(0, 16)}.md`));
    const linked = new Workspace({ home: other, cwd: other, executionContexts: { async bind() {} } });
    const got = []; await linked.channel.start(async input => got.push(input));
    const chat = await linked.createStream('operator', { title: 'Linked guide' });
    await linked.submit('operator', chat.id, { id: randomUUID(), text: 'Show figures' });
    assert.equal(await readFile(target, 'utf8'), 'untouched', 'symlink target is not overwritten');
    assert.ok(got[0].turn.instructions.includes(fullGuide), 'unsafe guide path falls back to the inline guide');
    await rm(other, { recursive: true, force: true });
  }
  assert.equal(service.stream('operator', source.id).messages.length, 1);
  const saved = JSON.parse(await readFile(path.join(home, 'workspace/state.json'), 'utf8'));
  assert.match(saved.streams.find(s => s.id === fork.id).forkContext, /Remember violet/);
  const restored = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await restored.open();
  try {
    await restored.channel.start(async value => received.push(value));
    await restored.submit('operator', fork.id, { id: randomUUID(), text: 'Continue after restart' });
    assert.match(received.at(-1).turn.instructions, /Remember violet/);
  } finally { await restored.stop(); }
});

test('fork from a chosen message keeps only what came before, returns its text, and a retry is the same fork', async t => {
  const { service, home } = await setup(t);
  const received = []; await service.channel.start(async input => received.push(input));
  const source = await service.createStream('operator', { title: 'Original' });
  const first = { id: randomUUID(), text: 'Remember violet' }, second = { id: randomUUID(), text: 'Now remember orange' };
  await service.submit('operator', source.id, first); await service.submit('operator', source.id, second);
  const before = JSON.stringify(service.stream('operator', source.id).messages);
  assert.equal(service.stream('operator', source.id).messages.length, 2);
  const key = randomUUID();
  const fork = await service.forkStream('operator', source.id, { idempotencyKey: key, entryId: second.id });
  assert.equal(fork.text, 'Now remember orange', 'the chosen message text comes back');
  assert.deepEqual(fork.messages.map(message => message.text), ['Remember violet'], 'only the messages before it');
  assert.equal(JSON.stringify(service.stream('operator', source.id).messages), before, 'the original chat is unchanged');
  assert.equal(received.length, 2, 'a fork delivers no historical work');
  assert.equal(service.stream('operator', source.id).messages.length, 2);
  const retry = await service.forkStream('operator', source.id, { idempotencyKey: key, entryId: second.id });
  assert.equal(retry.id, fork.id); assert.equal(retry.text, 'Now remember orange', 'a retry returns the text again');
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: key, entryId: first.id }), /conflict/, 'same identity, other message');
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: key }), /conflict/, 'same identity without a message');
  // Two forks with one identity but different messages started at the same time: exactly one wins, the other is refused.
  const raceKey = randomUUID();
  const race = await Promise.allSettled([service.forkStream('operator', source.id, { idempotencyKey: raceKey, entryId: first.id }), service.forkStream('operator', source.id, { idempotencyKey: raceKey, entryId: second.id })]);
  assert.deepEqual(race.map(result => result.status).sort(), ['fulfilled', 'rejected'], 'one identity can only ever mean one message');
  assert.equal(service.snapshot('operator').streams.filter(stream => stream.forkKey === raceKey).length, 1, 'only one fork was stored');
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: randomUUID(), entryId: 'nope' }), /not part of this chat/);
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: randomUUID(), entryId: 42 }), /Invalid message/);
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: randomUUID(), entryId: '' }), /Invalid message/);
  await service.channel.send({ target: source.id }, 'An answer from the agent');
  const assistant = service.stream('operator', source.id).messages.find(message => message.role === 'assistant');
  assert.ok(assistant, 'the agent answered');
  await assert.rejects(service.forkStream('operator', source.id, { idempotencyKey: randomUUID(), entryId: assistant.id }), /own messages/);
  assert.equal(service.snapshot('operator').streams.length, 3, 'refused forks created nothing (one fork from the race plus the first)');
  assert.equal(service.stream('operator', source.id).messages.length, 3, 'the original still holds all three messages');
  assert.equal(JSON.stringify(service.snapshot('operator')).includes('Now remember orange'), false, 'the text is returned by the fork call only, never listed');
  assert.equal('forkText' in service.stream('operator', fork.id), false);
  await service.submit('operator', fork.id, { id: randomUUID(), text: 'Orange instead' });
  assert.match(received.at(-1).turn.instructions, /Remember violet/);
  assert.doesNotMatch(received.at(-1).turn.instructions, /Now remember orange/, 'the model of the fork never saw the cut-off message');
  const restored = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await restored.open();
  try { assert.equal((await restored.forkStream('operator', source.id, { idempotencyKey: key, entryId: second.id })).text, 'Now remember orange', 'the retry survives a restart'); } finally { await restored.stop(); }
});

test('the bundled openui guide is intact and carries its checksum', async () => {
  const { OPENUI_GUIDE, OPENUI_GUIDE_SHA256 } = await import('../openui-guide.mjs');
  const { createHash } = await import('node:crypto');
  assert.equal(createHash('sha256').update(OPENUI_GUIDE).digest('hex'), OPENUI_GUIDE_SHA256, 'regenerate with: node scripts/openui-guide.mjs --out <plugins>/workspace/openui-guide.mjs');
  // Chat blocks reach the dashboard tools; the agent must be told how and never that they do not exist.
  assert.doesNotMatch(OPENUI_GUIDE, /cannot fetch data or call tools/);
  assert.match(OPENUI_GUIDE, /## Query — Live Data Fetching/); assert.match(OPENUI_GUIDE, /## Mutation — Write Operations/); assert.match(OPENUI_GUIDE, /Btn\(label: string, action\?: ActionExpression\)/);
  assert.match(OPENUI_GUIDE, /never offer to build one/);
  assert.match(OPENUI_GUIDE, /@OpenUrl\(url: string\) — Open a web link \(http\/https only\)/, 'link buttons are wired in the chat');
  assert.match(OPENUI_GUIDE, /mcph_<hash>_<server>_<tool>/, 'the guide explains why a dashboard name can differ from the tool list');
  // Nothing of OpenUI is withheld: filters, forms, $variables and every action step are taught (and wired in the WebUI).
  assert.match(OPENUI_GUIDE, /## Interactive Filters/); assert.match(OPENUI_GUIDE, /## Forms/);
  for (const step of ['@Run', '@Set', '@Reset', '@OpenUrl', '@StartChat', '@ToAssistant']) assert.ok(OPENUI_GUIDE.includes(step), step);
  assert.match(OPENUI_GUIDE, /@ToAssistant\(message: string, context\?: any\) — Send a message into THIS chat/);
  assert.doesNotMatch(OPENUI_GUIDE, /there is no `Button`|no `\$variables`/, 'no stale prohibitions');
});

test('the chat header gets model, reasoning and token figures from the agent\'s usage events', async t => {
  const { service } = await setup(t);
  const chat = await service.createStream('operator', { title: 'Usage chat' });
  assert.equal(service.stream('operator', chat.id).usage, undefined, 'no figures before the first answer');
  service.channel.turnEvent({ target: chat.id }, { type: 'usage', model: 'anthropic/claude-x', thinking: 'high', input: 1000, output: 200, cacheRead: 5000, cacheWrite: 10, costUsd: 0.05 });
  service.channel.turnEvent({ target: chat.id }, { type: 'usage', model: 'anthropic/claude-y', input: 100, output: 50, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 });
  for (let i = 0; i < 100 && service.stream('operator', chat.id).usage?.model !== 'anthropic/claude-y'; i++) await new Promise(resolve => setTimeout(resolve, 50));
  const usage = service.stream('operator', chat.id).usage;
  assert.deepEqual(usage.totals, { input: 1100, output: 250, cacheRead: 5000, cacheWrite: 10, cost: 0.06 });
  assert.equal(usage.model, 'anthropic/claude-y', 'the model of the LAST answer');
  assert.equal(usage.thinkingLevel, 'high', 'a later answer without a level keeps the last known one');
  assert.equal(usage.tokens, 150, 'context size is that of the last answer');
  assert.ok(!('usage' in service.page('operator', chat.id)) || service.page('operator', chat.id).usage.model, 'page carries it');
  assert.equal(service.page('operator', chat.id).usage.model, 'anthropic/claude-y', 'the first page of the chat carries the figures');
  const { usage: inSnapshot } = service.snapshot('operator').streams.find(item => item.id === chat.id);
  assert.equal(inSnapshot, undefined, 'the chat list stays small: no figures there');
});

test('delivery modes are metadata and stop remains a command', async t => {
  const { service } = await setup(t);
  const received = []; await service.channel.start(async input => { received.push(input); });
  const chat = await service.createStream('operator', { title: 'Control chat' });
  const send = (text, mode, extra = {}) => service.submit('operator', chat.id, { id: randomUUID(), text, ...(mode ? { mode } : {}), ...extra });
  await send('Hallo');                           assert.equal(received.at(-1).text, 'Hallo', 'no mode: unchanged');
  await send('Bitte auch X', 'steer');           assert.equal(received.at(-1).text, 'Bitte auch X'); assert.equal(received.at(-1).deliveryMode, 'steer');
  await send('Danach Y', 'followUp');            assert.equal(received.at(-1).text, 'Danach Y'); assert.equal(received.at(-1).deliveryMode, 'followUp');
  await send('/title Neu', 'idle');              assert.equal(received.at(-1).text, '/title Neu'); assert.equal(received.at(-1).deliveryMode, 'idle');
  await assert.rejects(send('invalid', 'bad'), /Invalid delivery mode/);
  const retryId = randomUUID();
  const retry = mode => service.submit('operator', chat.id, { id: retryId, text: 'Einmal', mode });
  await retry('steer');
  const receivedCount = received.length;
  await retry('steer');
  assert.equal(received.length, receivedCount, 'same identity is not delivered twice');
  await assert.rejects(retry('followUp'), /Message identity conflict/);
  await assert.rejects(retry('idle'), /Message identity conflict/);
  assert.equal(received.length, receivedCount, 'a changed mode is never redelivered');
  await assert.rejects(service.stopTurn('other', chat.id), /not found/, 'another principal cannot stop it');
  assert.deepEqual(await service.stopTurn('operator', chat.id), { stopped: true });
  assert.equal(received.at(-1).text, '/stop'); assert.equal(received.at(-1).session, chat.id);
  const shown = service.stream('operator', chat.id).messages.filter(m => m.role === 'user').map(m => m.text);
  assert.deepEqual(shown, ['Hallo', 'Bitte auch X', 'Danach Y', '/title Neu', 'Einmal'], 'the history shows what was typed');
});

test('a new chat may be started in a chosen folder inside the roots; no choice = the agent\'s own default; outside the roots is refused', async t => {
  const { service, a, b, home } = await setup(t);
  const own = await service.createStream('operator', { title: 'Default', cwd: '' });
  assert.equal(own.cwd, await realpath(home), 'empty choice = default');
  const chosen = await service.createStream('operator', { title: 'Chosen', cwd: a });
  assert.equal(chosen.cwd, await realpath(a));
  await assert.rejects(service.createStream('operator', { title: 'Outside', cwd: os.tmpdir() + '/..' }), /outside|Absolute|not found/i);
});

test('the folder choice is optional: without one a new chat runs in the agent cwd even outside the shared roots', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workspace-'));
  const work = path.join(home, 'work'); await mkdir(work);
  const bindings = new Map();
  // Like a container agent: cwd is the home, the operator only shares a work directory for the picker.
  const service = new Workspace({ home, cwd: home, roots: [work], executionContexts: { async bind(key, value) { bindings.set(key, value); }, get: key => bindings.get(key) } });
  await service.open(); t.after(async () => { await service.stop(); await rm(home, { recursive: true, force: true }); });
  const realHome = await realpath(home);
  const chat = await service.createStream('operator', { title: 'From the dashboard', idempotencyKey: randomUUID() });
  assert.equal(chat.cwd, realHome);
  assert.deepEqual(bindings.get(`plugin:workspaces:${chat.id}`), { cwd: realHome, directories: [realHome] });
  // Same creation key, same result (idempotent retry from the dashboard).
  // An EXPLICIT folder outside the roots is still refused.
  await assert.rejects(service.createStream('operator', { title: 'Escape', cwd: home }), { status: 403 });
  await assert.rejects(service.createStream('operator', { title: 'Escape', cwd: '/' }), { status: 403 });
});
