import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSnapshot } from './validation.mjs';

const snapshot = { root: '/repo', fingerprint: 'reviewed' };
const commands = [{ file: 'npm', args: ['test'], timeoutMs: 1000 }];
test('binds successful configured validation to the unchanged snapshot', async () => {
  const calls = [];
  const result = await validateSnapshot(snapshot, commands, { inspect: async () => snapshot, run: async (...args) => { calls.push(args); } });
  assert.deepEqual(result, { fingerprint: 'reviewed', count: 1 });
  assert.equal(calls.length, 1);
});
test('reports zero checks for an empty plan and still checks the snapshot', async () => {
  let runs = 0;
  const result = await validateSnapshot(snapshot, [], { inspect: async () => snapshot, run: async () => { runs++; } });
  assert.deepEqual(result, { fingerprint: 'reviewed', count: 0 });
  assert.equal(runs, 0);
  await assert.rejects(validateSnapshot(snapshot, [], { inspect: async () => ({ ...snapshot, fingerprint: 'changed' }) }), /changed/);
});
test('rejects missing commands, stale or mutated snapshots and command errors without leaking output', async () => {
  await assert.rejects(validateSnapshot(snapshot, undefined, {}), /configured validation/);
  let runs = 0;
  await assert.rejects(validateSnapshot(snapshot, commands, { inspect: async () => ({ ...snapshot, fingerprint: 'changed' }), run: async () => { runs++; } }), /changed/);
  assert.equal(runs, 0);
  let checks = 0;
  await assert.rejects(validateSnapshot(snapshot, commands, { inspect: async () => ++checks === 1 ? snapshot : { ...snapshot, fingerprint: 'changed' }, run: async () => {} }), /changed/);
  await assert.rejects(validateSnapshot(snapshot, commands, { inspect: async () => snapshot, run: async () => { throw new Error('secret'); } }), error => !error.message.includes('secret') && /failed/.test(error.message));
});
test('runs the validated command plan even if configuration changes during inspection', async () => {
  const configured = [{ file: 'npm', args: ['test'], timeoutMs: 1000 }];
  const calls = [];
  const result = await validateSnapshot(snapshot, configured, {
    inspect: async () => { configured[0].args[0] = 'other'; configured.push({ file: 'bad', args: [], timeoutMs: 1 }); return snapshot; },
    run: async (_root, command) => calls.push(command),
  });
  assert.deepEqual(calls, [{ file: 'npm', args: ['test'], timeoutMs: 1000 }]);
  assert.equal(result.count, 1);
});
test('validates the full command list before running any command', async () => {
  let runs = 0;
  await assert.rejects(validateSnapshot(snapshot, [...commands, { file: 'bad', args: ['\0'], timeoutMs: 1 }], { run: async () => { runs++; } }), /Invalid configured/);
  assert.equal(runs, 0);
});
