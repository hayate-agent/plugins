import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebUIChannel } from '../index.mjs';
import { Workspace } from '../../workspace/service.mjs';

// An agent's OWN dashboard (Peter) lists what the agent does in a chat and what one step asked and answered - the same records a relayed agent
// answers over the link. Before this, the Agents panel only existed for relayed agents.
const tool = (phase, name, extra = {}) => ({ type: 'tool', phase, name, ...extra });
async function fixture(t, { localAgent = true, withWork = true } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'local-work-'));
  const workspace = new Workspace({ home, cwd: home, executionContexts: { async bind() {} } });
  await workspace.open(); await workspace.channel.start(async () => {});
  // An agent whose workspace has no work list (older plugin): only what a chat needs, without `work` and `step`.
  const implementation = withWork ? workspace : { snapshot: (...args) => workspace.snapshot(...args), stream: (...args) => workspace.stream(...args) };
  const channel = new WebUIChannel({ home, port: 0, localAgent, services: { get: name => name === 'workspaces' ? { version: 1, implementation } : undefined } });
  await channel.start(async () => {});
  t.after(async () => { await channel.stop(); await workspace.stop(); await rm(home, { recursive: true, force: true }); });
  const get = route => fetch(channel.url + '/api/workspace' + route);
  const stream = await workspace.createStream('operator', { title: 'Work' });
  return { workspace, channel, get, stream, to: { target: stream.id } };
}

test('own dashboard: capabilities announce the work routes, the list and one step answer, everything bounded and read-only', async t => {
  const f = await fixture(t);
  const caps = await (await f.get('/capabilities')).json();
  assert.equal(caps['local-work-v1'], 1); assert.equal(caps['local-work-step-v1'], 1);
  assert.deepEqual(await (await f.get(`/streams/${f.stream.id}/work`)).json(), { records: [], total: 0 }, 'an idle chat has no work');
  await f.workspace.submit('operator', f.stream.id, { id: '55555555-5555-4555-8555-555555555555', text: 'Run the tests' });
  await f.workspace.channel.typing(f.to, true);
  f.workspace.channel.turnEvent(f.to, tool('start', 'bash', { callId: 'b', detail: JSON.stringify({ command: 'npm test' }) }));
  const listed = await (await f.get(`/streams/${f.stream.id}/work`)).json();
  assert.equal(listed.records[0].state, 'active'); assert.deepEqual(listed.records[0].tasks.map(task => [task.id, task.label, task.state]), [['b', 'bash: npm test', 'running']]);
  const step = await f.get(`/streams/${f.stream.id}/work-step?run=turn&call=b`);
  assert.equal(step.status, 200); assert.match(step.headers.get('cache-control') ?? '', /no-store|^$/);
  assert.deepEqual(await step.json(), { id: 'b', label: 'bash: npm test', state: 'running', input: 'npm test', output: '', truncated: false });
  // Refusals: a gone step, an oversized id, a chat that does not exist, a write method.
  assert.equal((await f.get(`/streams/${f.stream.id}/work-step?run=turn&call=nope`)).status, 404);
  assert.equal((await f.get(`/streams/${f.stream.id}/work-step?run=turn&call=${'c'.repeat(81)}`)).status, 404);
  assert.equal((await f.get(`/streams/${f.stream.id}/work-step?run=${'r'.repeat(61)}&call=b`)).status, 404);
  assert.equal((await f.get(`/streams/${f.stream.id}/work-step`)).status, 404);
  assert.ok((await f.get('/streams/not-a-stream/work')).status >= 400);
  assert.ok((await f.get('/streams/not-a-stream/work-step?run=turn&call=b')).status >= 400);
  const post = await fetch(f.channel.url + `/api/workspace/streams/${f.stream.id}/work`, { method: 'POST', headers: { Origin: f.channel.url, 'X-Hayate-WebUI': '1', 'Content-Type': 'application/json' }, body: '{}' });
  assert.ok(post.status >= 400, 'work is read-only');
});

test('own dashboard: an agent without a work list does not announce the routes; a dashboard without a local agent refuses them', async t => {
  const old = await fixture(t, { withWork: false });
  const caps = await (await old.get('/capabilities')).json();
  assert.equal(caps['local-work-v1'], null); assert.equal(caps['local-work-step-v1'], null);
  assert.equal((await old.get(`/streams/${old.stream.id}/work`)).status, 409);
  const none = await fixture(t, { localAgent: false });
  assert.equal((await (await none.get('/capabilities')).json())['local-work-v1'], null);
  assert.equal((await none.get(`/streams/${none.stream.id}/work`)).status, 409);
});
