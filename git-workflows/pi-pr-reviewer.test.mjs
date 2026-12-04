import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createHash } from 'node:crypto';
import { createPiPrReviewer } from './pi-pr-reviewer.mjs';
import { createReviewWorkflow } from './review-workflow.mjs';

const diff = 'diff --git a/a b/a\n+hello\n';
const snapshot = { repo: 'o/r', number: 2, head: 'a'.repeat(40), base: 'main', baseOid: 'b'.repeat(40), diff, diffSha256: createHash('sha256').update(diff).digest('hex') };
function fake(outcome = 'pass') {
  let prompt = '', args;
  const launch = (command, argv) => {
    args = argv;
    const child = new EventEmitter(); child.kill = () => {};
    child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.stdin = new Writable({ write(chunk, enc, cb) { prompt += chunk; cb(); }, final(cb) {
      cb(); queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: JSON.stringify({ outcome, findings: 'Reviewed' }) }] } }) + '\n');
        child.emit('close', 0, null);
      });
    } });
    return child;
  };
  return { launch, get prompt() { return prompt; }, get args() { return args; } };
}
test('independent process reviews exact snapshot and checked merge receives reviewed SHAs', async () => {
  const f = fake(); let merged;
  const workflow = createReviewWorkflow(async input => {
    if (input.operation === 'review-snapshot') return JSON.stringify(snapshot);
    merged = input; return 'merged';
  }, createPiPrReviewer({ launch: f.launch }));
  const invoke = input => workflow(input, { sessionKey: 's' });
  const id = JSON.parse(await invoke({ action: 'prepare', repo: snapshot.repo, number: snapshot.number })).reviewId;
  const result = JSON.parse(await invoke({ action: 'review', id }));
  assert.equal(result.independent, true); assert.ok(f.prompt.includes(JSON.stringify(snapshot)));
  assert.ok(f.args.includes('--no-extensions')); assert.ok(f.args.includes('--no-tools'));
  assert.equal(await invoke({ action: 'merge', id }), 'merged');
  assert.equal(merged.expectedHead, snapshot.head); assert.equal(merged.expectedBase, snapshot.baseOid);
});
test('blocked, invalid, and binary evidence do not pass review', async () => {
  const f = fake('blocked'); const review = createPiPrReviewer({ launch: f.launch });
  assert.equal((await review(snapshot)).outcome, 'blocked');
  await assert.rejects(review({ ...snapshot, diff: 'changed' }), /hash/);
  const binary = 'Binary files a and b differ\n';
  await assert.rejects(review({ ...snapshot, diff: binary, diffSha256: createHash('sha256').update(binary).digest('hex') }), /Binary/);
});
