import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProvider } from './default-provider.mjs';

const payload = { snapshot: { root: '/repo' }, fingerprint: 'fingerprint' };

test('default provider obtains decisions from the registered service and uses discovered checks and reviewer', async () => {
  const seen = [];
  const decisions = {
    authorizeControl: async (...args) => { seen.push(['control', ...args]); return true; },
    authorizePaths: async (...args) => { seen.push(['paths', ...args]); return true; },
    authorizeEvidence: async (...args) => { seen.push(['evidence', ...args]); return true; },
  };
  const api = { services: { get: name => name === 'commit-and-push-decisions' ? { version: 1, implementation: decisions } : undefined }, executionContexts: {} };
  const provider = createDefaultProvider(api, { inspectSession: async (_ctx, key) => ({ root: `/repo/${key}` }), discoverChecks: async root => [{ file: root }], review: async data => ({ status: 'passed', reviewedFingerprint: data.fingerprint }) });
  assert.deepEqual(await provider.validationCommands({ sessionKey: 's' }), [{ file: '/repo/s' }]);
  assert.equal(await provider.authorizeControl('/repo', 's'), true);
  assert.equal(await provider.authorizePaths(payload.snapshot, ['a']), true);
  assert.equal(await provider.authorizeEvidence(payload), true);
  assert.equal((await provider.review(payload.snapshot, {}, undefined, payload.fingerprint)).reviewedFingerprint, payload.fingerprint);
  assert.deepEqual(seen.map(x => x[0]), ['control', 'paths', 'evidence']);
});

test('default reviewer receives effective host configuration and fails closed on invalid configuration', async () => {
  let options;
  const api = { services: { get: () => undefined }, config: { read: async file => {
    assert.equal(file, 'commit-and-push.json');
    return { reviewer: { model: 'p/first', fallbackModels: ['p/second'] } };
  } } };
  const reviewerFactory = value => { options = value; return async data => ({ status: 'passed', reviewedFingerprint: data.fingerprint }); };
  const provider = createDefaultProvider(api, { reviewerFactory });
  assert.equal((await provider.review(payload.snapshot, {}, undefined, payload.fingerprint)).reviewedFingerprint, payload.fingerprint);
  assert.deepEqual(options, { model: 'p/first', fallbackModels: ['p/second'] });
  api.config.read = async () => ({ reviewer: { unexpected: true } });
  await assert.rejects(provider.review(payload.snapshot, {}, undefined, payload.fingerprint), /configuration/);
  api.config.read = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
  await provider.review(payload.snapshot, {}, undefined, payload.fingerprint);
  assert.deepEqual(options, {});
  api.config.read = async () => { throw new Error('bad config'); };
  await assert.rejects(provider.review(payload.snapshot, {}, undefined, payload.fingerprint), /bad config/);
});

test('default provider rejects missing, incompatible, and negative decisions', async () => {
  for (const service of [undefined, { version: 2, implementation: { authorizeControl: () => true } }, { version: 1, implementation: { authorizeControl: () => false, authorizePaths: () => 'yes' } }]) {
    const provider = createDefaultProvider({ services: { get: () => service } });
    assert.equal(await provider.authorizeControl('/repo', 's'), false);
    assert.equal(await provider.authorizePaths({}, ['a']), false);
    assert.equal(await provider.authorizeEvidence(payload), false);
    await assert.rejects(provider.validationCommands({ sessionKey: 's' }), { code: 'COMMIT_AND_PUSH_DECISIONS_UNAVAILABLE' });
  }
});
