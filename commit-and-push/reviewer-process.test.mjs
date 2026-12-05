import test from 'node:test';
import assert from 'node:assert/strict';
import { createProcessReviewer } from './reviewer-process.mjs';
import { createReviewerAdapter } from './reviewer-adapter.mjs';

const reviewer = script => createProcessReviewer({ executable: process.execPath, args: ['-e', script], timeoutMs: 2000 });
const payload = {
  snapshot: { fingerprint: 'state' }, target: { remote: 'origin', commits: ['abc'] }, fingerprint: 'bound',
  commits: [{ id: 'abc', metadata: 'metadata', patch: 'patch' }],
  worktree: { staged: Buffer.from([0, 255]), unstaged: Buffer.from('diff'), untracked: [] },
  tree: 'tree', preparedEvidence: Buffer.from([1, 0, 254]),
};
const invoke = backend => createReviewerAdapter(backend)(payload.snapshot, payload.target, undefined, payload.fingerprint,
  payload.commits, payload.worktree, payload.tree, payload.preparedEvidence);

test('independent process receives full binary-safe evidence and returns a bound receipt', async () => {
  const backend = reviewer(`let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const r=JSON.parse(s);const p=require('node:v8').deserialize(Buffer.from(r.payload,'base64'));if(r.version!==1||p.target.remote!=='origin'||p.commits[0].patch!=='patch'||p.worktree.staged[1]!==255||p.preparedEvidence[2]!==254||p.tree!=='tree')process.exit(2);process.stdout.write(JSON.stringify({status:'passed',findings:[],reviewedFingerprint:p.fingerprint}))})`);
  assert.equal((await invoke(backend)).reviewedFingerprint, 'bound');
});

test('rejects invalid receipts, failed process, and mismatched fingerprint', async () => {
  await assert.rejects(invoke(reviewer("process.stdin.resume();process.stdin.on('end',()=>process.stdout.write('bad'))")), /receipt/);
  await assert.rejects(invoke(reviewer('process.exit(3)')), /process/);
  await assert.rejects(invoke(reviewer("process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({status:'passed',findings:[],reviewedFingerprint:'other'})))")), /did not pass/);
});

test('captures reviewer arguments at configuration time', async () => {
  const args = ['-e', "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({status:'passed',findings:[],reviewedFingerprint:'bound'})))"];
  const backend = createProcessReviewer({ executable: process.execPath, args });
  args[1] = 'process.exit(42)';
  assert.equal((await invoke(backend)).reviewedFingerprint, 'bound');
});

test('rejects pre-aborted, excessive output, and timed-out reviews', async () => {
  const abort = new AbortController(); abort.abort();
  await assert.rejects(reviewer('')(payload, abort.signal), /cancelled/);
  await assert.rejects(createProcessReviewer({executable: process.execPath, args:['-e', "process.stdout.write('12345')"], maxOutputBytes: 4})(payload), /too large/);
  await assert.rejects(createProcessReviewer({executable: process.execPath, args:['-e', 'setInterval(()=>{},1000)'], timeoutMs: 50})(payload), /timed out/);
});
