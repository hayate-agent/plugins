import test from 'node:test';
import assert from 'node:assert/strict';
import { rejectKnownCredentials } from './evidence-credentials.mjs';

test('blocks configured credentials across target, prior commits and binary prepared evidence without disclosure', async () => {
  let calls = 0;
  const policy = rejectKnownCredentials(['example-secret'], async () => { calls++; return true; });
  for (const payload of [
    { target: { url: 'https://host/example-secret' } },
    { commitEvidence: [{ patch: '+example-secret' }] },
    { preparedEvidence: Buffer.from('binary\0example-secret\xff') },
    { worktreeEvidence: { untracked: [{ content: Buffer.from('example-secret') }] } },
  ]) assert.equal(await policy(payload), false);
  assert.equal(calls, 0);
});

test('delegates clean evidence to mandatory policy and respects cancellation', async () => {
  let calls = 0;
  const policy = rejectKnownCredentials([Buffer.from('secret')], async () => { calls++; return true; });
  const clean = { preparedEvidence: Buffer.from('safe') }; clean.self = clean;
  assert.equal(await policy(clean), true);
  const controller = new AbortController(); controller.abort();
  assert.equal(await policy(clean, controller.signal), false);
  assert.equal(calls, 1);
  assert.equal(await rejectKnownCredentials([], async () => false)(clean), false);
  assert.throws(() => rejectKnownCredentials([''], async () => true), /markers/);
  assert.throws(() => rejectKnownCredentials([], undefined), /policy/);
});
