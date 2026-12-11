import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkspaceHTTP } from '../workspace-http.mjs';

function setup(authenticated = true) {
  let current = { enabled: false, time: '09:00' };
  const settings = { get: () => current, set: async patch => { if (patch.time === 'bad') throw Error('due.time must be HH:MM'); return (current = { ...current, ...patch }); } };
  const http = new WorkspaceHTTP(new Map([['work-items', { version: 1, implementation: { dueSettings: settings } }]]));
  const call = async (method, input) => {
    let response;
    await http.handle({ req: { method }, url: new URL('https://x.example/api/workspace/work-items/due'), body: async () => input, json: (_, status, value) => { response = { status, value }; }, operatorAuthenticated: () => authenticated });
    return response;
  };
  return call;
}

test('due settings route reads and writes through the plugin validator for authenticated operators', async () => {
  const call = setup();
  assert.equal((await call('GET')).value.settings.time, '09:00');
  assert.equal((await call('PUT', { enabled: true })).value.settings.enabled, true);
  await assert.rejects(call('PUT', { time: 'bad' }), error => error.status === 400);
});

test('due settings route refuses unauthenticated callers', async () => {
  await assert.rejects(setup(false)('GET'), error => error.status === 401);
});
