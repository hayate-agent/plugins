import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlugin } from './index.mjs';

test('slash requires operator and explicit arguments, never bypasses policy', async () => {
 let command, attempts = 0;
 createPlugin().activate({registerTool(){},registerCommand(c){command=c;},services:{get(name){
  if (name==='commit-and-push-provider') { attempts++; return {version:0}; }
 }}});
 assert.equal(command.name,'commit-and-push');
 assert.equal(command.admin,true);
 const args = JSON.stringify({paths:['a'],message:'test',remote:'origin',ref:'refs/heads/test'});
 await assert.rejects(command.run(args,{sessionKey:'s'}),/Operator/);
 const ctx = {sessionKey:'s',operatorAuthorized:true};
 assert.match(await command.run('',ctx),/Usage/);
 assert.equal(attempts,0);
 assert.match(await command.run(args,ctx),/did not confirm/);
 assert.equal(attempts,1);
});
