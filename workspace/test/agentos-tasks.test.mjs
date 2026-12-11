import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agentOsTasks } from '../agentos-tasks.mjs';
import { workspaceRequest } from '../../agent-link/workspace-protocol.mjs';

const team = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const task = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const base = `/agent/service/teams/${team}/tasks`;

test('loads an existing task with the assigned agent and accepted result, without modifying AgentOS', async () => {
  const paths = [];
  const feed = agentOsTasks({ url: 'https://agentos.test', credentialFile: '/existing', read: async () => 'test-only', fetcher: async (url, options) => {
    assert.equal(options.headers.authorization, 'Bearer test-only');
    assert.equal(options.method, undefined);
    paths.push(url.pathname);
    switch (url.pathname) {
      case '/agent/teams': return Response.json({ teams: [{ id: team, agents: [{ id: 'moist', displayName: 'Moist' }] }] });
      case base: return Response.json({ tasks: [{ id: task, created_at: '2026-01-01' }] });
      case `${base}/${task}`: return Response.json({ id: task, title: 'Workspace check', state: 'done', assigned_agent_id: 'moist', acceptance: { runId: 'accepted' }, runs: [{ runId: 'other', output: 'Wrong' }, { runId: 'accepted', output: '47' }] });
      default: assert.fail(url.pathname);
    }
  } });
  const ws = { agentOsTasks: feed };
  const input = { action: 'agentos-tasks' }, access = { shareAgentOsTasks: true };
  await assert.rejects(workspaceRequest(ws, access, 'operator', 'streams', input, { inbound: true }), { status: 403 });
  await assert.rejects(workspaceRequest(ws, {}, 'operator', 'streams', input), { status: 403 });
  await assert.rejects(workspaceRequest(ws, access, 'peer', 'streams', input), { status: 403 });
  assert.deepEqual(paths, []);
  assert.deepEqual(await workspaceRequest(ws, access, 'operator', 'streams', input), {
    orders: [{ id: task, title: 'Workspace check', status: 'done', assignee: 'Moist', result: '47', createdAt: '2026-01-01' }], hasMore: false,
  });
  assert.deepEqual(paths, ['/agent/teams', base, `${base}/${task}`]);
});
