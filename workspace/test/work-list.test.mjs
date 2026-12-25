import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Workspace } from '../service.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';
import { validateAgentRead } from '../../dashboard-api/workspace-http.mjs';

// The Agents panel of the WebUI also shows what a Hayate agent is doing: the running (or last) turn with its tool calls as steps.
async function chat(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'work-list-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Work' });
  return { workspace, stream, to: { target: stream.id } };
}
test('pending dispatcher questions survive absent worker rows and are private to the operator',async t=>{
 const {workspace,stream}=await chat(t);const id='22222222-1111-4444-8888-222222222222',ref='a'.repeat(64);
 workspace.orders={list:()=>[],answerDispatch:async()=>{},pendingDispatchQuestions:key=>{
   assert.equal(key,'plugin:workspaces:'+stream.id);return [{id,ref,title:'Test',text:'Question?',private:'no'}];}};
 const ask=options=>workspaceRequest(workspace,{shareStandalone:true,projects:{}},'operator','messages',{action:'work',streamId:stream.id},options);
 assert.equal((await ask({inbound:true})).dispatchQuestions,undefined);
 const work=await ask({relay:{}});assert.deepEqual(work.dispatchQuestions,[{dispatchId:id,ref,title:'Test',text:'Question?'}]);
 assert.equal(work.records.length,0);
});
test('bound discussion persists multiple turns, retries once, and only the decision settles',async t=>{
 const {workspace,stream,to}=await chat(t),sent=[],answers=[];
 await workspace.channel.start(async input=>sent.push(input));
 const q={id:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),title:'Git access',text:'Which source?'};
 workspace.orders={pendingDispatchQuestions:()=>[q],dispatchInteraction:async(_key,_id,_ref,text,mode)=>({title:q.title,question:q.text,kind:'clarification',instructions:'private host context',discuss:mode!=='answer'||text.includes('?')}),
 answerDispatch:async(...args)=>{answers.push(args);return {state:'pending'}}};
 const send=(text,mode,messageId)=>workspace.answerDispatch('operator',stream.id,q.id,q.ref,text,{mode,messageId});
 const first='11111111-2222-4444-8888-111111111111';
 for(let n=0;n<2;n++)assert.equal((await send('Why?','answer',first)).state,'discussion');
 assert.equal(sent.length,1);assert.equal(sent[0].dispatchDialog.id,q.id);assert.equal(sent[0].deliveryMode,'idle');
 await workspace.channel.send(to,'Because it is private.');
 const second={id:'11111111-2222-4444-8888-222222222222',text:'> Which source?\n\nWhat about the connector?'};
 await workspace.submit('operator',stream.id,second);await workspace.submit('operator',stream.id,second);
 assert.equal(sent.length,2);assert.equal(answers.length,0);
 const final='11111111-2222-4444-8888-333333333333';
 for(let n=0;n<2;n++)assert.equal((await send('Use our repo','answer',final)).state,'pending');
 assert.equal(answers.length,1);assert.equal(answers[0][1],q.id);
 const history=workspace.page('operator',stream.id).messages;assert.equal(history.length,4);
 assert.match(history[0].text,/Why/);assert.match(history[2].text,/connector/);assert.match(history[3].text,/Use our repo/);
 assert.doesNotMatch(JSON.stringify(history),/private host context/);
 const work=options=>workspaceRequest(workspace,{shareStandalone:true,projects:{}},'operator','messages',{action:'work',streamId:stream.id},options);
 assert.deepEqual((await work({relay:{}})).dispatchReplies,[{dispatchId:q.id,ref:q.ref,messageId:final,at:history[3].at,state:'pending',question:q.text,text:'Use our repo'}]);
 assert.equal((await work({inbound:true})).dispatchReplies,undefined);
 workspace.orders.pendingDispatchQuestions=()=>[];
 assert.equal((await work({relay:{}})).dispatchReplies[0].messageId,final,'the receipt remains once the open question disappears');
 await assert.rejects(send('different','ask',first),/conflict/);
});
test('quoted confirmation uses the original user assent once, never the assistant paraphrase',async t=>{
 const {workspace,stream,to}=await chat(t),answers=[];
 await workspace.channel.start(async()=>{});
 const q={id:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),title:'Defaults',text:'Darf ich testen, oder soll ich mich auf bestehende Agenten beschränken, ohne deren Defaults zu ändern?'};
 workspace.orders={pendingDispatchQuestions:()=>[q],dispatchInteraction:async(_key,_id,_ref,text,mode)=>({title:q.title,question:q.text,kind:'clarification',proposal:'Darf ich testen?',instructions:'private',discuss:mode==='answer'}),answerDispatch:async(...args)=>{answers.push(args);return {state:'applied'}}};
 const first='11111111-2222-4444-8888-111111111111';
 await workspace.answerDispatch('operator',stream.id,q.id,q.ref,'Ja, machen.',{mode:'answer',messageId:first});
 const text='Darf ich testen?';
 await workspace.channel.send(to,text,{finalReply:true,finalReplyInputId:'plugin:workspaces:'+stream.id+':'+first});
 const next={id:'11111111-2222-4444-8888-222222222222',text:'> '+text+'\n\nJA, MEINE ICH!'};
 for(let n=0;n<2;n++)await workspace.submit('operator',stream.id,next);
 assert.equal(answers.length,1);assert.deepEqual(answers[0].slice(1),[q.id,q.ref,'Ja, bitte: testen']);
 assert.doesNotMatch(JSON.stringify(workspace.page('operator',stream.id).messages),/dialogReply/);
});
test('reconcile only the last accepted operator objection for the current reference once',async t=>{
 const {workspace,stream,to}=await chat(t),sent=[];
 const q={id:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),text:'Extra heading?'};
 const body='I did not ask for this!';
 workspace.orders={pendingDispatchQuestions:()=>[q],dispatchInteraction:async()=>({title:'Scope',question:q.text,discuss:true,kind:'clarification',instructions:'private'}),
  answerDispatch:async(...args)=>{sent.push(args);return {state:'applied'}}};
 const send=async(text,id)=>{await workspace.answerDispatch('operator',stream.id,q.id,q.ref,text,{mode:'auto',messageId:id});await workspace.channel.send(to,'Noted')};
 await send(body,'11111111-2222-4444-8888-111111111111');
 const run=()=>workspace.reconcileScopeObjections(text=>text===body);
 q.ref='b'.repeat(64);await run();assert.equal(sent.length,0);
 q.ref='a'.repeat(64);await send('Why?','11111111-2222-4444-8888-222222222222');await run();assert.equal(sent.length,0);
 await send(body,'11111111-2222-4444-8888-333333333333');await run();await run();
 assert.deepEqual(sent,[['plugin:workspaces:'+stream.id,q.id,q.ref,body]]);
});
test('only same-assignment accepted operator turns enter context; startup may review but not approve a discussion',async t=>{
 const {workspace,stream,to}=await chat(t);let history,reviewed=0;
 const q={id:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),text:'Scope?'};
 workspace.orders={pendingDispatchQuestions:()=>[q],dispatchInteraction:async(_k,_id,_ref,_body,_mode,h)=>{history=h;return {title:'Scope',question:q.text,discuss:true,kind:'clarification',instructions:'private'}},answerDispatch:async()=>assert.fail('never approve')};
 for(const [i,id] of ['87654321-1111-2222-3333-444444444444',q.id,q.id].entries()){
  await workspace.answerDispatch('operator',stream.id,id,q.ref,'reply'+i,{mode:'auto',messageId:'11111111-2222-4444-8888-11111111111'+i});await workspace.channel.send(to,'assistant prose');
 }
 assert.deepEqual(history,[{question:q.text,reply:'reply1',state:'discussion'}]);
 workspace.orders.reviewDispatchDiscussion=async(key,id,ref,body)=>{reviewed++;assert.equal(body,'reply2');return true};
 await workspace.reconcileScopeObjections(()=>false);assert.equal(reviewed,1);
});
test('an accepted discussion retries review without redelivery or answering for the user',async t=>{
 const {workspace,stream}=await chat(t);let deliveries=0,reviews=0;
 await workspace.channel.start(async()=>{deliveries++});
 workspace.orders={dispatchInteraction:async()=>({title:'Scope',question:'Where?',discuss:true,kind:'clarification',instructions:'private'}),
  answerDispatch:async()=>assert.fail('never approve'),reviewDispatchDiscussion:async()=>{if(++reviews===1)throw Error('offline');return true}};
 const send=()=>workspace.answerDispatch('operator',stream.id,'12345678-1111-2222-3333-444444444444','a'.repeat(64),'Ja, machen!',{mode:'auto',messageId:'11111111-2222-4444-8888-222222222222'});
 await assert.rejects(send(),/offline/);assert.equal((await send()).state,'pending');assert.equal((await send()).kind,'review');
 assert.equal(deliveries,1);assert.equal(reviews,2);
});
test('worker answers still bind with dispatcher dialogue enabled',async t=>{
 const {workspace,stream,to}=await chat(t),sent=[];
 await workspace.channel.start(async input=>sent.push(input));
 const jobId='11111111-1111-4111-8111-111111111111',questionId='22222222-2222-4222-8222-222222222222';
 const q={id:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),title:'Dispatch',text:'Other question?'};
 workspace.orders={pendingDispatchQuestions:()=>[q],workerQuestions:()=>[{jobId,questionId}],dispatchInteraction:async()=>{throw Error('wrong route')},answerDispatch:async()=>{throw Error('wrong route')}};
 await workspace.channel.send(to,'Which CI run?',{jobQuestion:{jobId,questionId},deliveryId:'dispatch-event:'+jobId});
 await workspace.submit('operator',stream.id,{id:'33333333-3333-4333-8333-333333333333',text:'> Which CI run?\n\nUse the latest run'});
 assert.equal(sent.length,1);assert.equal(sent[0].text,`/jobs answer ${jobId} ${questionId} Use the latest run`);
 q.text='Which CI run?';
 assert.throws(()=>workspace.submit('operator',stream.id,{id:'44444444-4444-4444-8444-444444444444',text:'> Which CI run?\n\nUse the latest run'}),/Ambiguous/);
 assert.equal(sent.length,1);
});
test('an uncertain reply requires explicit confirmation bound to the exact prior message',async t=>{
 const {workspace,stream}=await chat(t);let applied=0;
 workspace.orders={dispatchInteraction:async(_key,_id,_ref,_text,mode)=>({title:'Scope',question:'Which source?',kind:'uncertain',discuss:mode!=='confirm',instructions:'private'}),
 answerDispatch:async()=>{applied++;return {state:'applied'}}};
 const send=(mode,messageId,previous,text='internal')=>workspace.answerDispatch('operator',stream.id,'12345678-1111-2222-3333-444444444444','f'.repeat(64),text,{mode,messageId,previous});
 const a='11111111-2222-4444-8888-111111111111',b='11111111-2222-4444-8888-222222222222';
 await assert.rejects(send('confirm',b,a));assert.equal((await send('answer',a)).state,'discussion');
 const replies=()=>workspace.work('operator',stream.id,{operatorQuestions:true}).dispatchReplies;
 assert.deepEqual(replies().map(r=>[r.messageId,r.state,r.text,r.canConfirm]),[[a,'discussion','internal',true]]);
 await assert.rejects(send('confirm',b,a,'other'));assert.equal(applied,0);
 await send('confirm',b,a);await send('confirm',b,a);assert.equal(applied,1);
 assert.deepEqual(replies().map(r=>[r.messageId,r.state,r.text,r.canConfirm]),[[b,'applied','internal',undefined]]);
});
test('decision answers use the exact operator chat, never a peer or a read',async t=>{
 const {workspace,stream}=await chat(t);const calls=[];
 workspace.orders={answerDispatch:async(...args)=>{calls.push(args);return {state:'pending'}}};
 const input={action:'dispatch-answer',streamId:stream.id,dispatchId:'12345678-1111-2222-3333-444444444444',ref:'a'.repeat(64),text:' Kitsoft übernimmt. '};
 const send=options=>workspaceRequest(workspace,{shareStandalone:true},'operator','messages',input,options);
 assert.throws(()=>validateAgentRead('messages',input));await assert.rejects(send({inbound:true}));await assert.rejects(send({}));
 assert.deepEqual(await send({operatorLocal:true}),{state:'pending'});
 assert.deepEqual(calls,[[`plugin:workspaces:${stream.id}`,input.dispatchId,input.ref,'Kitsoft übernimmt.']]);
});
test('model phases are live and scoped before any tool, without raw deltas',async t=>{
  const {workspace,stream,to}=await chat(t),input={sessionKey:'plugin:workspaces:'+stream.id};
  await workspace.channel.typing(to,true);
  const emit=(role,activity,phase='running')=>workspace.channel.taskActivity(to,{snapshot:{id:'turn-123456789012',role,activity,phase}},input);
  emit('main','awaiting model response');emit('worker','model reasoning active');
  const list=()=>workspace.work('operator',stream.id).records;
  assert.equal(list().find(r=>r.source==='turn').modelPhase,'awaiting');
  assert.equal(list().find(r=>r.source==='worker').modelPhase,'reasoning');
  emit('worker','PRIVATE');assert.doesNotMatch(JSON.stringify(list()),/PRIVATE/);
  // Repeated reads (including a browser reload) observe only the current closed status,
  // never a fabricated or borrowed thinking summary from another worker or step.
  assert.equal(list().find(r=>r.source==='worker').modelPhase,'reasoning');
  emit('worker','tool running','tool');
  assert.equal(list().find(r=>r.source==='worker').modelPhase,'tool');
  emit('worker','model reasoning active');
  assert.equal(list().find(r=>r.source==='worker').modelPhase,'reasoning');
  assert.doesNotMatch(JSON.stringify(list()), /PRIVATE|thinkingSummary|reasoningSummary/);
  emit('worker','turn settled','completed');await saved(workspace);
  assert.equal(list().find(r=>r.source==='worker').modelPhase,undefined);
});
const tool = (phase, name, extra = {}) => ({ type: 'tool', phase, name, ...extra });
// Queue behind the actual durable write, not a 40ms guess that fails on CI disks.
const saved = workspace => workspace.store.change(() => {});

const workerEvent = (id, phase, execution, tool) => ({ type: 'activity', kind: 'progress', snapshot: { id, role: 'worker', phase, execution }, tool });

test('worker details are correlated within one chat, bounded and available after settlement',async t=>{
  const {workspace,stream,to}=await chat(t), parent={sessionKey:'plugin:workspaces:'+stream.id};
  const id='turn-abcdef123456',callId='a12345678901';
  const activity=state=>workspace.channel.taskActivity(to,workerEvent(id,'tool',undefined,{name:'bash',callId,state}),parent);
  const detail=(phase,props,key=parent.sessionKey)=>workspace.channel.workerToolDetail(to,id,tool(phase,'bash',{callId,...props}),key);
  const get=()=>workspace.step('operator',stream.id,'run-'+id,callId);
  activity('started');
  const started = workspace.work('operator',stream.id).records.find(record => record.id === 'run-'+id).tasks[0];
  assert.ok(started.startedAt > 0); assert.equal(started.endedAt, undefined);
  detail('start',{detail:'{"command":"wrong"}'},'plugin:workspaces:elsewhere');assert.equal(get().input,'');
  detail('start',{detail:'{"command":"npm test"}'});assert.equal(get().input,'npm test');
  activity('completed');detail('end',{evidence:'12 passed'+'.'.repeat(2200)});
  const finished = workspace.work('operator',stream.id).records.find(record => record.id === 'run-'+id).tasks[0];
  assert.equal(finished.startedAt, started.startedAt); assert.ok(finished.endedAt >= finished.startedAt);
  const relayed = await workspaceRequest(workspace,{shareStandalone:true,projects:{}},'operator','messages',{action:'work',streamId:stream.id},{relay:{}});
  assert.deepEqual(relayed.records.find(record => record.id === 'run-'+id).tasks[0], finished);
  assert.equal(get().truncated,true);assert.equal(get().output.length,1800);
  assert.doesNotMatch(JSON.stringify(workspace.work('operator',stream.id)),/12 passed/);
  workspace.channel.taskActivity(to,workerEvent(id,'completed'),parent);await saved(workspace);
  assert.equal(get().input,'npm test');assert.match(get().output,/12 passed/);
  assert.deepEqual(workspace.work('operator',stream.id).records.find(record => record.id === 'run-'+id).tasks[0], finished);
  assert.throws(()=>workspace.step('another',stream.id,'run-'+id,callId));
});
test('credentials are not kept in step hints or answers',async t=>{
  const {workspace,stream,to}=await chat(t);await workspace.channel.typing(to,true);
  workspace.channel.turnEvent(to,tool('start','bash',{callId:'private',detail:'{"command":"curl --token sensitive-example"}'}));
  workspace.channel.turnEvent(to,tool('end','bash',{callId:'private',evidence:'sensitive-example'}));
  const step=workspace.step('operator',stream.id,'turn','private');assert.equal(step.protected,true);
  assert.doesNotMatch(JSON.stringify([step,workspace.work('operator',stream.id)]),/sensitive-example/);
});
test('dispatcher workers remain visible independently of main selection and lifetime without posting chat noise', async t => {
  const { workspace, stream, to } = await chat(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => t.mock.timers.reset());
  const parent = { sessionKey: `plugin:workspaces:${stream.id}`, completionAnchor: { language: 'de' } };
  const id = 'turn-111111111111', id2 = 'turn-222222222222', callId = 'aaaaaaaaaaaa';
  workspace.channel.turnEvent(to, { type: 'usage', model: 'p/prior', thinking: 'minimal' });
  await saved(workspace);
  await workspace.channel.typing(to, true);
  assert.equal(workspace.work('operator', stream.id).records[0].model, undefined, 'never borrow a previous run’s model');
  workspace.channel.turnEvent(to, { type: 'execution', selection: { model: 'p/main', thinking: 'high' } });
  workspace.channel.turnEvent(to, tool('start', 'plugin_dispatch', { callId }));
  workspace.channel.taskActivity(to, workerEvent(id, 'tool', { model: 'p/worker-a', thinking: 'off' }, { callId, name: 'read_file', state: 'started' }), parent);
  workspace.channel.taskActivity(to, workerEvent(id2, 'queued', { model: 'q/worker-b', thinking: 'low' }), parent);
  assert.deepEqual(workspace.work('operator', stream.id).records.map(item => [item.source, item.state]), [
    ['turn', 'active'], ['worker', 'active'], ['worker', 'queued'],
  ]);
  workspace.channel.taskActivity(to, workerEvent(id2, 'running', { model: 'q/worker-b', thinking: 'low' }), parent);
  const other = await workspace.createStream('operator', { title: 'Other' });
  workspace.channel.taskActivity({ target: other.id }, workerEvent(id, 'running'), parent);
  assert.equal(workspace.work('operator', other.id).total, 0);
  assert.deepEqual(workspace.work('operator', stream.id).records.map(item => [item.source, item.model, item.reasoning, item.tasks[0]?.label]), [
    ['turn', 'p/main', 'high', 'plugin_dispatch'], ['worker', 'p/worker-a', 'off', 'read_file'], ['worker', 'q/worker-b', 'low', undefined],
  ]);
  await workspace.channel.send(to, 'Delegiert.');
  t.mock.timers.tick(12 * 60_000); await saved(workspace);
  assert.equal(workspace.work('operator', stream.id).records.filter(item => item.source === 'worker' && item.state === 'active').length, 2);
  assert.deepEqual(workspace.stream('operator', stream.id).messages.map(item => item.text), ['Delegiert.']);
  workspace.channel.taskActivity(to, workerEvent(id, 'completed', { model: 'p/worker-a', thinking: 'off' }, { callId, name: 'read_file', state: 'completed' }), parent);
  workspace.channel.taskActivity(to, workerEvent(id2, 'cancelled'), parent);
  await saved(workspace);
  const byModel = Object.fromEntries(workspace.work('operator', stream.id).records.map(item => [item.model, item]));
  assert.equal(byModel['p/worker-a'].tasks[0].state, 'completed');
  assert.equal(byModel['p/worker-a'].state, 'returned');
  assert.equal(byModel['q/worker-b'].state, 'interrupted');
  assert.equal(byModel['p/main'].reasoning, 'high');
  assert.equal(workspace.step('operator', stream.id, `run-${id}`, callId).label, 'read_file');
  t.mock.timers.tick(120_000); await saved(workspace);
  assert.deepEqual(workspace.stream('operator', stream.id).messages.map(item => item.text), ['Delegiert.']);
});

test('dispatcher and worker have a shared dispatch identity and distinct lifecycle records', async t => {
  const { workspace, stream, to } = await chat(t);
  const input = { sessionKey: `plugin:workspaces:${stream.id}` };
  const dispatchId = 'c0ffee00-1111-2222-3333-444444444444';
  const activity = (id, role, phase) => workspace.channel.taskActivity(to, { snapshot: { id, role, phase, parent: dispatchId } }, input);
  await workspace.channel.typing(to, true);
  activity('turn-111111111111', 'dispatcher-classifier', 'running');
  assert.deepEqual(workspace.work('operator', stream.id).records.map(({ source, state }) => [source, state]), [['turn', 'active'], ['router', 'active']]);
  activity('turn-111111111111', 'dispatcher-classifier', 'completed');
  activity('turn-222222222222', 'worker', 'running');
  await saved(workspace);
  const runs = workspace.work('operator', stream.id).records;
  assert.deepEqual(runs.slice(0, 3).map(({ source, state, dispatchId: id }) => [source, state, id]), [
    ['turn', 'active', undefined], ['worker', 'active', dispatchId], ['router', 'returned', dispatchId],
  ]);
  await workspace.channel.send(to, 'Main settled');
  await saved(workspace);
  assert.ok(workspace.work('operator', stream.id).records.some(run => run.source === 'worker' && run.state === 'active'));
});

test('dispatcher sub-task runs carry their complexity role and step for the checklist', async t => {
  const { workspace, stream, to } = await chat(t);
  const input = { sessionKey: `plugin:workspaces:${stream.id}` };
  const dispatchId = 'c0ffee00-1111-2222-3333-444444444444';
  const activity = (id, phase, dispatchStep) => workspace.channel.taskActivity(to, { snapshot: { id, role: 'worker', phase, parent: dispatchId, execution: { model: 'anthropic/claude-haiku-5-5' }, dispatchStep } }, input);
  await workspace.channel.typing(to, true);
  activity('turn-333333333333', 'running', { id: 0, role: 'simple' });
  activity('turn-444444444444', 'running', { id: 1, role: 'root' });
  const records = workspace.work('operator', stream.id).records.filter(run => run.source === 'worker');
  const step = records.find(run => run.id === 'run-turn-333333333333'), bad = records.find(run => run.id === 'run-turn-444444444444');
  assert.equal(step.role, 'simple'); assert.equal(step.step, 0); assert.equal(step.model, 'anthropic/claude-haiku-5-5');
  assert.equal(bad.role, undefined); assert.equal(bad.step, undefined);
  activity('turn-333333333333', 'completed', { id: 0, role: 'simple' });
  await saved(workspace);
  const done = workspace.work('operator', stream.id).records.find(run => run.id === 'run-turn-333333333333');
  assert.equal(done.state, 'returned'); assert.equal(done.role, 'simple'); assert.equal(done.step, 0);
});

test('dispatcher runs carry what each sub-task does and the whole plan travels once per dispatch', async t => {
  const { workspace, stream, to } = await chat(t);
  const input = { sessionKey: `plugin:workspaces:${stream.id}` };
  const dispatchId = 'c0ffee00-1111-2222-3333-555555555555';
  const plan = { title: 'Analysiere die Repos', mode: 'sequential', steps: [
    { id: 0, index: 0, role: 'simple', title: 'Read\n the core repo', state: 'done' },
    { id: 1, index: 1, role: 'high', title: 'Find the root cause', state: 'running' },
    { id: 2, index: 2, role: 'medium', title: 'Fix it', state: 'pending' },
    { id: 3, index: 3, role: 'root', title: 'bad', state: 'pending' }] };
  const activity = (id, phase, dispatchStep, dispatchPlan) => workspace.channel.taskActivity(to, { snapshot: { id, role: 'worker', phase, parent: dispatchId, dispatchStep, dispatchPlan } }, input);
  await workspace.channel.typing(to, true);
  activity('turn-555555555555', 'completed', undefined);
  activity('turn-555555555555', 'running', { id: 0, role: 'simple', index: 0, of: 3, title: 'Read the core repo' }, plan);
  activity('turn-555555555555', 'completed', { id: 0, role: 'simple', index: 0, of: 3, title: 'Read the core repo' }, plan);
  await saved(workspace);
  activity('turn-666666666666', 'running', { id: 1, role: 'high', index: 1, of: 3, title: 'Find the\u001b root cause' }, plan);
  workspace.orders={list:()=>[],dispatchViews:()=>({[dispatchId]:{phase:'held',reason:'order_unresolved'}})};
  const held=workspace.work('operator',stream.id).records.find(run=>run.id==='run-turn-666666666666');
  assert.equal(held.state,'pending');
  assert.equal(held.dispatchPlan.steps[1].state,'pending');
  const blocked = {phase:'blocked', automaticResume:false,assessmentStep:2,holdCause:'ownership', stalledTool:'plugin_dispatch_plan_history', lastWorkerReportAt:59, lastMilestoneAt:42, previousReportHistorical:true};
  workspace.orders.dispatchViews = () => ({[dispatchId]:{...blocked, error:'private'}});
  const stalled = workspace.work('operator',stream.id).records.find(run=>run.id==='run-turn-666666666666');
  assert.equal(stalled.state, 'pending');
  assert.deepEqual(stalled.dispatchStatus, blocked);
  assert.equal(stalled.dispatchPlan.steps[1].state,'pending');
  workspace.orders.dispatchViews = () => ({[dispatchId]:{phase:'checking',currentPlan:{...plan,steps:[
    {...plan.steps[0],title:'Verify new evidence',state:'pending'}, {...plan.steps[1],title:'Updated assignment',state:'gap'}]}}});
  const projection=workspace.work('operator',stream.id).records;
  assert.equal(projection.find(r=>r.id==='run-turn-666666666666').stepTitle,'Updated assignment');
  assert.equal(projection.find(r=>r.id==='run-turn-555555555555').stepTitle,'Verify new evidence');
  const live=projection.filter(r=>r.dispatchPlan);
  assert.equal(live.length,1);
  assert.deepEqual(live[0].dispatchPlan.steps.map(s=>[s.title,s.state]),[['Verify new evidence','pending'],['Updated assignment','gap']]);
  workspace.orders=undefined;
  const records = workspace.work('operator', stream.id).records.filter(run => run.dispatchId === dispatchId);
  const running = records.find(run => run.id === 'run-turn-666666666666'), done = records.find(run => run.id === 'run-turn-555555555555');
  assert.equal(running.stepTitle, 'Find the  root cause'.replace(/\s+/g, ' ')); assert.equal(running.stepIndex, 1); assert.equal(running.stepOf, 3);
  assert.equal(done.stepTitle, 'Read the core repo'); assert.equal(done.state, 'returned');
  const withPlan = records.filter(run => run.dispatchPlan);
  assert.equal(withPlan.length, 1, 'the plan travels once per dispatch');
  assert.deepEqual(withPlan[0].dispatchPlan, { title: 'Analysiere die Repos', mode: 'sequential', steps: [
    { id: 0, index: 0, role: 'simple', title: 'Read the core repo', state: 'done' },
    { id: 1, index: 1, role: 'high', title: 'Find the root cause', state: 'running' },
    { id: 2, index: 2, role: 'medium', title: 'Fix it', state: 'pending' }] }, 'invalid steps are dropped, text is clipped and sanitized');
  // The worker of step 1 ends; the plan copy it carried still says running, the record settles it.
  activity('turn-666666666666', 'completed', { id: 1, role: 'high', index: 1, of: 3, title: 'Find the root cause' }, { ...plan, completedEarlier: 4 });
  await saved(workspace);
  workspace.orders = {list:()=>[],dispatchViews(key, ids){
    assert.equal(key,input.sessionKey);assert.deepEqual(ids,[dispatchId]);
    return {[dispatchId]:{phase:'held',causeStep:1,reason:'order_unresolved',unsafe:'not public'}};
  }};
  const latest = workspace.work('operator', stream.id).records.find(run => run.dispatchId === dispatchId && run.dispatchPlan);
  assert.deepEqual(latest.dispatchStatus,{phase:'held',causeStep:1,reason:'order_unresolved'});
  workspace.orders.dispatchViews=()=>({[dispatchId]:{phase:'blocked',automaticResume:false,assessmentStepId:1,assessmentStep:6,acceptedSteps:[0],routingChanged:true,holdCause:'ownership'}});
  const paused=workspace.work('operator',stream.id).records.find(run=>run.dispatchPlan);
  assert.deepEqual(paused.dispatchPlan.steps.map(s=>s.state),['done','gap','pending']);
  assert.equal(paused.dispatchStatus.routingChanged,true);
  assert.throws(()=>workspace.work('other',stream.id));
  workspace.orders=undefined;
  const settled = latest.dispatchPlan;
  assert.deepEqual(settled.steps.map(step => step.state), ['done', 'done', 'pending']);
  assert.equal(settled.completedEarlier, 4, 'archived steps are counted');
  activity('turn-777777777777', 'running', { id: 1, role: 'simple', index: 1, of: 2, title: 'part B', parallel: true });
  assert.equal(workspace.work('operator', stream.id).records.find(run => run.id === 'run-turn-777777777777').parallel, true);
});

test('a running turn is one active record; its tool calls are steps with the right state and a short hint', async t => {
  const { workspace, stream, to } = await chat(t);
  assert.deepEqual(workspace.work('operator', stream.id), { records: [], total: 0 }, 'an idle chat has no work');
  await workspace.submit('operator', stream.id, { id: '11111111-1111-4111-8111-111111111111', text: 'Fix the\n  parser   regression' });
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, tool('start', 'read_file', { callId: 'a', detail: JSON.stringify({ path: '/work/src/parser.ts', offset: 3 }) }));
  workspace.channel.turnEvent(to, tool('end', 'read_file', { callId: 'a' }));
  workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b', detail: JSON.stringify({ command: 'npm test' }) }));
  workspace.channel.turnEvent(to, tool('start', 'edit', { callId: 'c' }));
  workspace.channel.turnEvent(to, tool('end', 'edit', { callId: 'c', error: true }));
  const { records, total } = workspace.work('operator', stream.id), [record] = records;
  assert.equal(total, 1); assert.equal(record.state, 'active'); assert.equal(record.source, 'turn'); assert.equal(record.goal, 'Fix the parser regression');
  assert.deepEqual(record.tasks.map(task => [task.label, task.state]), [['read_file: /work/src/parser.ts', 'completed'], ['bash: npm test', 'running'], ['edit', 'failed']]);
});

test('when the turn ends the record is finished and nothing stays running; the next turn starts a fresh list', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b' }));
  await workspace.channel.send(to, 'done'); await saved(workspace);           // the answer ends the turn
  let [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.state, 'returned'); assert.deepEqual(record.tasks.map(task => task.state), ['completed'], 'a call without an end event is not left spinning');
  await workspace.channel.typing(to, true);
  let records = workspace.work('operator', stream.id).records;
  assert.deepEqual(records.map(item => item.state), ['active', 'returned'], 'the new turn is active, the finished one stays listed below it');
  assert.deepEqual(records[0].tasks, [], 'the next turn starts empty');
  workspace.channel.turnEvent(to, tool('start', 'grep', { callId: 'g' }));
  assert.deepEqual(workspace.work('operator', stream.id).records[0].tasks.map(task => task.label), ['grep']);
  assert.deepEqual(workspace.work('operator', stream.id).records[1].tasks.map(task => task.label), ['bash'], 'the finished run keeps ITS steps');
});

test('a stopped turn (typing off, no answer) leaves no call spinning', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.channel.typing(to, true); workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b' }));
  await workspace.channel.typing(to, false); await saved(workspace);
  const [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.state, 'returned'); assert.deepEqual(record.tasks.map(task => task.state), ['completed']);
});

test('work is bounded and hostile names are ignored', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.channel.typing(to, true);
  for (let i = 0; i < 90; i++) workspace.channel.turnEvent(to, tool('start', 'tool' + i, { callId: 'c' + i, detail: JSON.stringify({ q: 'x'.repeat(500) }) }));
  workspace.channel.turnEvent(to, tool('start', '__proto__', { callId: 'p' }));
  const [record] = workspace.work('operator', stream.id).records;
  assert.ok(record.tasks.length <= 30 && record.hiddenTasks > 0, 'at most 30 steps are sent, the rest is counted');
  assert.ok(record.tasks.every(task => task.label.length <= 300) && !record.tasks.some(task => task.label.includes('__proto__')));
  assert.ok(JSON.stringify(workspace.work('operator', stream.id)).length < 20000);
});

test('the stored list and every hint have their own bounds (not only the cut at sending time)', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.channel.typing(to, true);
  for (let i = 0; i < 200; i++) workspace.channel.turnEvent(to, tool('start', 'tool' + i, { callId: 'c' + i, detail: JSON.stringify({ q: 'y'.repeat(500) }) }));
  const [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.hiddenTasks, 60 - 30, 'only the newest 60 calls are kept, 30 of them are sent');
  assert.equal(record.tasks.at(-1).label, 'tool199: ' + 'y'.repeat(80), 'a hint is at most 80 characters');
  assert.equal(record.tasks[0].label.startsWith('tool170'), true, 'the newest calls are kept');
});

test('the neutral protocol announces work-list-v1 and answers `work` for a chat of this agent only', async t => {
  const { workspace, stream, to } = await chat(t);
  const config = { projects: {}, shareStandalone: true };
  await workspace.channel.typing(to, true); workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b' }));
  assert.ok((await workspaceRequest(workspace, config, 'operator', 'projects', { action: 'resolve', projectId: 'x' })).features.includes('work-list-v1'));
  assert.equal((await workspaceRequest(workspace, config, 'operator', 'messages', { action: 'work', streamId: stream.id })).records[0].state, 'active');
  await assert.rejects(workspaceRequest(workspace, { projects: {} }, 'operator', 'messages', { action: 'work', streamId: stream.id }), /refused/, 'a chat the grant does not cover');
  assert.doesNotThrow(() => validateAgentRead('messages', { action: 'work', streamId: stream.id }));
});

test('an idle chat still lists its LAST run (also after a restart), with the model and reasoning of its last answer', async t => {
  const { workspace, stream, to } = await chat(t);
  assert.deepEqual(workspace.work('operator', stream.id), { records: [], total: 0 }, 'a chat nobody wrote to has no run');
  await workspace.submit('operator', stream.id, { id: '22222222-2222-4222-8222-222222222222', text: 'Summarise the incident' });
  let [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.state, 'returned'); assert.equal(record.goal, 'Summarise the incident'); assert.deepEqual(record.tasks, [], 'no tool call was seen, the run is still listed');
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, { type: 'usage', input: 10, output: 5, model: 'gpt-6.1-sol', thinking: 'high' });
  await saved(workspace);
  workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b', detail: JSON.stringify({ command: 'ls' }) }));
  await workspace.channel.send(to, 'done');
  await saved(workspace);
  [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.model, 'gpt-6.1-sol'); assert.equal(record.reasoning, 'high');
  // The run is in the STORE (not only in memory): it is what a restarted agent lists.
  const stored = workspace.store.read().streams.find(item => item.id === stream.id).runs[0];
  assert.deepEqual(stored.calls.map(call => [call.name, call.state]), [['bash', 'completed']]); assert.equal(stored.stopped, false);
  assert.ok(!JSON.stringify(workspace.snapshot('operator')).includes('"runs"') && !JSON.stringify(workspace.stream('operator', stream.id)).includes('"runs"'), 'neither the stream list nor a read of the stream carries the runs');
});

test('a run the operator stopped is `interrupted`; the next turn is a fresh run', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '33333333-3333-4333-8333-333333333333', text: 'Long job' });
  await workspace.channel.typing(to, true); workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b' }));
  await workspace.stopTurn('operator', stream.id);
  await workspace.channel.typing(to, false);
  await saved(workspace);
  assert.equal(workspace.work('operator', stream.id).records[0].state, 'interrupted');
  assert.equal(workspace.work('operator', stream.id).records[0].tasks[0].state, 'completed', 'nothing spins after a stop');
  await workspace.channel.typing(to, true);
  assert.equal(workspace.work('operator', stream.id).records[0].state, 'active', 'a new turn is running, not interrupted');
  await workspace.channel.send(to, 'ok');
  await saved(workspace);
  assert.equal(workspace.work('operator', stream.id).records[0].state, 'returned', 'and it finished normally');
});

test('the operator\'s orders of the chat appear as records with their todos, next to the turn\'s tool calls', async t => {
  const { workspace, stream } = await chat(t);
  const asked = [];
  workspace.orders = { list: key => { asked.push(key); return key === `plugin:workspaces:${stream.id}` ? [
    { id: 'o1', status: 'open', original: 'Migrate\n the   mail server', at: 5, steps: [{ id: 's1', title: 'Read the config', status: 'done' }, { id: 's2', title: 'Copy mailboxes', status: 'running' }, { id: 's3', title: 'Switch DNS', status: 'waiting' }, { id: 's4', title: 'Maybe later', status: 'omitted' }] },
    { id: 'o2', status: 'done', original: 'No plan here', at: 3, steps: [] },
    { id: 'o3', status: 'done', original: 'Old order', at: 2, steps: [{ id: 'x', title: 'Done step', status: 'done' }] },
  ] : []; } };
  await workspace.submit('operator', stream.id, { id: '44444444-4444-4444-8444-444444444444', text: 'Do it' });
  const { records, total } = workspace.work('operator', stream.id);
  assert.deepEqual(asked, [`plugin:workspaces:${stream.id}`], 'only this chat\'s orders are asked for');
  assert.deepEqual(records.map(record => record.id), ['turn', 'order-o1', 'order-o3'], 'the turn first, then every order that has steps'); assert.equal(total, 3);
  const order = records[1];
  assert.equal(order.state, 'open'); assert.equal(order.goal, 'Migrate the mail server');
  assert.deepEqual(order.tasks.map(task => [task.label, task.state]), [['Read the config', 'completed'], ['Copy mailboxes', 'running'], ['Switch DNS', 'pending'], ['Maybe later', 'completed']]);
  assert.equal(records[2].state, 'returned', 'a closed order is finished');
});

test('background jobs expose scoped questions and history without legacy order controls', async t => {
  const { workspace, stream } = await chat(t);
  workspace.orders = { backgroundJobs: true, list: key => key === `plugin:workspaces:${stream.id}` ? [
    { id: 'job-1', status: 'open', backgroundJob: true, runtime: 'wartet', steps: [], actions: ['start'], questions: [{ id: 'q-1', text: 'Which CI run?', answer: 'do not expose' }, { id: 'bad id', text: 'Invalid' }] },
    { id: 'job-2', status: 'done', backgroundJob: true, steps: [] },
  ] : [] };
  const records = workspace.work('operator', stream.id).records;
  assert.deepEqual(records.map(record => [record.orderId, record.backgroundJob, record.state]), [['job-1', true, 'open'], ['job-2', true, 'returned']]);
  assert.deepEqual(records[0].questions, [{ id: 'q-1', text: 'Which CI run?' }]);
  assert.equal(records[0].actions, undefined);
  const listing = workspace.allOrders('operator').orders;
  assert.equal(listing.length, 1);
  assert.equal(listing[0].streamId, stream.id);
  assert.equal(listing[0].orderId, 'job-1');
  assert.equal(listing[0].backgroundJob, true);
  assert.deepEqual(listing[0].questions, [{ id: 'q-1', text: 'Which CI run?' }]);
});

test('older open orders without a plan remain visible next to bounded closed history', async t => {
  const { workspace, stream } = await chat(t);
  workspace.orders = { list: () => [
    { id: 'old-open', status: 'open', steps: [] },
    ...Array.from({ length: 10 }, (_, i) => ({ id: `closed-${i}`, status: 'done', steps: [{ id: 'step', status: 'done' }] })),
  ] };
  const { records } = workspace.work('operator', stream.id);
  assert.deepEqual(records.filter(record => record.state === 'open').map(record => record.orderId), ['old-open']);
  assert.equal(records.filter(record => record.state === 'returned').length, 5);
});

test('unresolved actions survive on the order record (also next to a run with the same text) without leaking payloads', async t => {
  const { workspace, stream } = await chat(t);
  const action = { turnId: 't1', id: 'a1', name: 'write', state: 'unknown', input: 'SECRET', result: 'SECRET' };
  workspace.orders = { list: () => [{ id: 'o1', status: 'open', original: 'Fix this', at: 5, steps: [{ id: 's1', title: 'Fix', status: 'running' }], unresolvedActions: [action, null, { ...action, state: 'settled' }] }] };
  let records = workspace.work('operator', stream.id).records;
  assert.deepEqual(records[0].unresolvedActions, [{ turnId: 't1', id: 'a1', name: 'write', state: 'unknown' }]);
  await workspace.submit('operator', stream.id, { id: 'abcdabcd-abcd-4abc-8abc-abcdabcdabcd', text: 'Fix this' });
  records = workspace.work('operator', stream.id).records;
  const order = records.find(record => record.kind === 'order');
  assert.deepEqual(order.unresolvedActions, [{ turnId: 't1', id: 'a1', name: 'write', state: 'unknown' }]);
  assert.doesNotMatch(JSON.stringify(records), /SECRET/);
});

test('an order with unresolved actions remains visible without steps or runtime', async t => {
  const { workspace, stream } = await chat(t);
  workspace.orders = { list: () => [
    { id: 'held-order', status: 'open', original: 'Send the report', at: 5, steps: [], unresolvedActions: [{ turnId: 'turn-1', id: 'call-1', name: 'send_message', state: 'unknown' }] },
    { id: 'empty-order', status: 'open', original: 'No work', at: 6, steps: [], unresolvedActions: [] },
  ] };
  const { records, total } = workspace.work('operator', stream.id);
  assert.equal(total, 2);
  assert.equal(records[0].id, 'order-held-order');
  assert.equal(records[1].id, 'order-empty-order');
  assert.deepEqual(records[0].tasks, []);
  assert.equal(records[0].runtime, undefined);
  assert.deepEqual(records[0].unresolvedActions, [{ turnId: 'turn-1', id: 'call-1', name: 'send_message', state: 'unknown' }]);
});

test('without the Core\'s orders view, or when it fails, the list is just the turn', async t => {
  const { workspace, stream } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '55555555-5555-4555-8555-555555555555', text: 'Hi' });
  assert.deepEqual(workspace.work('operator', stream.id).records.map(record => record.id), ['turn']);
  workspace.orders = { list: () => { throw Error('boom'); } };
  assert.deepEqual(workspace.work('operator', stream.id).records.map(record => record.id), ['turn'], 'a failing view never breaks the list');
  workspace.orders = { list: () => Array.from({ length: 20 }, (_, i) => ({ id: 'n' + i, status: 'open', original: 'o', at: i, steps: Array.from({ length: 50 }, (_, j) => ({ id: 's' + j, title: 't', status: 'open' })) })) };
  const records = workspace.work('operator', stream.id).records;
  assert.equal(records.length, 1 + 6, 'at most six orders'); assert.equal(records[1].tasks.length, 30); assert.equal(records[1].hiddenTasks, 20);
});

test('work marks unavailable or omitted dispatch evidence as partial', async t => {
  const { workspace, stream } = await chat(t);
  const ids = Array.from({ length: 65 }, (_, i) => `dispatch-${i}`);
  const setRuns = async count => workspace.store.change(data => {
    data.streams.find(item => item.id === stream.id).runs = ids.slice(0, count).map((dispatchId, i) => ({ id: `r${i}`, dispatchId, calls: [] }));
  });
  const views = (_key, requested) => Object.fromEntries(requested.map(id => [id, { phase: 'executing' }]));
  workspace.orders = { list: () => [{ id: 'one', status: 'open', steps: [], actions: ['start'] }], dispatchViews: views };
  await setRuns(1);
  assert.equal(workspace.work('operator', stream.id).partial, undefined);
  workspace.orders.dispatchViews = () => { throw Error('unavailable'); };
  assert.equal(workspace.work('operator', stream.id).partial, true);
  delete workspace.orders.dispatchViews;
  assert.equal(workspace.work('operator', stream.id).partial, true);
  workspace.orders.dispatchViews = () => ({});
  assert.equal(workspace.work('operator', stream.id).partial, true);
  workspace.orders.dispatchViews = () => ({ [ids[0]]: { phase: 'unknown' } });
  assert.equal(workspace.work('operator', stream.id).partial, true);
  workspace.orders.dispatchViews = views;
  await setRuns(65);
  assert.equal(workspace.work('operator', stream.id).partial, true);
});

test('work marks omitted open orders as partial', async t => {
  const { workspace, stream } = await chat(t);
  workspace.orders = { list: () => Array.from({ length: 7 }, (_, i) => ({ id: `o${i}`, status: 'open', steps: [], actions: ['start'] })) };
  const work = workspace.work('operator', stream.id);
  assert.equal(work.records.length, 6);
  assert.equal(work.partial, true);
  workspace.orders.list = () => [{ id: 'one', status: 'open', steps: [], actions: ['start'] }];
  assert.equal(workspace.work('operator', stream.id).partial, undefined);
});

test('malformed data from the orders view is skipped, never thrown on', async t => {
  const { workspace, stream } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '66666666-6666-4666-8666-666666666666', text: 'Hi' });
  for (const bad of [null, 'text', 42, {}, [null, 7, 'x', { steps: 'no' }, { id: 'a', steps: [null, 5, 'y'] }]]) {
    workspace.orders = { list: () => bad };
    assert.deepEqual(workspace.work('operator', stream.id).records.map(record => record.id), ['turn'], `survives ${JSON.stringify(bad)}`);
  }
  workspace.orders = { list: () => [{ id: 'ok', status: 'open', original: 'Fine', at: 1, steps: [null, { id: 's', title: 'Real step', status: 'running' }] }] };
  assert.deepEqual(workspace.work('operator', stream.id).records[1].tasks.map(task => task.label), ['Real step'], 'good steps of a partly bad order are kept');
});

test('the last run survives a restart: a fresh Workspace on the same store still lists it', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const home = await mkdtemp(path.join(os.tmpdir(), 'work-restart-'));
  const first = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await first.open(); await first.channel.start(async () => {});
  const stream = await first.createStream('operator', { title: 'Work' }), to = { target: stream.id };
  await first.submit('operator', stream.id, { id: '77777777-7777-4777-8777-777777777777', text: 'Build it' });
  await first.channel.typing(to, true);
  first.channel.turnEvent(to, { type: 'usage', input: 1, output: 1, model: 'gpt-6.1-sol', thinking: 'high' });
  await saved(first);
  first.channel.turnEvent(to, { type: 'tool', phase: 'start', name: 'bash', callId: 'b', detail: JSON.stringify({ command: 'make' }) });
  await first.channel.send(to, 'built');
  await saved(first);
  await first.stop();
  const second = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await second.open(); await second.channel.start(async () => {});
  t.after(async () => { await second.stop(); await rm(home, { recursive: true, force: true }); });
  const [record] = second.work('operator', stream.id).records;
  assert.equal(record.state, 'returned'); assert.equal(record.goal, 'Build it'); assert.equal(record.model, 'gpt-6.1-sol'); assert.equal(record.reasoning, 'high');
  assert.deepEqual(record.tasks.map(task => [task.label, task.state]), [['bash: make', 'completed']], 'the tool calls of the last run are still there after the restart');
  assert.ok(record.tasks[0].startedAt > 0); assert.ok(record.tasks[0].endedAt >= record.tasks[0].startedAt);
});

test('the finished runs of a chat are listed newest first, each with ITS task, steps and model; only the newest eight are kept', async t => {
  const { workspace, stream, to } = await chat(t);
  for (let i = 1; i <= 10; i++) {
    await workspace.submit('operator', stream.id, { id: `${String(i).padStart(8, '0')}-8888-4888-8888-888888888888`, text: `Task number ${i}` });
    await workspace.channel.typing(to, true);
    workspace.channel.turnEvent(to, { type: 'usage', input: 1, output: 1, model: `model-${i}`, thinking: i % 2 ? 'high' : 'low' });
    await new Promise(resolve => setTimeout(resolve, 15));
    workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'c' + i, detail: JSON.stringify({ command: `step ${i}` }) }));
    workspace.channel.turnEvent(to, tool('end', 'bash', { callId: 'c' + i }));
    await workspace.channel.send(to, `answer ${i}`); await saved(workspace);
  }
  const { records, total } = workspace.work('operator', stream.id);
  assert.equal(records.length, 8, 'the newest eight finished runs'); assert.equal(total, 8);
  assert.deepEqual(records.map(record => record.goal), Array.from({ length: 8 }, (_, i) => `Task number ${10 - i}`), 'newest first, each with its own task');
  assert.deepEqual(records.map(record => record.tasks[0].label).slice(0, 2), ['bash: step 10', 'bash: step 9'], 'each with its own steps');
  assert.deepEqual([records[0].model, records[0].reasoning, records[1].model, records[1].reasoning], ['model-10', 'low', 'model-9', 'high'], 'each with the model it ran with');
  assert.equal(new Set(records.map(record => record.id)).size, 8, 'every run has its own id');
  assert.ok(records.every(record => record.state === 'returned'));
  assert.ok(JSON.stringify(records).length < 40000, 'the answer stays small');
});

test('a turn that ends twice (answer, then typing off) is kept ONCE', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '99999999-9999-4999-8999-999999999999', text: 'Once' });
  await workspace.channel.typing(to, true); workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b' }));
  await workspace.channel.send(to, 'done'); await workspace.channel.typing(to, false); await saved(workspace);
  assert.equal(workspace.work('operator', stream.id).records.length, 1);
});

test('a finished run with more steps than are kept keeps the NEWEST ones', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '12121212-1212-4212-8212-121212121212', text: 'Long' });
  await workspace.channel.typing(to, true);
  for (let i = 1; i <= 45; i++) { workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'k' + i, detail: JSON.stringify({ command: 'n' + i }) })); workspace.channel.turnEvent(to, tool('end', 'bash', { callId: 'k' + i })); }
  await workspace.channel.send(to, 'done'); await saved(workspace);
  const [record] = workspace.work('operator', stream.id).records;
  assert.equal(record.tasks.length, 30); assert.equal(record.tasks.at(-1).label, 'bash: n45', 'the last step is the newest'); assert.equal(record.tasks[0].label, 'bash: n16');
});

test('open orders show their runtime state and can be started or stopped from the work list (order-control-v1)', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'order-control-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  const delivered = [];
  await workspace.open(); await workspace.channel.start(async input => { delivered.push(input); });
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Orders' });
  workspace.orders = { list: key => key === `plugin:workspaces:${stream.id}` ? [
    // A held order without a plan is still listed: it is the one the operator needs to start.
    { id: 'held-1', status: 'open', original: '???', at: 1, steps: [], runtime: 'angehalten (Rückfrage offen)', actions: ['start'] },
    { id: 'run-2', status: 'open', original: 'Teste es', at: 2, steps: [{ id: 's', title: 'Test', status: 'running' }], runtime: 'läuft', actions: ['stop'] },
    { id: 'x'.repeat(71), status: 'open', original: 'Lang', at: 2.5, steps: [{ id: 'l', title: 'L', status: 'open' }], runtime: 'gestoppt', actions: ['start'] },
    { id: 'done-3', status: 'done', original: 'Alt', at: 3, steps: [{ id: 'x', title: 'Done', status: 'done' }], runtime: 'läuft', actions: ['stop'] },
  ] : [] };
  const records = workspace.work('operator', stream.id).records.filter(record => record.id.startsWith('order-'));
  assert.deepEqual(records.map(record => [record.id, record.runtime, record.orderId, record.actions]), [
    ['order-held-1', 'angehalten (Rückfrage offen)', 'held-1', ['start', 'done']], ['order-run-2', 'läuft', 'run-2', ['stop', 'done']], [`order-${'x'.repeat(70)}`, 'gestoppt', undefined, undefined], ['order-done-3', undefined, undefined, undefined]]);
  delivered.length = 0;
  assert.deepEqual(await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'order', streamId: stream.id, orderId: 'held-1', op: 'start' }), { accepted: true });
  assert.equal(delivered.at(-1).text, '/orders start held-1'); assert.equal(delivered.at(-1).sender, 'operator');
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'held-1', 'stop'), { refused: 'not-applicable' });
  // Finishing an order (`/orders done`) applies to every open order, running or not; a closed one is not offered.
  delivered.length = 0;
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'run-2', 'done'), { accepted: true });
  assert.equal(delivered.at(-1).text, '/orders done run-2'); assert.equal(delivered.at(-1).sender, 'operator');
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'done-3', 'done'), { refused: 'unknown-order' }, 'a closed order cannot be closed again');
  await assert.rejects(workspace.controlOrder('operator', stream.id, 'run-2', 'delete'), /Unknown order action/, 'the service itself accepts only start, stop and done');
  assert.deepEqual(await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'order', streamId: stream.id, orderId: 'held-1', op: 'done' }), { accepted: true });
  assert.equal(delivered.at(-1).text, '/orders done held-1');
  delivered.length = 0; delivered.push({ marker: 'before-refusals' });
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'done-3', 'stop'), { refused: 'unknown-order' }, 'a closed order offers nothing');
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'other-chat', 'start'), { refused: 'unknown-order' });
  await assert.rejects(workspace.controlOrder('operator', stream.id, 'held-1', 'start', { peer: true }), /operator-only/);
  await assert.rejects(workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'order', streamId: stream.id, orderId: 'held-1', op: 'delete' }));
  assert.deepEqual(await workspace.controlOrder('operator', stream.id, 'x'.repeat(70), 'start'), { refused: 'unknown-order' }, 'a shortened id never targets an order');
  assert.equal(delivered.length, 1, 'refusals deliver nothing');
  assert.throws(() => validateAgentRead('messages', { action: 'order', streamId: stream.id, orderId: 'held-1', op: 'start' }), /Read-only/, 'it is a command, never a read');
});

const answer = text => JSON.stringify({ content: [{ type: 'text', text }, { type: 'image', data: 'AAAA' }] });
test('a step answers what it was asked and what it returned: live, after the turn, after a restart; bounded; a gone step is refused', async t => {
  const { workspace, stream, to } = await chat(t);
  const config = { projects: {}, shareStandalone: true }, ask = (runId, callId, id = stream.id) => workspaceRequest(workspace, config, 'operator', 'messages', { action: 'work-step', streamId: id, runId, callId });
  await workspace.submit('operator', stream.id, { id: '33333333-3333-4333-8333-333333333333', text: 'Run the tests' });
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'b', detail: JSON.stringify({ command: 'npm test' }) }));
  workspace.channel.turnEvent(to, tool('start', 'read', { callId: 'r', detail: JSON.stringify({ path: 'a.txt', offset: 3 }) }));
  assert.deepEqual(await ask('turn', 'b'), { id: 'b', label: 'bash: npm test', state: 'running', input: 'npm test', output: '', truncated: false }, 'a running step has no answer yet');
  workspace.channel.turnEvent(to, tool('end', 'bash', { callId: 'b', detail: answer('12 passed\nline two<b>x</b>\u0000\u001b[0m') }));
  workspace.channel.turnEvent(to, tool('end', 'read', { callId: 'r', error: true, detail: answer('x'.repeat(5000)) }));
  // Core's event also carries the plain answer text (`evidence`, a getter that is not listed among the keys): it wins over the shortened JSON summary.
  const long = { type: 'tool', phase: 'start', name: 'grep', callId: 'g' }; workspace.channel.turnEvent(to, long);
  const ended = { type: 'tool', phase: 'end', name: 'grep', callId: 'g', detail: answer('short summary') }; Object.defineProperty(ended, 'evidence', { enumerable: false, get: () => 'the full answer text' });
  workspace.channel.turnEvent(to, ended);
  assert.equal((await ask('turn', 'g')).output, 'the full answer text', 'evidence wins over the summary');
  const bash = await ask('turn', 'b');
  assert.deepEqual([bash.state, bash.output, bash.truncated], ['completed', '12 passed\nline two<b>x</b>[0m', false], 'the text of the answer, control characters out, the image block left out');
  const read = await ask('turn', 'r');
  assert.deepEqual([read.state, read.output.length, read.truncated, read.input], ['failed', 1800, true, '{"path":"a.txt","offset":3}'], 'bounded and marked; several arguments stay as they are');
  await assert.rejects(ask('turn', 'nope'), /refused/); await assert.rejects(ask('run-zzz', 'b'), /refused/); await assert.rejects(ask('turn', 'b', 'not-a-stream'), /not found|refused/);
  for (const bad of [{ runId: 5, callId: 'b' }, { runId: 'turn', callId: 5 }, { runId: 'turn', callId: 'c'.repeat(81) }, { runId: 'r'.repeat(61), callId: 'b' }, { runId: 'turn' }]) await assert.rejects(workspaceRequest(workspace, config, 'operator', 'messages', { action: 'work-step', streamId: stream.id, ...bad }), /refused/, JSON.stringify(bad).slice(0, 40));
  await assert.rejects(workspaceRequest(workspace, { projects: {} }, 'operator', 'messages', { action: 'work-step', streamId: stream.id, runId: 'turn', callId: 'b' }), /refused/, 'a chat the grant does not cover');
  assert.ok((await workspaceRequest(workspace, config, 'operator', 'projects', { action: 'resolve', projectId: 'x' })).features.includes('work-step-v1'));
  assert.doesNotThrow(() => validateAgentRead('messages', { action: 'work-step', streamId: stream.id, runId: 'turn', callId: 'b' }));
  await workspace.channel.typing(to, false); await saved(workspace);
  const finished = workspace.work('operator', stream.id).records.find(record => record.id.startsWith('run-')).id;
  assert.equal((await ask(finished, 'b')).output.startsWith('12 passed'), true, 'the finished run keeps the answers');
  await assert.rejects(ask('turn', 'b'), /refused/, 'the running turn is gone');
  // Only the newest runs keep their text; an old one still lists its steps.
  for (let n = 0; n < 4; n++) { await workspace.submit('operator', stream.id, { id: `4444444${n}-4444-4444-8444-444444444444`, text: 'again ' + n }); await workspace.channel.typing(to, true); workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'n' + n, detail: JSON.stringify({ command: 'echo ' + n }) })); workspace.channel.turnEvent(to, tool('end', 'bash', { callId: 'n' + n, detail: answer('out' + n) })); await workspace.channel.typing(to, false); await saved(workspace); }
  const ids = workspace.work('operator', stream.id).records.filter(record => record.id.startsWith('run-')).map(record => record.id);
  assert.equal(ids.length, 5);
  assert.equal((await ask(ids[0], 'n3')).output, 'out3', 'the newest run');
  const oldest = ids.at(-1); assert.equal((await ask(oldest, 'b')).output, '', 'the oldest run lists the step but no longer holds its text');
});

test('each layer checks the step request on its own: the service and the protocol', async t => {
  const { workspace, stream } = await chat(t);
  for (const [runId, callId] of [[5, 'b'], ['turn', 5], ['turn', 'c'.repeat(81)], ['turn', ''], ['run-' + 'x'.repeat(70), 'b'], ['other', 'b']]) assert.equal(workspace.step('operator', stream.id, runId, callId), undefined, JSON.stringify([runId, callId]).slice(0, 40));
  // The protocol alone (a workspace that would answer anything): malformed ids never reach it.
  const reached = []; const open = new Proxy(workspace, { get: (target, key) => key === 'step' ? (...args) => { reached.push(args); return { id: 'x' }; } : typeof target[key] === 'function' ? target[key].bind(target) : target[key] });
  const config = { projects: {}, shareStandalone: true }, ask = input => workspaceRequest(open, config, 'operator', 'messages', { action: 'work-step', streamId: stream.id, ...input });
  assert.deepEqual(await ask({ runId: 'turn', callId: 'b' }), { id: 'x' });
  for (const bad of [{ runId: 'r'.repeat(61), callId: 'b' }, { runId: 'turn', callId: 'c'.repeat(81) }, { runId: ['turn'], callId: 'b' }, { runId: 'turn', callId: ['b'] }]) await assert.rejects(ask(bad), /refused/, JSON.stringify(bad).slice(0, 30));
  assert.equal(reached.length, 1, 'only the well-formed request reached the workspace');
});

test('silent turns (NO_REPLY) leave no preview, and a finished preview never carries into the next turn', async t => {
  const { workspace, stream, to } = await chat(t);
  const text = () => workspace.stream('operator', stream.id).activity?.text ?? null;
  for (let i = 0; i < 3; i++) {
    await workspace.channel.typing(to, true);
    workspace.channel.turnEvent(to, { type: 'text', delta: 'NO_REPLY' });
    await workspace.channel.typing(to, false);
  }
  assert.equal(text(), null, 'silent turns leave nothing behind');
  // Live: one turn that streams several silent tokens (several model messages) is still silent.
  await workspace.channel.typing(to, true);
  for (let i = 0; i < 4; i++) workspace.channel.turnEvent(to, { type: 'text', delta: 'NO_REPLY' });
  await workspace.channel.typing(to, false);
  assert.equal(text(), null, 'a turn of only silent tokens leaves nothing behind');
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, { type: 'text', delta: 'first answer' });
  await workspace.channel.typing(to, false);
  assert.equal(text(), 'first answer', 'a finished turn keeps its preview until the answer is delivered');
  await workspace.channel.typing(to, true);
  workspace.channel.turnEvent(to, { type: 'text', delta: 'second' });
  assert.equal(text(), 'second', 'the next turn starts with an empty preview');
});

test('orders of ALL chats: open ones only, with their chat, newest first (orders-list-v1)', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'orders-all-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const one = await workspace.createStream('operator', { title: 'First chat' }), two = await workspace.createStream('operator', { title: 'Second chat' }), gone = await workspace.createStream('operator', { title: 'Removed chat' });
  const orders = { [one.id]: [{ id: 'a-1', status: 'open', original: 'Older order', at: 1, steps: [], runtime: 'läuft', actions: ['stop'] }, { id: 'a-2', status: 'done', original: 'Finished', at: 9, steps: [{ id: 's', title: 'x', status: 'done' }] }],
    [two.id]: [{ id: 'b-1', status: 'open', original: 'Newer order', at: 5, steps: [], runtime: 'gestoppt', actions: ['start'] }], [gone.id]: [{ id: 'c-1', status: 'open', original: 'Hidden', at: 7, steps: [], runtime: 'läuft', actions: ['stop'] }] };
  workspace.orders = { list: key => orders[key.replace('plugin:workspaces:', '')] ?? [] };
  await workspace.update('operator', 'stream', gone.id, { deleted: true });
  const foreign = await workspace.createStream('alice', { title: 'Alice chat' }); orders[foreign.id] = [{ id: 'z-1', status: 'open', original: 'Not yours', at: 99, steps: [], runtime: 'läuft', actions: ['stop'] }];
  const all = workspace.allOrders('operator');
  assert.ok(all.orders.every(item => item.orderId !== 'z-1'), 'another user\'s orders are never listed');
  assert.ok(all.orders.every(item => item.streamId !== gone.id), 'a removed chat\'s orders are not listed');
  assert.deepEqual(all.orders.map(item => [item.orderId, item.streamTitle, item.actions]), [['b-1', 'Second chat', ['start', 'done']], ['a-1', 'First chat', ['stop', 'done']]], 'open orders only, newest first, with their chat');
  assert.ok(all.orders.every(item => item.orderId !== 'a-2'), 'a finished order is not listed');
  assert.ok(!JSON.stringify(all).includes('"owner"'), 'no internal field');
  const viaProtocol = await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'orders' });
  assert.ok(Array.isArray(viaProtocol.orders), 'the protocol serves it');
  assert.doesNotThrow(() => validateAgentRead('streams', { action: 'orders' }), 'it is a read');
});

test('runs and orders are separate kinds; a run names its order by ID and keeps its OWN state, never the state of a same-text order', async t => {
  const { workspace, stream, to } = await chat(t);
  await workspace.submit('operator', stream.id, { id: '13131313-1313-4313-8313-131313131313', text: '??? VIELLEICHT   machst du das  doch' });
  await workspace.channel.typing(to, true);
  // The Core says this turn works on the OLDER order o-other (a continuation), although its text equals o-same.
  workspace.channel.turnEvent(to, tool('start', 'bash', { callId: 'c1', detail: JSON.stringify({ command: 'ls' }) }), { taskRef: { id: 'o-other', generation: 1 } });
  workspace.orders = { list: key => key === `plugin:workspaces:${stream.id}` ? [
    { id: 'o-same', status: 'open', original: '??? vielleicht machst du das DOCH', at: 5, steps: [{ id: 'p1', title: 'Plan step', status: 'running' }], runtime: 'läuft', actions: ['stop'] },
    { id: 'o-other', status: 'open', original: 'Unlocked.', at: 4, steps: [], runtime: 'angehalten', actions: ['start'] },
  ] : [] };
  const { records, total } = workspace.work('operator', stream.id);
  assert.equal(total, records.length);
  const runs = records.filter(record => record.kind === 'run'), orders = records.filter(record => record.kind === 'order');
  assert.equal(runs.length, 1); assert.deepEqual(orders.map(order => order.orderId).sort(), ['o-other', 'o-same'], 'every order is its own record');
  const [run] = runs;
  assert.equal(run.state, 'active', 'the run shows its own state'); assert.equal(run.order, 'o-other', 'linked by the Core task ID, not by text');
  assert.equal(run.runtime, undefined, 'no order runtime leaks into the run'); assert.equal(run.orderId, undefined, 'the run carries no order controls');
  assert.deepEqual(run.tasks.map(task => task.id), ['c1'], 'only its own tool calls');
  const same = orders.find(order => order.orderId === 'o-same');
  assert.deepEqual(same.tasks.map(task => task.id), ['p1']); assert.equal(same.runtime, 'läuft');
  // The link survives the end of the turn in the stored run.
  await workspace.channel.send(to, 'done'); await saved(workspace);
  const stored = workspace.work('operator', stream.id).records.find(record => record.kind === 'run');
  assert.equal(stored.state, 'returned'); assert.equal(stored.order, 'o-other');
});

test('two orders with the same text stay two orders; runs link only by their stored order ID', async t => {
  const { workspace, stream } = await chat(t);
  // Two finished runs of the same request text, and two orders with that text.
  await workspace.store.change(data => { const target = data.streams.find(item => item.id === stream.id); target.runs = [
    { id: 'r-old', goal: 'Mail it', at: 1, orderId: 'a', calls: [{ id: 'k1', name: 'bash', state: 'completed' }] }, { id: 'r-new', goal: 'Mail it', at: 2, orderId: 'b', calls: [{ id: 'k2', name: 'bash', state: 'completed' }] },
    { id: 'r-bad', goal: 'Mail it', at: 0, orderId: '<script>', calls: [] }]; });
  workspace.orders = { list: key => key === `plugin:workspaces:${stream.id}` ? [
    { id: 'a', status: 'open', original: 'Mail it', at: 3, steps: [], runtime: 'läuft', actions: ['stop'] },
    { id: 'b', status: 'open', original: 'Mail it', at: 4, steps: [], runtime: 'gestoppt', actions: ['start'] },
  ] : [] };
  const { records } = workspace.work('operator', stream.id);
  const orders = records.filter(record => record.kind === 'order'), runs = records.filter(record => record.kind === 'run');
  assert.deepEqual(orders.map(record => record.orderId).sort(), ['a', 'b'], 'both orders are shown, separately');
  assert.deepEqual(Object.fromEntries(runs.map(run => [run.id, run.order ?? null])), { 'run-r-old': 'a', 'run-r-new': 'b', 'run-r-bad': null }, 'each run names exactly its own order; a hostile ID is dropped');
  assert.ok(runs.every(run => run.state === 'returned' && run.runtime === undefined), 'runs keep their own state');
  assert.equal(records.length, 5);
});

test('schedule of a chat (cron-list-v1): only what the host lists for THIS chat, re-cut and bounded, read-only', async t => {
  const { workspace, stream } = await chat(t);
  const other = await workspace.createStream('operator', { title: 'Other' });
  assert.deepEqual(workspace.schedule('operator', stream.id), { jobs: [] }, 'no host cron: empty, not an error');
  const asked = [];
  workspace.cron = { list: key => { asked.push(key); return key.endsWith(stream.id) ? [
    null, { schedule: 'no name' }, 'text', { name: 'recheck', schedule: '0 8 * * *', scope: 'chat', enabled: true, running: false, next: '2026-12-03T08:00:00Z', prompt: 'Check\n   the   build', secret: 'x', owner: 'y' },
    { name: 'backup', schedule: '@daily', scope: 'weird', enabled: false, running: true, script: 'backup.sh' },
    ...Array.from({ length: 80 }, (_, i) => ({ name: `j${i}`, schedule: '* * * * *', scope: 'agent', enabled: true, running: false }))] : [{ name: 'other chat job', schedule: '* * * * *', scope: 'chat', enabled: true, running: false }]; } };
  const own = workspace.schedule('operator', stream.id);
  assert.deepEqual(asked, [`plugin:workspaces:${stream.id}`], 'the host is asked for this chat only');
  assert.equal(own.jobs.length, 50, 'bounded'); assert.equal(own.jobs[0].name, 'recheck', 'entries without a name are dropped');
  assert.deepEqual(own.jobs[0], { name: 'recheck', schedule: '0 8 * * *', scope: 'chat', enabled: true, running: false, next: '2026-12-03T08:00:00Z', prompt: 'Check the build' }, 'fields re-cut: whitespace folded, nothing passed through');
  assert.deepEqual(own.jobs[1], { name: 'backup', schedule: '@daily', scope: 'agent', enabled: false, running: true, script: 'backup.sh' }, 'unknown scope = agent');
  assert.ok(own.jobs.every(job => job.name !== 'other chat job'));
  workspace.cron = { list: () => { throw Error('host down'); } }; assert.deepEqual(workspace.schedule('operator', stream.id), { jobs: [] });
  workspace.cron = { list: () => 'not a list' }; assert.deepEqual(workspace.schedule('operator', stream.id), { jobs: [] });
  assert.throws(() => workspace.schedule('alice', stream.id), 'another user cannot read it');
  const imported = await workspace.createStream('operator', { title: 'Imported' });
  await workspace.store.change(data => { data.streams.find(item => item.id === imported.id).legacy = { channel: 'matrix', conversationId: 'c' }; });
  assert.throws(() => workspace.schedule('operator', imported.id), /not available/, 'an imported chat has no schedule of its own');
  // Protocol: announced only with a host cron; a read.
  workspace.cron = { list: () => [] };
  const listed = await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'list' });
  assert.ok(listed.features.includes('cron-list-v1'));
  assert.deepEqual(await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'schedule', streamId: stream.id }), { jobs: [] });
  workspace.cron = { list: () => [
    { name: 'chat-owned', scope: 'chat', prompt: 'Own chat work' },
    { name: 'agent-secret', scope: 'agent', prompt: 'Private agent work', script: 'private.sh' },
  ] };
  const request = { action: 'schedule', streamId: stream.id };
  assert.equal((await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', request)).jobs.length, 2, 'own outbound dashboard retains agent jobs');
  const peer = await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', request, { inbound: true });
  assert.deepEqual(peer.jobs.map(job => job.name), ['chat-owned']);
  assert.ok(!JSON.stringify(peer).includes('Private agent work') && !JSON.stringify(peer).includes('private.sh'));
  assert.doesNotThrow(() => validateAgentRead('messages', { action: 'schedule', streamId: stream.id }), 'it is a read');
  workspace.cron = undefined;
  assert.ok(!(await workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'streams', { action: 'list' })).features.includes('cron-list-v1'));
  await assert.rejects(() => workspaceRequest(workspace, { shareStandalone: true }, 'operator', 'messages', { action: 'schedule', streamId: stream.id }));
  void other;
});

test('the answer to an operator command is stored as a notice, and it reaches the reader (page and stream); the agent\'s own answer is not', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'notice-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  t.after(async () => { await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const stream = await workspace.createStream('operator', { title: 'Notice' });
  await workspace.channel.send({ target: stream.id }, 'Auftrag erledigt · t1', { deliveryId: 'n1', notice: true });
  await workspace.channel.send({ target: stream.id }, 'A normal answer', { deliveryId: 'n2' });
  await workspace.channel.send({ target: stream.id }, 'Truthy but not true', { deliveryId: 'n3', notice: 'yes' });
  for (const messages of [workspace.page('operator', stream.id).messages, workspace.stream('operator', stream.id).messages]) {
    assert.equal(messages.find(m => m.text.startsWith('Auftrag erledigt')).notice, true);
    assert.equal('notice' in messages.find(m => m.text === 'A normal answer'), false);
    assert.equal('notice' in messages.find(m => m.text === 'Truthy but not true'), false);
  }
});
