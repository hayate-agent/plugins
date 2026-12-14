import test from 'node:test';
import assert from 'node:assert/strict';
import { github } from '../github.mjs';
import { importBacklog } from '../backlog.mjs';

test('GitHub ignores pull requests and binds issue URLs to the selected repo',async()=>{
 const gh=github(async path=>{assert.equal(path,'repos/a/b/issues?state=open&per_page=100&page=1');return [{number:1,title:'a',state:'open'},{number:2,pull_request:{}}];},{repo:'a/b'});
 assert.deepEqual((await gh.list_tasks({completed:false})).map(x=>x.url),['https://github.com/a/b/issues/1']);
 await assert.rejects(gh.get_task({task:'../x'}));
});
for(const provider of ['internal','github','jira','todoist'])test(`${provider} imports only the configured open project into the backlog`,async()=>{
 const t={id:'a',project:'alpha',title:'A',url:'https://example.org/tasks/1'};
 const items={connections:()=>[{id:'source',provider,adapter:{list_tasks:()=>[t,{...t,completed:true},{...t,project:'private'}]}},{id:'dest',provider:'webui',adapter:{invoke_provider_action:({project,action,arguments:args})=>{
 assert.equal(action,'board.ingest');assert.equal(project,'B');assert.equal(args.items.length,1);return {result:{imported:1}};
 }}}]};
 assert.equal(await importBacklog(items,{source:'source',destination:'dest',sourceProject:'alpha',project:'B'}),1);
 await assert.rejects(importBacklog(items,{source:'source',destination:'dest',project:'B'}));
});
