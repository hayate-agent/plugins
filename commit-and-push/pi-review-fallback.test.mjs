import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiReviewer } from './pi-reviewer.mjs';

const child = `import {appendFileSync,writeFileSync} from 'node:fs';
let s=''; for await (const c of process.stdin) s+=c;
const m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/);
const model=process.argv[process.argv.indexOf('--model')+1];
appendFileSync(process.env.TEST_REVIEW_LOG, model+'\\n');
if(model==='first') {
  const mode=process.env.TEST_REVIEW_FALLBACK;
  if(mode==='blocked') writeFileSync(m[2],JSON.stringify({...JSON.parse(m[1]),state:'BLOCKED'}));
  if(mode==='completed') console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}));
  if(mode==='tool') console.log(JSON.stringify({type:'tool_execution_start',toolName:'read'}));
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'error',errorMessage:'HTTP 429'}}));
} else {
  writeFileSync(m[2],m[1]);
  console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}));
}`;

test('fallback requires explicit unavailable error without receipt or completed response', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'review-fallback-'));
  const oldLog = process.env.TEST_REVIEW_LOG, oldMode = process.env.TEST_REVIEW_FALLBACK;
  try {
    const fake=join(dir,'child.mjs'), log=join(dir,'log'); await writeFile(fake,child);
    process.env.TEST_REVIEW_LOG=log;
    const review=createPiReviewer({command:process.execPath,spawnArgs:[fake],model:'first',fallbackModels:['second'],timeoutMs:2000});
    const payload={snapshot:{root:dir},target:{},fingerprint:'fp',tree:'tree',commits:[],worktree:{staged:Buffer.alloc(0),unstaged:Buffer.alloc(0),untracked:[]},preparedEvidence:Buffer.alloc(0)};
    process.env.TEST_REVIEW_FALLBACK='unavailable';
    assert.equal((await review(payload)).reviewedFingerprint,'fp');
    assert.equal(await readFile(log,'utf8'),'first\nsecond\n');
    for (const mode of ['blocked','completed','tool']) {
      await writeFile(log,''); process.env.TEST_REVIEW_FALLBACK=mode;
      await assert.rejects(review(payload));
      assert.equal(await readFile(log,'utf8'),'first\n');
    }
    await writeFile(log,''); const c=new AbortController(); c.abort();
    await assert.rejects(review(payload,c.signal),/aborted/);
    assert.equal(await readFile(log,'utf8'),'');
  } finally {
    if(oldLog===undefined) delete process.env.TEST_REVIEW_LOG; else process.env.TEST_REVIEW_LOG=oldLog;
    if(oldMode===undefined) delete process.env.TEST_REVIEW_FALLBACK; else process.env.TEST_REVIEW_FALLBACK=oldMode;
    await rm(dir,{recursive:true,force:true});
  }
});
