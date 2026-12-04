import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createReviewWorkflow } from './review-workflow.mjs';

const initial = { repo: 'owner/repo', number: 7, head: 'a'.repeat(40), base: 'main', baseOid: 'b'.repeat(40), diffSha256: 'c'.repeat(64), diff: 'patch' };
function fixture() {
  let snapshot = { ...initial };
  const calls = [];
  const workflow = createReviewWorkflow(async input => {
    calls.push(input);
    if (input.operation === 'review-snapshot') return JSON.stringify(snapshot);
    return 'merged';
  });
  const invoke = (input, sessionKey = 'session') => workflow(input, { sessionKey });
  return { invoke, calls, set: value => { snapshot = { ...snapshot, ...value }; } };
}
async function prepare(f) {
  return JSON.parse(await f.invoke({ action: 'prepare', repo: initial.repo, number: initial.number })).reviewId;
}
test('independent reviewer gets exact snapshot and result is invalidated on change', async () => {
  let snapshot = { ...initial };
  let seen;
  const workflow = createReviewWorkflow(async input => input.operation === 'review-snapshot' ? JSON.stringify(snapshot) : 'merged',
    async value => { seen = value; return { outcome: 'pass', findings: 'No blockers' }; });
  const invoke = input => workflow(input, { sessionKey: 's' });
  const id = JSON.parse(await invoke({ action: 'prepare', repo: initial.repo, number: initial.number })).reviewId;
  const result = JSON.parse(await invoke({ action: 'review', id }));
  assert.deepEqual(seen, initial);
  assert.equal(result.independent, true);
  assert.equal(result.diffSha256, initial.diffSha256);
  snapshot = { ...snapshot, head: 'd'.repeat(40) };
  await assert.rejects(invoke({ action: 'merge', id }), /PR changed/);
});
test('reviewer failure cannot retain a previous passing result', async () => {
  const workflow = createReviewWorkflow(async input => input.operation === 'review-snapshot' ? JSON.stringify(initial) : 'merged', async () => { throw Error('offline'); });
  const invoke = input => workflow(input, { sessionKey: 's' });
  const id = JSON.parse(await invoke({ action: 'prepare', repo: initial.repo, number: initial.number })).reviewId;
  await invoke({ action: 'record', id, outcome: 'pass', findings: 'reviewed' });
  await assert.rejects(invoke({ action: 'review', id }), /offline/);
  await assert.rejects(invoke({ action: 'merge', id }), /passing review/);
});
test('passing actual review binds merge to reviewed head and base', async () => {
  const f = fixture(); const id = await prepare(f);
  await assert.rejects(() => f.invoke({ action: 'merge', id }), /passing review/);
  await f.invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed patch; no blockers' });
  assert.equal(await f.invoke({ action: 'merge', id }), 'merged');
  assert.equal(f.calls.at(-1).expectedHead, initial.head);
  assert.equal(f.calls.at(-1).expectedBase, initial.baseOid);
  await assert.rejects(() => f.invoke({ action: 'merge', id }), /Unknown review/);
});
test('Forgejo review preserves the original target through checked merge', async () => {
  const f = fixture();
  const target = { provider: 'forgejo', login: 'work', expectedHost: 'https://forge.example', repo: initial.repo, number: initial.number };
  const id = JSON.parse(await f.invoke({ action: 'prepare', ...target })).reviewId;
  await f.invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed' });
  await f.invoke({ action: 'merge', id, provider: 'github', repo: 'other/repo' });
  for (const call of f.calls) {
    assert.equal(call.provider, target.provider); assert.equal(call.login, target.login);
    assert.equal(call.expectedHost, target.expectedHost); assert.equal(call.repo, target.repo);
  }
  assert.equal(f.calls.at(-1).operation, 'checked-merge');
  assert.equal(f.calls.at(-1).expectedBase, initial.baseOid);
});
test('simultaneous merges cannot reuse one passing review', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let hold = false;
  let checks = 0;
  let merges = 0;
  const workflow = createReviewWorkflow(async input => {
    if (input.operation === 'review-snapshot') {
      if (hold) { checks++; await gate; }
      return JSON.stringify(initial);
    }
    merges++;
    return 'merged';
  });
  const invoke = input => workflow(input, { sessionKey: 'session' });
  const id = JSON.parse(await invoke({ action: 'prepare', repo: initial.repo, number: initial.number })).reviewId;
  await invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed' });
  hold = true;
  const first = invoke({ action: 'merge', id });
  const second = invoke({ action: 'merge', id });
  assert.equal(checks, 2);
  release();
  const results = await Promise.allSettled([first, second]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(merges, 1);
});
test('changed head, base or diff invalidates recorded review before merge', async () => {
  for (const patch of [{ head: 'd'.repeat(40) }, { base: 'next' }, { baseOid: 'd'.repeat(40) }, { diffSha256: 'd'.repeat(64) }]) {
    const f = fixture(); const id = await prepare(f);
    await f.invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed' });
    f.set(patch);
    await assert.rejects(() => f.invoke({ action: 'merge', id }), /changed/);
    assert.ok(!f.calls.some(c => c.operation === 'checked-merge'));
  }
});
test('changed state rejects review recording; session and blocked outcomes cannot merge', async () => {
  const f = fixture(); const id = await prepare(f);
  await assert.rejects(() => f.invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed' }, 'other'), /Unknown review/);
  await f.invoke({ action: 'record', id, outcome: 'blocked', findings: 'Defect found' });
  await assert.rejects(() => f.invoke({ action: 'merge', id }), /passing review/);
  f.set({ baseOid: 'e'.repeat(40) });
  await assert.rejects(() => f.invoke({ action: 'record', id, outcome: 'pass', findings: 'Reviewed' }), /changed/);
  assert.ok(!f.calls.some(c => c.operation === 'checked-merge'));
});
