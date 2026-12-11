import { readFile } from 'node:fs/promises';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const limit = 20;

// Read through the agent's existing AgentOS connection. Requests and credentials stay server-side.
export function agentOsTasks({ url, credentialFile, fetcher = fetch, read = readFile } = {}) {
  if (!url || !credentialFile) return undefined;
  let pending;
  async function load() {
    const credential = (await read(credentialFile, 'utf8')).trim();
    const signal = AbortSignal.timeout(6000);
    async function get(path) {
      const response = await fetcher(new URL(path, url), { headers: { authorization: `Bearer ${credential}` }, redirect: 'error', signal });
      if (!response.ok) throw Error(`AgentOS task feed: HTTP ${response.status}`);
      return response.json();
    }
    const { teams } = await get('/agent/teams');
    const pages = await Promise.all(teams.filter(team => uuid.test(team.id)).map(async team => {
      const path = `/agent/service/teams/${team.id}/tasks`;
      const { tasks, nextCursor } = await get(`${path}?limit=${limit}`);
      return { nextCursor, entries: tasks.filter(task => uuid.test(task.id)).map(task => ({ team, path, task })) };
    }));
    const recent = pages.flatMap(page => page.entries).sort((a, b) => Date.parse(b.task.created_at) - Date.parse(a.task.created_at));
    const orders = [];
    for (let index = 0; index < Math.min(limit, recent.length); index += 5) {
      orders.push(...await Promise.all(recent.slice(index, Math.min(index + 5, limit)).map(async ({ team, path, task }) => {
        const detail = await get(`${path}/${task.id}`);
        const agent = team.agents?.find(agent => agent.id === detail.assigned_agent_id);
        const run = detail.acceptance?.runId ? detail.runs?.find(run => run.runId === detail.acceptance.runId) : detail.runs?.[0];
        return {
          id: task.id, title: detail.title, status: detail.state,
          assignee: agent?.displayName ?? (detail.assigned_agent_id ? 'Unknown agent' : null),
          result: typeof run?.output === 'string' ? run.output.slice(0, 4000) : null,
          createdAt: task.created_at,
        };
      })));
    }
    return { orders, hasMore: recent.length > limit || pages.some(page => !!page.nextCursor) };
  }
  return () => pending ??= load().finally(() => { pending = undefined; });
}
