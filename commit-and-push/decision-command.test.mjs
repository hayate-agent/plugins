import test from 'node:test';
import assert from 'node:assert/strict';
import { createDecisionStore } from './decision-store.mjs';
import { registerDecisionCommand } from './decision-command.mjs';

test('an admin command can approve an API session request without transferring its decision', async () => {
  const id = '2'.repeat(32), state = { root: '/api-worktree', fingerprint: 'b'.repeat(64) };
  const store = createDecisionStore({ nonce: () => id });
  let command;
  registerDecisionCommand({ registerCommand: value => { command = value; } }, store);
  store.request(state, 'api-session');
  const admin = { sessionKey: 'console:local' };
  assert.equal(command.admin, true);
  assert.deepEqual(JSON.parse(await command.run(`show-request ${id}`, admin)).preview, state);
  assert.equal(store.matches(state, 'api-session'), false);
  assert.match(await command.run(`approve-request ${id}`, admin), /requesting session/);
  assert.equal(store.matches(state, 'api-session'), true);
  assert.equal(store.matches(state, admin.sessionKey), false);
  assert.match(await command.run(`approve-request ${id}`, admin), /unavailable/);
});

test('admin-only command records an explicit session-bound decision and revokes it', async () => {
  const id = '1'.repeat(32), state = { root: '/repo', fingerprint: 'a'.repeat(64) };
  const store = createDecisionStore({ nonce: () => id });
  let command;
  registerDecisionCommand({ registerCommand: value => { command = value; } }, store);
  assert.equal(command.admin, true);
  store.request(state, 's');
  assert.match(await command.run(`show ${id}`, { sessionKey: 'other' }), /unavailable/);
  const shown = JSON.parse(await command.run(`show ${id}`, { sessionKey: 's' }));
  assert.deepEqual(shown.preview, state);
  assert.match(shown.decision, /disclosed to the reviewer/);
  assert.match(await command.run(`approve ${id}`, { sessionKey: 'other' }), /not recorded/);
  assert.equal(store.matches(state, 's'), false);
  assert.match(await command.run(`approve ${id}`, { sessionKey: 's' }), /not a review/);
  assert.equal(store.matches(state, 's'), true);
  assert.match(await command.run(`approve ${id}`, { sessionKey: 's' }), /not recorded/);
  assert.match(await command.run('revoke', { sessionKey: 's' }), /revoked/);
  assert.equal(store.matches(state, 's'), false);
  assert.match(await command.run('approve invalid', { sessionKey: 's' }), /Usage/);
});
