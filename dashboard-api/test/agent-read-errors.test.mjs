import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebUIChannel } from '../index.mjs';

const refused = reason => Object.assign(Error('Target refused the scoped request'), { reason });

test('workspace reads distinguish disconnected agents, refused reads and timeouts from failed sends', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'webui-read-errors-'));
  let failure;
  let calls = 0;
  const hub = { list: () => [], async request() { calls++; if (failure) throw failure; return { messages: [] }; } };
  const services = { get: name => name === 'agent-hub' ? { version: 1, implementation: hub } : undefined };
  const channel = new WebUIChannel({ home, port: 0, services });
  try {
    await channel.start(async () => {});
    const read = (capability, input, method = 'GET') => fetch(`${channel.url}/api/workspace/agents/remote/read?${new URLSearchParams({ capability, input: JSON.stringify(input) })}`, { method });
    const cases = [
      ['messages', { action: 'read', streamId: 's' }, refused('not-found'), 404, /no longer has/i],
      ['streams', { action: 'list' }, Error('Outbound agent disconnected; no work sent'), 503, /not connected/i],
      ['messages', { action: 'dashboard-tools', op: 'list' }, Error('Agent response timed out; outcome unknown'), 504, /read request in time/i],
      ['messages', { action: 'changes', streamId: 's', since: 0 }, refused('forbidden'), 403, /does not allow/i],
      ['messages', { action: 'read', streamId: 's' }, Error('internal credential detail'), 502, /could not read/i],
      ['streams', { action: 'list' }, Error('Agent/capability unavailable'), 404, /not available/i],
    ];
    for (const [capability, input, error, status, expected] of cases) {
      failure = error;
      const response = await read(capability, input);
      assert.equal(response.status, status, error.message);
      const body = await response.json();
      assert.match(body.error, expected);
      assert.doesNotMatch(body.error, /message ID|nothing was sent|before sending|internal credential detail/i);
    }
    assert.equal((await read('streams', { action: 'list' }, 'HEAD')).status, 404);
    assert.equal((await read('messages', { action: 'send' })).status, 405);
    assert.equal(calls, cases.length + 1, 'read failures are not replayed; invalid reads never reach the agent');
    failure = null;
    assert.equal((await read('streams', { action: 'list' })).status, 200);
  } finally {
    await channel.stop();
    await rm(home, { recursive: true, force: true });
  }
});
