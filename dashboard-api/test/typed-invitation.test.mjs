import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AgentRelay } from '../../agent-link/websocket-relay.mjs';
import { WorkspaceHTTP } from '../workspace-http.mjs';
test('actual invitation HTTP routes advertise types and return matching complete setup without manual config', async t => {
 const home = await mkdtemp(path.join(os.tmpdir(), 'typed-invite-')); t.after(() => rm(home, { recursive: true, force: true }));
 const relay = new AgentRelay({ home, origin: 'https://dash.example.org' }); await relay.open({ listen: false }); t.after(() => relay.stop());
 const http = new WorkspaceHTTP(new Map([['agent-link-relay', { version: 1, implementation: relay }]]));
 const invoke = async (method, input) => {
  let response;
  await http.handle({ req: { method }, url: new URL('https://dash.example.org/api/workspace/agent-relay'), principal: 'operator', body: async () => input, json: (_, status, value) => { response = { status, value }; } });
  return response;
 };
 assert.deepEqual((await invoke('GET')).value.agentTypes, ['hayate', 'pi', 'hermes']);
 for (const agentType of ['hayate', 'pi', 'hermes']) {
  const { status, value } = await invoke('POST', { name: 'Selected host', agentType });
  assert.equal(status, 201); assert.equal(value.agentType, agentType); assert.ok(value.prompt.includes(value.code)); assert.ok(value.prompt.includes('https://dash.example.org'));
  if (agentType !== 'hayate') assert.ok(value.prompt.includes(`npm run ${agentType}:pair`));
 }
 await assert.rejects(invoke('POST', { name: 'host', agentType: 'invalid' }), /Invalid outbound invitation/);
 assert.equal(relay.store.read().invitations.length, 3);
});
