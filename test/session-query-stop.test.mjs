import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionQueryPlugin } from '../src/session-query-plugin.ts';
const snapshot = {sessions:[], events:[], tool_calls:[], tool_results:[], scope:{}, coverage:{complete:true}};
function deferred() { let resolve; const promise = new Promise(r=>{resolve=r;}); return {promise,resolve}; }
function setup(source) {
 let tool, stop;
 sessionQueryPlugin(source).activate({registerTool:t=>{tool=t;},onStop:f=>{stop=f;}});
 return {invoke:async(args={op:'status'},signal)=>JSON.parse(await tool.execute(args,{sessionKey:'synthetic',signal})),stop:()=>stop()};
}
for (const args of [{op:'status'},{op:'sql',sql:'SELECT count(*) AS n FROM events'}]) {
 test(`stop during deferred snapshot fences ${args.op} worker`,async()=>{
  const entered=deferred(), release=deferred();
  const h=setup({snapshot:async()=>{entered.resolve(); await release.promise; return snapshot;}});
  const pending=h.invoke(args); await entered.promise;
  try {await h.stop();} finally {release.resolve();}
  const result=await pending;
  console.log(JSON.stringify({fixture:args.op,result}));
  assert.deepEqual(result,{ok:false,error:'unavailable'});
 });
}
test('normal registered status still succeeds',async()=>{
 const h=setup({snapshot:async()=>snapshot});
 try { const r=await h.invoke(); assert.equal(r.ok,true); assert.equal(r.engine,'sqlite-memory'); } finally {await h.stop();}
});
test('closed tool does not acquire another snapshot',async()=>{
 let calls=0; const h=setup({snapshot:async()=>{calls++;return snapshot;}}); await h.stop();
 assert.deepEqual(await h.invoke(),{ok:false,error:'unavailable'}); assert.equal(calls,0);
});
test('busy admission remains until deferred snapshot settles',async()=>{
 const entered=deferred(),release=deferred(); const h=setup({snapshot:async()=>{entered.resolve();await release.promise;return snapshot;}});
 const pending=h.invoke();await entered.promise;
 try {assert.equal((await h.invoke()).error,'busy');} finally {release.resolve();}
 assert.equal((await pending).ok,true);await h.stop();
});
test('cancellation during snapshot is preserved',async()=>{
 const entered=deferred(),release=deferred(),controller=new AbortController();
 const h=setup({snapshot:async()=>{entered.resolve();await release.promise;return snapshot;}});
 const pending=h.invoke({op:'status'},controller.signal);await entered.promise;controller.abort();release.resolve();
 assert.equal((await pending).error,'history_unavailable_or_cancelled');await h.stop();
});
test('snapshot failure releases busy admission',async()=>{
 let calls=0;const h=setup({snapshot:async()=>{if(calls++===0)throw Error('synthetic');return snapshot;}});
 assert.equal((await h.invoke()).ok,false); assert.equal((await h.invoke()).ok,true);await h.stop();
});
