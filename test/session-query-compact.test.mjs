import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile, appendFile, realpath } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { sessionQueryPlugin } from '../src/session-query-plugin.ts';

test('compact index restores real bytes, nested calls, snippets, revisions and removal without touching v2', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'history-v3-')));
  const files = ['session','archive','artifact'].map(kind => ({kind, key:'k', dir:'d', path:path.join(root,kind)}));
  const legacy = path.join(root,'index.sqlite');
  await writeFile(legacy,'v2-placeholder');
  const output = 'Exact needle 🙂 '.repeat(400), argument = 'multiple'.repeat(50);
  const json = x => JSON.stringify(x)+'\n';
  const session = text => json({type:'session',id:'native'}) + json({type:'message',id:'a',message:{role:'assistant',content:[
    {type:'thinking', thinking:argument},{type:'toolCall',id:'x',name:'test',arguments:{argument}},
    {type:'toolCall',id:'y',name:'test',arguments:{second:argument}}]}}) + json({type:'message',id:'b',message:{role:'toolResult',toolName:'test',toolCallId:'x',content:[{type:'text',text}]}});
  await writeFile(files[0].path, session(output));
  await writeFile(files[1].path, gzipSync(json({id:'arch',entries:[{role:'user',text:'archivephrase '.repeat(40)}]})));
  await writeFile(files[2].path, 'storedartifact '.repeat(100));
  let tool, stop;
  sessionQueryPlugin({catalog:async()=>({root,indexDir:root,scope:'conversation',files,inline:[],allowed:['d'],reasons:[]})})
    .activate({registerTool:x=>{tool=x},onStop:x=>{stop=x}});
  t.after(async()=>{await stop();await rm(root,{recursive:true,force:true})});
  const call = async input => JSON.parse(await tool.execute(input,{sessionKey:'d'}));
  const sql = sql => call({op:'sql',sql});
  const search = search => call({op:'search',search});
  const status = await call({op:'status'});
  assert.equal(status.coverage.complete,true,JSON.stringify(status));
  assert.ok(status.indexBudgetBytes > 0);
  assert.equal((await sql('SELECT text FROM tool_results')).rows[0].text, output);
  assert.equal((await sql("SELECT arguments FROM tool_calls WHERE call_id='y'")).rows[0].arguments,JSON.stringify({second:argument}));
  assert.equal((await sql("SELECT text FROM events WHERE role='thinking'")).rows[0].text,argument);
  assert.equal((await sql("SELECT history_value('d','x',1,1,1,1,1,1)")).ok,false);
  assert.match((await search('"Exact needle"')).rows[0].snippet,/\[Exact needle\]/);
  for(const term of ['storedarti*','archivephrase']) assert.equal((await search(term)).rows.length,1);
  const db = await readFile(path.join(root,'compact-v3.sqlite'));
  assert.equal(db.includes(Buffer.from(output.slice(0,200))),false);
  assert.equal(await readFile(legacy,'utf8'),'v2-placeholder');
  await appendFile(files[0].path,json({type:'message',id:'c',message:{role:'user',content:'appended'}}));
  assert.equal((await search('appended')).rows.length,1);
  await writeFile(files[0].path,session('replaced '.repeat(80)));
  assert.equal((await search('needle')).rows.length,0);
  assert.equal((await search('replaced')).rows.length,1);
  files.pop();
  assert.equal((await search('storedartifact')).rows.length,0);
});
