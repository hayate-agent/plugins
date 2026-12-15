import test from 'node:test';
import assert from 'node:assert/strict';
import { collectPull, summarizePull, syncRepository } from '../forgejo.mjs';

const sha = 'a'.repeat(40);
const pr = { head: { sha }, state: 'open', user: { id: 1 } };
const status = { sha, state: 'success', statuses: [{ status: 'success' }] };
const review = { id: 1, state: 'APPROVED', commit_id: sha, user: { id: 2 } };

test('Forgejo evidence separates comments from current independent formal approvals', () => {
  const summary = (reviews) => summarizePull(pr, status, reviews, [{ body: 'approved' }]);
  assert.equal(summary([]).review, 'missing');
  assert.equal(
    summary([
      { ...review, user: pr.user },
      { ...review, commit_id: 'old' },
    ]).review,
    'missing',
  );
  assert.equal(summary([review]).review, 'approved');
  for (const change of [{ stale: true }, { dismissed: true }, { state: 'DISMISSED' }]) {
    assert.equal(summary([{ ...review, id: 2, ...change }, review]).review, 'missing');
  }
  assert.equal(summary([{ ...review, id: 3, state: 'REQUEST_CHANGES' }, review]).review, 'changes');
  assert.equal(summarizePull(pr, { sha, statuses: [], state: 'success' }, [], []).ci, 'unknown');
  assert.throws(() => summarizePull(pr, { ...status, sha: 'old' }, [], []), /changed/);
});

test('import only issues and merge only explicit approved accepted head on configured base', async () => {
  const route = {
    origin: 'https://forge.example',
    repo: 'a/b',
    importIssues: true,
    mergeBase: 'develop',
    pulls: [{ number: 7, task: 'a', mergeSha: sha, baseSha:'b'.repeat(40) }],
  };
  const writes = [];
  let accepted = false;
  const request = async (path, body) => {
    if (path === 'branch_protections/develop') return {rule_name:'develop',apply_to_admins:true,required_approvals:1,block_on_rejected_reviews:true,dismiss_stale_approvals:true,enable_status_check:true,status_check_contexts:['test']};
    if (body) return writes.push(body);
    if (path.startsWith('issues?'))
      return [
        { number: 7, title: 'pull', state: 'open', pull_request: {} },
        { number: 3, title: 'task', state: 'open' },
      ];
    if (path === 'pulls/7') return { ...pr, mergeable: true, base: { ref: 'develop', sha:'b'.repeat(40) } };
    if (path.startsWith('commits/')) return status;
    return path.includes('/reviews') ? [review] : [];
  };
  const publish = async (action, args) => {
    if (action === 'board.ingest')
      assert.deepEqual(
        args.items.map((i) => i.title),
        ['task'],
      );
    return { result: { accepted } };
  };
  const run=(r=route,read=request)=>syncRepository(r,read,publish,()=>false,input=>writes.push(input));
  await run(); accepted = true;
  await syncRepository(route,request,publish);
  await run({ ...route, mergeBase: 'other' });
  await run({ ...route, pulls: [{ task: 'a', number: 7 }] });
  await run({ ...route, pulls: [{ task:'a', number:7, mergeSha:sha, baseSha:'c'.repeat(40) }] });
  let reads=0;
  await run(route,path=>path.includes('/reviews') && ++reads===2?[]:request(path));
  let count=0;
  await run(route,async path=>path==='pulls/7' && ++count>=4?{...await request(path),base:{ref:'main'}}:request(path));
  assert.equal(writes.length, 0);
  await run();
  assert.deepEqual(writes, [{origin:route.origin,repo:route.repo,number:7,expectedBase:'develop',expectedBaseSha:'b'.repeat(40),expectedHead:sha,requireProtectedChecks:true}]);
});

test('bounded collection: no extra empty page request; changed head never commits', async () => {
  let count = 0;
  const read = async (path) => {
    count++;
    if (path === 'pulls/7') return pr;
    if (path.startsWith('commits/')) return status;
    return path.includes('/reviews') ? [review] : [{ id: 20 }];
  };
  assert.equal((await collectPull(read, 7)).review, 'approved');
  assert.equal(count, 5);
  let head = false;
  await assert.rejects(
    collectPull(async (path) => {
      if (path === 'pulls/7') {
        if (head) return { ...pr, head: { sha: 'b'.repeat(40) } };
        head = true;
      }
      return read(path);
    }, 7),
    /changed/,
  );
});
