import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import os from 'node:os';import path from 'node:path';
import {AgentHub} from '../service.mjs';
import {WorkspaceHTTP} from '../../dashboard-api/workspace-http.mjs';
import {workspaceRequest} from '../../agent-link/workspace-protocol.mjs';

test('dashboard persistence, per-agent inheritance, isolation, server-only policy and reset',async t=>{
 const home=await mkdtemp(path.join(os.tmpdir(),'hub-policy-'));t.after(()=>rm(home,{recursive:true,force:true}));
 const credentials={put(){},withSecret:async(_,__,fn)=>fn('fixture')};
 let hub=new AgentHub({home,credentials});await hub.open();await hub.store.change(d=>{d.agents=['a','b'].map(id=>({owner:'operator',id,adapter:'hayate-wss',capabilities:['messages']}))});
 await hub.setRouting('operator',{agent:null,revision:0,values:{simple:'medium',classifier:'openjev-latest'}});
 await hub.setRouting('operator',{agent:'a',revision:1,values:{simple:'none'}});await hub.stop();
 hub=new AgentHub({home,credentials});await hub.open();t.after(()=>hub.stop());hub.registerAdapter('hayate-wss',{pair(){},request:({input})=>input});
 const send=id=>hub.request('operator',id,'messages',{action:'send',routing:{simple:'dispatcher'}});
 assert.deepEqual((await send('a')).routing,{simple:'none',classifier:'openjev-latest'});assert.equal((await send('b')).routing.simple,'medium');
 await assert.rejects(hub.setRouting('operator',{agent:null,revision:0,values:{}}),{status:409});
 await assert.rejects(hub.setRouting('operator',{agent:null,revision:2,values:{endpoint:'https://invalid'}}),{status:400});
 await hub.setRouting('operator',{agent:'a',revision:2,values:{}});assert.equal((await send('a')).routing.simple,'medium');
 await hub.setRouting('operator',{agent:null,revision:3,values:{}});assert.equal((await send('a')).routing,undefined);
 const api=new WorkspaceHTTP({get:()=>({version:1,implementation:hub})});
 await assert.rejects(api.handle({req:{method:'GET'},url:new URL('https://dashboard/api/workspace/routing')}),{status:403});
 let result;await api.handle({req:{method:'GET'},url:new URL('https://dashboard/api/workspace/routing'),operatorAuthenticated:()=>true,json:(_,__,data)=>result=data});assert.equal(result.revision,4);
});
test('direct peers cannot inspect routing settings',async()=>{
 const ws={agentSettings:{routing:()=>({strategy:'adaptive'})}};
 const args=[ws,{shareStandalone:true},'operator','messages',{action:'routing-info'}];
 await assert.rejects(workspaceRequest(...args,{inbound:true}),{status:403});
 assert.equal((await workspaceRequest(...args,{relay:{origin:'https://central'}})).strategy,'adaptive');
});
