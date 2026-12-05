import test from 'node:test';
import assert from 'node:assert/strict';
import { createCommitAndPushProvider, registerCommitAndPushProvider } from './provider.mjs';

const capabilities = overrides => ({
  authorizeControl: async () => true, authorizePaths: async () => true,
  authorizeEvidence: async () => true, validationCommands: async () => [],
  review: async payload => ({ reviewedFingerprint: payload.fingerprint }), ...overrides,
});

test('requires all trusted capabilities and host registration', () => {
  assert.throws(() => createCommitAndPushProvider(capabilities({ review: undefined })), /capabilities/);
  assert.throws(() => registerCommitAndPushProvider({}, capabilities()), /registration/);
});

test('registers v1 provider, copies policy and forwards full payload to backend', async () => {
  let registered, observed;
  const paths = ['private'];
  const provider = registerCommitAndPushProvider({ registerService: (...args) => { registered = args; } }, capabilities({
    protectedPaths: paths, review: async (payload, signal) => { observed = { payload, signal }; return { reviewedFingerprint: payload.fingerprint }; },
  }));
  paths.push('later');
  assert.deepEqual(provider.protectedPaths, ['private']);
  assert.deepEqual(registered, ['commit-and-push-provider', 1, provider]);
  const signal = new AbortController().signal;
  const snapshot = {}, target = {}, commits = [], worktree = {}, tree = 'tree', preparedEvidence = Buffer.from('bytes');
  assert.deepEqual(await provider.review(snapshot, target, signal, 'fp', commits, worktree, tree, preparedEvidence), { reviewedFingerprint: 'fp' });
  assert.deepEqual(observed, { payload: { snapshot, target, fingerprint: 'fp', commits, worktree, tree, preparedEvidence }, signal });
});
