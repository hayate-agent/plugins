import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionStore } from './decision-store.mjs';

const state = { root: '/work', fingerprint: 'a'.repeat(64) };
const id = '1'.repeat(32);

test('requests are not approvals; approval binds session, root and fingerprint', () => {
  const store = createDecisionStore({ nonce: () => id });
  assert.equal(store.request(state, 's'), id);
  const shown = store.inspect(id, 's');
  assert.deepEqual(shown, state);
  shown.root = '/tampered';
  assert.deepEqual(store.inspect(id, 's'), state);
  assert.equal(store.inspect(id, 'other'), undefined);
  assert.equal(store.matches(state, 's'), false);
  assert.equal(store.approve(id, 'other'), false);
  assert.equal(store.approve(id, 's'), true);
  assert.equal(store.approve(id, 's'), false);
  assert.equal(store.matches(state, 's'), true);
  assert.equal(store.matches(state, 'other'), false);
  assert.equal(store.matches({ ...state, root: '/other' }, 's'), false);
  assert.equal(store.matches({ ...state, fingerprint: 'b'.repeat(64) }, 's'), false);
  store.revoke('s');
  assert.equal(store.matches(state, 's'), false);
});

test('rejects invalid and duplicate requests and clears pending on revoke', () => {
  const store = createDecisionStore({ nonce: () => id });
  assert.throws(() => store.request(state, ''), /Invalid/);
  assert.throws(() => store.request({ ...state, fingerprint: 'bad' }, 's'), /Invalid/);
  store.request(state, 's');
  assert.throws(() => store.request(state, 's'), /Invalid/);
  store.revoke('s');
  assert.equal(store.approve(id, 's'), false);
});
