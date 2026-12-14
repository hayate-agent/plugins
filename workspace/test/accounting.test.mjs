import test from 'node:test';
import assert from 'node:assert/strict';
import {account} from '../accounting.mjs';

test('Sol catalog v23 matches gateway event, preserves tiers, local and unknown',()=>{
 const ledger=account(undefined,{model:'homelab/gpt-6.1-sol',input:15544,output:119,costUsd:0});
 assert.equal(ledger.rows[0].nanos,32278000);
 account({ledger},{model:'homelab/gpt-6.1-sol',input:270000,cacheRead:2000,output:1});
 assert.equal(ledger.rows[1].nanos,1080415000);
 account({ledger},{model:'homelab/glm-5.3-flash',input:20,output:10});
 account({ledger},{model:'other',input:20,output:10});
 account({ledger},{model:'gpt-6.1-sol',input:1,output:1,costUsd:0.03});
 assert.deepEqual(ledger.rows.map(r=>r.source),['catalog','catalog','local','unpriced','reported']);
 assert.equal(ledger.rows[4].nanos,30000000);
});
