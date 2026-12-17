import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { commandFor, runOperation } from './pr-operations.mjs';

const common = { provider: 'github', repo: 'owner/project', login: 'intended-forge', expectedHead: 'a'.repeat(40), expectedBase: 'b'.repeat(40) };
test('Forgejo snapshot and checked merge bind head and base', async () => {
  const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', number: 7 };
  const pr = { state: 'open', draft: false, mergeable: true, head: { sha: input.expectedHead }, base: { ref: 'main', sha: input.expectedBase } };
  let calls = [];
  const run = async (exe, args) => {
    calls.push(args);
    if (args[0] === 'logins') return JSON.stringify([{ name: input.login, url: input.expectedHost }]);
    if (args.includes('--method')) return 'merged';
    if (args.some(arg => arg.endsWith('.diff'))) return 'example diff';
    if (args.some(arg => arg.endsWith('/status'))) return JSON.stringify({ state: 'success' });
    return JSON.stringify(pr);
  };
  const snapshot = JSON.parse(await runOperation({ ...input, operation: 'review-snapshot' }, { run }));
  assert.equal(snapshot.head, input.expectedHead); assert.equal(snapshot.baseOid, input.expectedBase);
  assert.equal(snapshot.diff, 'example diff'); assert.match(snapshot.diffSha256, /^[a-f0-9]{64}$/);
  calls = [];
  assert.equal(await runOperation({ ...input, operation: 'checked-merge' }, { run }), 'merged');
  const mutation = calls.find(args => args.includes('--method'));
  assert.equal(JSON.parse(mutation[mutation.indexOf('--data') + 1]).head_commit_id, input.expectedHead);
  pr.base.sha = 'c'.repeat(40); calls = [];
  await assert.rejects(runOperation({ ...input, operation: 'checked-merge' }, { run }), /changed/);
  assert.equal(calls.some(args => args.includes('--method')), false);
});
test('Forgejo snapshot rejects head or base changes during diff fetch', async () => {
  const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', number: 7, operation: 'review-snapshot' };
  for (const field of ['head', 'base']) {
    let inspections = 0;
    const run = async (exe, args) => {
      if (args[0] === 'logins') return JSON.stringify([{ name: input.login, url: input.expectedHost }]);
      if (args.some(arg => arg.endsWith('.diff'))) return 'patch';
      inspections++;
      const head = field === 'head' && inspections === 2 ? 'd'.repeat(40) : input.expectedHead;
      const base = field === 'base' && inspections === 2 ? 'd'.repeat(40) : input.expectedBase;
      return JSON.stringify({ state: 'open', head: { sha: head }, base: { ref: 'main', sha: base } });
    };
    await assert.rejects(runOperation(input, { run }), /changed while fetching diff/);
    assert.equal(inspections, 2);
  }
});
test('inspect and review diff select exact PR on both forges', () => {
  for (const provider of ['github', 'forgejo']) for (const operation of ['inspect', 'diff']) {
    const [exe, args] = commandFor({ ...common, provider, operation, number: 42 });
    assert.equal(exe, provider === 'github' ? 'gh' : 'tea');
    assert.ok(args.includes('42') || args.includes('/repos/owner/project/pulls/42') || args.includes('/repos/owner/project/pulls/42.diff')); assert.ok(args.includes('owner/project'));
  }
});
test('every Forgejo operation requires and passes an explicit login', () => {
  for (const operation of ['inspect', 'diff', 'create', 'review', 'merge']) {
    const input = { ...common, provider: 'forgejo', operation, number: 7, title: 'title', body: 'body', head: 'feature', base: 'main', verdict: 'approve' };
    for (const login of [undefined, '', '  ', '-bad', ' trailing ']) {
      assert.throws(() => commandFor({ ...input, login }), /explicit tea login/);
    }
    const [exe, args] = commandFor(input);
    assert.equal(exe, 'tea');
    assert.deepEqual(args.slice(args.indexOf('--login'), args.indexOf('--login') + 2), ['--login', 'intended-forge']);
    assert.deepEqual(args.slice(args.indexOf('--repo'), args.indexOf('--repo') + 2), ['--repo', 'owner/project']);
  }
});
test('Forgejo operations reject a login for another host before invoking the operation', async () => {
  for (const operation of ['inspect', 'diff', 'create', 'review', 'merge']) {
    const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', operation, number: 7, title: 'title', body: 'body', head: 'feature', base: 'main', verdict: 'approve' };
    const calls = [];
    await assert.rejects(runOperation(input, { run: async (exe, args) => { calls.push(args); return JSON.stringify([{ name: input.login, url: 'https://wrong.example' }]); } }), /does not match expectedHost/);
    assert.deepEqual(calls, [['logins', 'list', '--output', 'json']]);
  }
});
test('Forgejo verifies the login mapping before each operation', async () => {
  for (const operation of ['inspect', 'diff', 'create', 'review', 'merge']) {
    const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', operation, number: 7, title: 'title', body: 'body', head: 'feature', base: 'main', verdict: 'approve' };
    const mapping = { name: input.login, url: input.expectedHost };
    for (const logins of [[], [mapping, mapping], [{ name: input.login, url: 'https://wrong.example' }]]) {
      const calls = [];
      await assert.rejects(runOperation(input, { run: async (exe, args) => { calls.push([exe, args]); return JSON.stringify(logins); } }), /does not match expectedHost/);
      assert.deepEqual(calls, [['tea', ['logins', 'list', '--output', 'json']]]);
    }
    const calls = [];
    const result = await runOperation(input, { run: async (exe, args) => {
      calls.push([exe, args]);
      if (calls.length === 1) return JSON.stringify([mapping]);
      if (['review', 'merge'].includes(operation) && calls.length === 2) return JSON.stringify({ state: 'open', draft: false, mergeable: true, head: { sha: input.expectedHead }, base: { sha: input.expectedBase } });
      if (operation === 'merge' && calls.length === 3) return JSON.stringify({ state: 'success' });
      return 'operation result';
    } });
    assert.equal(result, 'operation result');
    assert.deepEqual(calls[0], ['tea', ['logins', 'list', '--output', 'json']]);
    assert.deepEqual(calls.at(-1), commandFor(input));
  }
});
test('Forgejo merge fails closed on draft, non-mergeable or non-green PRs', async () => {
  const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', operation: 'merge', number: 7 };
  const good = { state: 'open', draft: false, mergeable: true, head: { sha: input.expectedHead }, base: { sha: input.expectedBase } };
  for (const [pr, status] of [[{ ...good, draft: true }, 'success'], [{ ...good, mergeable: false }, 'success'], [good, 'failure'], [good, 'pending'], [good, '']]) {
    const calls = [];
    await assert.rejects(runOperation(input, { run: async (_exe, args) => {
      calls.push(args);
      if (calls.length === 1) return JSON.stringify([{ name: input.login, url: input.expectedHost }]);
      if (calls.length === 2) return JSON.stringify(pr);
      return JSON.stringify({ state: status });
    } }), /mutation not attempted/);
    assert.ok(!calls.some(args => args.includes('--method')));
  }
});
test('Forgejo rejects stale or malformed PR identity before review or merge', async () => {
  for (const operation of ['review', 'merge']) {
    const input = { ...common, provider: 'forgejo', expectedHost: 'https://correct.example', operation, number: 7, verdict: 'approve', body: 'review' };
    for (const pr of [
      { state: 'open', head: { sha: 'c'.repeat(40) }, base: { sha: input.expectedBase } },
      { state: 'open', head: { sha: input.expectedHead }, base: { sha: 'c'.repeat(40) } },
      { state: 'closed', head: { sha: input.expectedHead }, base: { sha: input.expectedBase } },
      {},
    ]) {
      let calls = 0;
      await assert.rejects(runOperation(input, { run: async () => ++calls === 1 ? JSON.stringify([{ name: input.login, url: input.expectedHost }]) : JSON.stringify(pr) }), /mutation not attempted/);
      assert.equal(calls, 2);
    }
    let calls = 0;
    await assert.rejects(runOperation(input, { run: async () => ++calls === 1 ? JSON.stringify([{ name: input.login, url: input.expectedHost }]) : 'invalid' }), /Cannot parse/);
    assert.equal(calls, 2);
  }
});
test('Forgejo places host and repository options before positional arguments', () => {
  const input = { ...common, provider: 'forgejo', number: 42 };
  for (const [operation, position] of [['inspect', '/repos/owner/project/pulls/42'], ['diff', '/repos/owner/project/pulls/42.diff'], ['merge', '/repos/owner/project/pulls/42/merge']]) {
    const [, args] = commandFor({ ...input, operation });
    assert.ok(args.indexOf('--repo') < args.indexOf(position));
    assert.ok(args.indexOf('--login') < args.indexOf(position));
    assert.equal(args[args.indexOf('--repo') + 1], input.repo);
    assert.equal(args[args.indexOf('--login') + 1], input.login);
  }
});
test('Forgejo inspection uses raw API fields needed for snapshots and merge verification', async () => {
  const input = { provider: 'forgejo', repo: 'owner/project', login: 'intended-forge', expectedHost: 'https://forge.example', operation: 'inspect', number: 42 };
  const pr = { number: 42, state: 'open', head: { sha: 'a'.repeat(40) }, base: { ref: 'main', sha: 'b'.repeat(40) }, merged: false };
  const result = await runOperation(input, { run: async (exe, args) => {
    if (args[0] === 'logins') return JSON.stringify([{ name: input.login, url: input.expectedHost }]);
    assert.deepEqual(args, ['api', '--repo', input.repo, '--login', input.login, '/repos/owner/project/pulls/42']);
    return JSON.stringify(pr);
  } });
  assert.deepEqual(JSON.parse(result), pr);
});
test('Forgejo diff fetches and returns raw PR diff, not metadata', async () => {
  const input = { provider: 'forgejo', repo: 'owner/project', login: 'intended-forge', expectedHost: 'https://forge.example', operation: 'diff', number: 42 };
  const diff = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n';
  const result = await runOperation(input, { run: async (exe, args) => {
    if (args[0] === 'logins') return JSON.stringify([{ name: 'intended-forge', url: 'https://forge.example' }]);
    assert.equal(exe, 'tea');
    assert.deepEqual(args, ['api', '--repo', 'owner/project', '--login', 'intended-forge', '/repos/owner/project/pulls/42.diff']);
    return diff;
  } });
  assert.equal(result, diff);
});
test('create passes data as separate arguments and merge pins GitHub head', async () => {
  const input = { ...common, operation: 'create', title: 'hello; echo bad', body: 'body', head: 'feature', base: 'main' };
  const calls = [];
  await runOperation(input, { run: async (...args) => { calls.push(args); return 'ok'; } });
  assert.equal(calls[0][1][calls[0][1].indexOf('--title') + 1], input.title);
  const sha = 'a'.repeat(40);
  assert.deepEqual(commandFor({ ...common, operation: 'merge', number: 3, expectedHead: sha })[1].slice(-2), ['--match-head-commit', sha]);
  assert.throws(() => commandFor({ ...common, operation: 'merge', number: 3, expectedHead: undefined }), /expectedHead/);
});
test('review submits the chosen verdict and text using each forge CLI', () => {
  for (const provider of ['github', 'forgejo']) {
    const [, args] = commandFor({ ...common, provider, operation: 'review', number: 7, verdict: 'request-changes', body: 'Please fix.' });
    if (provider === 'github') { assert.ok(args.includes('--request-changes')); assert.ok(args.includes('Please fix.')); }
    else assert.deepEqual(JSON.parse(args[args.indexOf('--data') + 1]), { event: 'REQUEST_CHANGES', body: 'Please fix.', commit_id: common.expectedHead });
  }
  assert.throws(() => commandFor({ ...common, operation: 'review', number: 7, verdict: 'approve', body: '' }), /Review requires/);
});
test('review snapshot binds returned diff to a stable head and rejects races', async () => {
  const sha = 'a'.repeat(40), next = 'b'.repeat(40);
  const pr = { state: 'OPEN', headRefOid: sha, baseRefName: 'main', baseRefOid: 'c'.repeat(40) };
  const input = { ...common, operation: 'review-snapshot', number: 2 };
  let i = 0;
  const result = JSON.parse(await runOperation(input, { run: async () => [JSON.stringify(pr), 'diff content', JSON.stringify(pr)][i++] }));
  assert.equal(result.head, sha); assert.equal(result.diff, 'diff content'); assert.match(result.diffSha256, /^[a-f0-9]{64}$/);
  i = 0;
  await assert.rejects(runOperation(input, { run: async () => [JSON.stringify(pr), 'diff content', JSON.stringify({ ...pr, headRefOid: next })][i++] }), /changed/);
  i = 0;
  await assert.rejects(runOperation(input, { run: async () => [JSON.stringify(pr), 'diff content', JSON.stringify({ ...pr, baseRefOid: next })][i++] }), /changed/);
});
test('checked merge inspects readiness and pins reviewed head, without merging on blockers', async () => {
  const sha = 'a'.repeat(40);
  const input = { ...common, operation: 'checked-merge', number: 2, expectedHead: sha };
  const good = { state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', headRefOid: sha, baseRefOid: common.expectedBase, mergeStateStatus: 'CLEAN' };
  for (const patch of [{}, { headRefOid: 'b'.repeat(40) }, { isDraft: true }, { mergeable: 'UNKNOWN' }, { mergeStateStatus: 'BLOCKED' }, { state: 'CLOSED' }]) {
    const calls = [];
    const run = async (exe, args) => { calls.push(args); return calls.length === 1 ? JSON.stringify({ ...good, ...patch }) : 'merged'; };
    if (Object.keys(patch).length) {
      await assert.rejects(runOperation(input, { run }), /merge not attempted/);
      assert.equal(calls.length, 1);
    } else {
      assert.equal(await runOperation(input, { run }), 'merged');
      assert.equal(calls.length, 2);
      assert.ok(calls[1].includes('--match-head-commit'));
    }
  }
  let calls = 0;
  await assert.rejects(runOperation({ ...input, expectedBase: 'c'.repeat(40) }, { run: async () => { calls++; return JSON.stringify({ ...good, baseRefOid: 'd'.repeat(40) }); } }), /merge not attempted/);
  assert.equal(calls, 1);
  await assert.rejects(runOperation(input, { run: async () => 'not-json' }), /Cannot parse/);
});
test('rejects invalid targets and exposes Forgejo merge limitations', () => {
  assert.throws(() => commandFor({ ...common, operation: 'inspect', number: 0 }), /positive/);
  assert.throws(() => commandFor({ ...common, repo: '--bad/x', operation: 'inspect', number: 1 }), /repo/);
  assert.throws(() => commandFor({ ...common, operation: 'create', title: '-bad', body: 'b', head: 'h', base: 'm' }), /required/);
  const [, args] = commandFor({ ...common, provider: 'forgejo', operation: 'merge', number: 7, strategy: 'squash' });
  assert.deepEqual(JSON.parse(args[args.indexOf('--data') + 1]), { Do: 'squash', head_commit_id: common.expectedHead });
  assert.throws(() => commandFor({ ...common, provider: 'forgejo', operation: 'merge', number: 7, expectedBase: undefined }), /expectedBase/);
});

for(const status of ['wrong_account','missing_right','wrong_connector','unknown','verified']) test('exact assigned tea connector: '+status,async()=>{
  const input={...common,provider:'forgejo',expectedHost:'https://forge.example',operation:'review',number:7,body:'checked',verdict:'approve'};
  const reported=[],writes=[];
  const assignment={requirement:{capability:'forgejo.review',account:'reviewer',repository:input.expectedHost+'/'+(status==='wrong_connector'?'other/repo':input.repo)},report:s=>reported.push(s)};
  const run=async(exe,args)=>{
    if(args[0]==='logins')return JSON.stringify([{name:input.login,url:input.expectedHost,token:'private'}]);
    assert.equal(args[args.indexOf('--login')+1],input.login);
    if(args.includes('--method')){writes.push(args);return 'submitted';}
    if(args.at(-1)==='/user')return status==='unknown'?'invalid':JSON.stringify({login:status==='wrong_account'?'impostor':'reviewer'});
    if(args.at(-1)==='/repos/'+input.repo)return JSON.stringify({full_name:input.repo,permissions:{pull:true,push:status!=='missing_right'}});
    return JSON.stringify({state:'open',head:{sha:input.expectedHead},base:{sha:input.expectedBase}});
  };
  const result=runOperation(input,{assignment,run});
  if(status==='verified') assert.equal(await result,'submitted'); else await assert.rejects(result,/not verified/);
  assert.deepEqual(reported,[status]);assert.equal(writes.length,status==='verified'?1:0);
});
