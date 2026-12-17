import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dispatcherPlugin } from '../src/dispatcher-plugin.ts';

test('one parent-scoped lookup exposes a stall without copying other executions', async () => {
  const row = {id:'worker', parent:'parent', status:'blocked', diagnosticCode:'worker-stalled', intent:{}, checkpoint:'historical'};
  const store = {
    list() { throw Error('unnecessary full ledger copy'); },
    findExecution: (match, parent) => parent === row.parent && match(row) ? row : undefined,
    dispatchViews: () => ({ worker:{phase:'blocked', stalledTool:'read', lastWorkerReportAt:42} }),
  };
  let tool, command;
  dispatcherPlugin(() => ({store})).activate({registerTool: t => tool=t, registerCommand: c => command=c});
  assert.equal(JSON.parse(await command.run('status worker', {sessionKey:'parent'})).tasks[0].dispatchStatus.stalledTool, 'read');
  assert.equal(JSON.parse(await command.run('status worker', {sessionKey:'foreign'})).total, 0);
  const run = async (sessionKey, field) => JSON.parse(await tool.execute({action:'status',id:'worker',field}, {sessionKey}));
  const task = (await run('parent')).tasks[0];
  assert.match(task.diagnostic,/repeated identical tool failures/);
  assert.equal(task.dispatchStatus.stalledTool,'read');
  assert.equal((await run('parent','result')).dispatchStatus.lastWorkerReportAt,42);
  assert.equal((await run('foreign')).total,0);
});

test('scheduler without a live claim overrides running on both status surfaces', async () => {
  const row = { id:'orphan', status:'running', requestId:'request' };
  const store = { list: () => [row], dispatchViews: () => ({orphan: {phase:'executing'}}) };
  const dispatchViews = (parent, ids) => {
    assert.equal(parent, 'parent'); assert.deepEqual(ids, ['orphan']);
    return { orphan: { phase:'unresolved', reason:'effects_unknown' } };
  };
  let tool, command;
  dispatcherPlugin(() => ({store, dispatchViews})).activate({registerTool: t => tool=t, registerCommand: c => command=c});
  const ctx = {sessionKey:'parent'};
  for (const raw of [await command.run('status', ctx), await tool.execute({action:'status',id:'orphan'}, ctx)]) {
    assert.equal(JSON.parse(raw).tasks[0].dispatchStatus.phase, 'unresolved');
  }
});

for (const status of ['running', 'paused', 'blocked', 'completed', 'cancelled']) {
  test(`field lookup exposes actual ${status} state even with an empty result`, async () => {
    const row = { id: 'worker', requestId: 'request', status, checkpoint: 'retained checkpoint',
      ...(status === 'paused' ? { diagnosticCode: 'runtime-failure' } : {}), restarts: 0 };
    let tool;
    dispatcherPlugin(() => ({ store: { list: () => [row] } })).activate({ registerTool: t => tool = t, registerCommand() {} });
    const result = JSON.parse(await tool.execute({ action: 'status', id: 'worker', field: 'result' }, { sessionKey: 'parent' }));
    assert.equal(result.status, status);
    assert.equal(result.resultAvailable, false);
    assert.equal(result.checkpointAvailable, true);
    assert.equal(result.totalChars, 0);
    assert.equal(result.text, '');
    if (status === 'paused') assert.match(result.diagnostic, /Strategy execution failed/);
  });
}
test('bounded field reads retain state without leaking raw failure prose or other fields', async () => {
  let tool;
  const row = { id: 'worker', requestId: 'request', status: 'blocked', recoveryReason: 'secret exception details',
    input: 'private unrelated input', checkpoint: 'private unrelated checkpoint', result: 'x'.repeat(9000) };
  dispatcherPlugin(() => ({ store: { list: () => [row] } })).activate({ registerTool: t => tool = t, registerCommand() {} });
  const raw = await tool.execute({ action: 'status', id: 'worker', field: 'result', charOffset: 8000 }, { sessionKey: 'parent' });
  const result = JSON.parse(raw);
  assert.equal(result.text.length, 1000); assert.equal(result.totalChars, 9000); assert.equal(result.nextCharOffset, null);
  assert.equal(result.resultAvailable, true); assert.equal(result.status, 'blocked');
  assert.doesNotMatch(raw, /secret exception|private unrelated/);
});
