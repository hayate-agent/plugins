import test from 'node:test';
import assert from 'node:assert/strict';
import {hubModelTool} from '../model-tool.mjs';
import {WorkspaceHTTP,validateAgentRead} from '../../dashboard-api/workspace-http.mjs';
import {workOverview} from '../work.mjs';

for(const [kind,record,status] of [
 ['Pi',{source:'router',state:'returned',tasks:[{state:'completed'}]},'returned'],
 ['Hermes',{source:'main',state:'active'},'running'],
 ['Hayate',{source:'worker',state:'pending',dispatchId:'x',dispatchStatus:{phase:'blocked',automaticResume:false,holdCause:'ownership',assessmentStep:3},dispatchPlan:{steps:[{state:'done'},{state:'done'},{state:'pending'}]}},'needs_decision'],
])test(kind+' work read needs no model-supplied technical identifiers',async()=>{
 const calls=[];
 const hub={list:owner=>owner==='alice'?[{id:'a',name:kind}]:[],async request(owner,id,cap,input){
  assert.equal(owner,'alice');assert.equal(id,'a');calls.push(input.action);
  if(cap==='streams')return {streams:[{id:'s',title:'Monitoring'}]};
  assert.deepEqual(input,{action:'work',streamId:'s'});return {records:[{...record,details:'secret'}]};
 }};
 const tool=hubModelTool(hub,{session:'alice'});
 const v=JSON.parse(await tool.execute({action:'status',agent:kind,chat:'Monitoring'},{sessionKey:'session'}));
 assert.equal(v.tasks[0].status,status);assert.doesNotMatch(JSON.stringify(v),/secret/);
 if(kind==='Hayate'){assert.equal(v.tasks[0].completed,2);assert.equal(v.tasks[0].automaticResume,false);assert.equal(v.tasks[0].step,3);assert.equal(v.tasks[0].holdCause,'ownership');assert.equal(v.tasks[0].question,undefined);}
 const http=new WorkspaceHTTP({get:()=>({version:1,implementation:hub})});
 const input={action:'work-status',streamId:'s'};validateAgentRead('messages',input);
 assert.deepEqual(await http.agentRequest('alice','a','messages',input),v);
 assert.deepEqual(calls,['list','work','work']);
});
for(const kind of ['pi','hermes','hayate'])test(kind+' controls use the existing chat, never synthesize resume or duplicate a send',async()=>{
 const writes=[];const http=new WorkspaceHTTP({get:()=>({version:1,implementation:{async request(owner,id,cap,input){
  assert.equal(owner,'operator');assert.equal(id,'peer');
  if(cap==='streams')return {streams:[{id:'s'}],features:['work-list-v1','turn-control-v1',...(kind==='hermes'?['generation-control-v1']:[]),...(kind==='hayate'?['order-control-v1']:[])]};
  if(input.action==='read')return {id:'s',busy:true,controlRef:3};
  if(input.action==='work')return {total:kind==='hayate'?1:0,records:kind==='hayate'?[{kind:'order',state:'open',actions:['start'],orderId:'existing'}]:[]};
  writes.push(input);return {accepted:true};
 }}})});
 const cmd=(operation,extra={})=>({agentId:'peer',capability:'messages',opId:Date.now().toString(36)+'-'+crypto.randomUUID(),input:{action:'work-control',operation,streamId:'s',...extra}});
 const steer=cmd('steer',{message:'Use Helm'});assert.equal((await http.command('operator',steer)).result.status,'accepted');await http.command('operator',steer);assert.equal(writes.length,1);assert.equal(writes[0].controlRef,kind==='hermes'?3:undefined);
 assert.equal((await http.command('operator',cmd('continue'))).result.status,kind==='hayate'?'accepted':'unsupported');
 assert.equal((await http.command('operator',cmd('steer',{message:'/stop'}))).result.status,'invalid');
 assert.equal((await http.command('other',cmd('cancel'))).executed,false);
 assert.equal(writes.length,kind==='hayate'?2:1);assert.throws(()=>validateAgentRead('messages',steer.input));
});
test('dispatch overview finds the plan on a later record without losing the first status',()=>{
 const result=workOverview({records:[
  {dispatchId:'d',state:'active',dispatchStatus:{phase:'executing'}},
  {dispatchId:'d',state:'returned',dispatchPlan:{title:'Plan',steps:[{state:'done'},{state:'pending'}]}},
 ]});
 assert.deepEqual(result.tasks,[{task:'Plan',status:'running',completed:1,total:2}]);
});
test('partial work never authorizes an order command',async()=>{
 let writes=0;
 const http=new WorkspaceHTTP({get:()=>({version:1,implementation:{async request(owner,id,cap,input){
  if(cap==='streams')return {streams:[{id:'s'}],features:['work-list-v1','order-control-v1']};
  if(input.action==='read')return {id:'s'};
  if(input.action==='work')return {partial:true,total:1,records:[{kind:'order',state:'open',actions:['start','stop'],orderId:'visible'}]};
  writes++;return {accepted:true};
 }}})});
 for(const operation of ['continue','pause']) assert.equal((await http.controlWork('operator','peer',{action:'work-control',operation,streamId:'s'})).status,'unknown');
 assert.equal(writes,0);
});
test('ownership holds do not invent task-specific questions',()=>{
 const result=workOverview({records:[
  {goal:'Investigate database backup',dispatchStatus:{phase:'blocked',holdCause:'ownership'}},
  {goal:'Repair networking',dispatchStatus:{phase:'blocked',holdCause:'ownership'}},
  {goal:'Wait for dependency',dispatchStatus:{phase:'blocked',holdCause:'prerequisite'}},
 ]});
 assert.deepEqual(result.tasks.map(({status,holdCause,question})=>({status,holdCause,question})),[
  {status:'needs_decision',holdCause:'ownership',question:undefined},
  {status:'needs_decision',holdCause:'ownership',question:undefined},
  {status:'blocked',holdCause:undefined,question:undefined},
 ]);
});
test('late holds and missing pages never authorize start',async()=>{
 let writes=0;
 const records=[{kind:'order',state:'open',actions:['start'],orderId:'existing'},...Array.from({length:12},()=>({state:'returned'})),{dispatchStatus:{automaticResume:false}}];
 const http=new WorkspaceHTTP({get:()=>({version:1,implementation:{async request(owner,id,cap,input){
  if(cap==='streams')return {streams:[{id:'s'}],features:['work-list-v1','order-control-v1']};
  if(input.action==='read')return {id:'s'};
  if(input.action==='work')return {records,total:14};writes++;
 }}})});
 const cmd=()=>http.controlWork('operator','peer',{action:'work-control',operation:'continue',streamId:'s'});
 assert.equal((await cmd()).status,'needs_decision');records.pop();assert.equal((await cmd()).status,'unknown');assert.equal(writes,0);
});
test('no guessed chat or fabricated success',async()=>{
 const tool=hubModelTool({list:()=>[{name:'same'},{name:'same'}],request:()=>assert.fail()},{session:'alice'});
 assert.equal(JSON.parse(await tool.execute({action:'status',agent:'same'},{sessionKey:'session'})).status,'choose');
 assert.equal(workOverview({}).status,'unavailable');assert.equal(workOverview({records:[]}).status,'no_records');
});
