// Central Work Items of a Hayate WebUI as a native connection of this plugin.
// The agent reaches a WebUI's central service as the MCP server `work-items-webui-<16 hex>` (written into mcp.json by
// the WebUI install step, with this agent's own grant). The host hands plugins those tools as `api.mcpTools`; this
// module finds every such server and adapts it to the provider-adapter interface, so the EXISTING registration,
// assignment polling and due dispatch of this plugin work on it in the agent backend, without any browser.
// One connection per WebUI instance: its id is the WebUI's own connection id (`webui-<hash>`), so references stay
// identical on both sides and two WebUIs never share a connection, tool name or reference.
import { createHash } from 'node:crypto';
import { WorkError, fail } from './http.mjs';

export const CENTRAL_SERVER = /^work-items-(webui-[0-9a-f]{16})$/;
const DISCOVER = /^mcph_[0-9a-f]{16}_work_items_webui_([0-9a-f]{16})_/;
const PAGE = 25 /* pages stay below the host's 180 kB dashboard tool result limit */, MAX_ROWS = 5000;

/** Same pure name function as core `dashboardToolName` (src/mcp-management.ts): the name of one (server, tool) pair. */
export function dashboardToolName(server, tool) {
  const word = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/;
  const plain = `mcp__${server}__${tool}`;
  if (word.test(server) && word.test(tool) && plain.length <= 80) return plain;
  const hash = createHash('sha256').update(`${server.length}:${server}\0${tool}`).digest('hex').slice(0, 16);
  return `mcph_${hash}_${`${server}_${tool}`.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 50)}`;
}

/** Central WebUI connections currently exposed to this agent: [{ id, server, names: op -> tool name }]. */
export async function discoverCentral(mcpTools, ops) {
  const listed = new Set((await mcpTools.list()).map(t => t?.name).filter(n => typeof n === 'string'));
  const found = new Map();
  for (const name of listed) {
    const hex = DISCOVER.exec(name)?.[1]; if (!hex || found.has(hex)) continue;
    const server = `work-items-webui-${hex}`;
    // Only the exact (server, tool) pairs count; a hash-prefix look-alike of another server never matches.
    const names = Object.fromEntries(ops.map(op => [op, dashboardToolName(server, op)]).filter(([, n]) => listed.has(n)));
    if (names.list_tasks && names.describe_capabilities) found.set(hex, { id: `webui-${hex}`, server, names });
  }
  return [...found.values()];
}

const b64 = value => Buffer.from(String(value)).toString('base64url');
/** Remote tool errors carry the plugin result `{ ok: false, error: { code, message } }`; keep code and message. */
function remoteError(error) {
  if (error instanceof WorkError) return error;
  let parsed; try { parsed = JSON.parse(error?.message ?? ''); } catch { /* not a tool result */ }
  const e = parsed?.error;
  return typeof e?.code === 'string' ? new WorkError(e.code, String(e.message ?? 'Central Work Items request failed'))
    : new WorkError('unavailable', 'Central Work Items of the WebUI are not reachable');
}

/** Provider adapter for one central WebUI connection; every call goes through the agent's own MCP grant. */
export function centralAdapter(mcpTools, { id, names }) {
  const ref = (kind, value) => `${kind}.${id}.${b64(value)}`;
  const raw = (value, kind) => {
    if (value == null) return null;
    const [type, connection, encoded, ...rest] = String(value).split('.');
    if (type !== kind || connection !== id || !encoded || rest.length) fail('provider_error', 'Foreign reference from the central WebUI');
    return Buffer.from(encoded, 'base64url').toString();
  };
  const call = async (op, args, signal) => {
    if (!names[op]) fail('unsupported', `${op} is not available on this connection`);
    let result;
    try { result = await mcpTools.call(names[op], args, { signal }); } catch (e) { throw remoteError(e); }
    if (!result || typeof result !== 'object' || result.ok !== true) throw remoteError({ message: JSON.stringify(result ?? {}) });
    return result;
  };
  const row = t => ({ id: raw(t.ref, 'task'), title: t.title, description: t.description ?? null, due: t.due ?? null, completed: t.completed === true,
    nativeStatus: t.nativeStatus ?? null, project: raw(t.project, 'project'), assignees: (t.assignees ?? []).map(u => raw(u, 'user')),
    author: t.author ?? null, url: t.url ?? null, extra: t.extra ?? {}, ...(t.warnings?.length ? { warnings: t.warnings } : {}) });
  const projectRow = p => ({ id: raw(p.ref, 'project'), title: p.title, ...(p.url ? { url: p.url } : {}) });
  const taskOp = op => async ({ task, signal, connection: _c, ...rest }) => row((await call(op, { task: ref('task', task), ...rest }, signal)).task);
  const pages = async (input, signal) => {
    const out = [];
    for (let offset = 0; out.length < MAX_ROWS;) {
      const page = await call('list_tasks', { ...input, connection: id, limit: PAGE, offset }, signal);
      if (page.partial) fail('unavailable', 'Central Work Items answered only partially');
      out.push(...page.tasks.map(row));
      if (page.nextOffset == null) break; offset = page.nextOffset;
    }
    return out;
  };
  let account;
  const describe = async ({ task, project, signal } = {}) => {
    const { ok: _ok, connection: _c, ...description } = await call('describe_capabilities', { connection: id, ...(task ? { task: ref('task', task) } : {}), ...(project ? { project: ref('project', project) } : {}) }, signal);
    if (!task && !project && typeof description.account === 'string') account = description.account;
    return description;
  };
  return {
    status: 'ready',
    list_tasks: ({ completed, assignee, project, signal }) => pages({ ...(completed === undefined ? {} : { completed }), ...(assignee ? { assignee: ref('user', assignee) } : {}), ...(project ? { project: ref('project', project) } : {}) }, signal),
    /** This agent's own open assignments on THIS WebUI; the account is the caller identity the WebUI reports for the grant. */
    async list_my_assignments({ signal } = {}) {
      if (!account) await describe({ signal });
      if (!account) fail('unsupported', 'The central WebUI does not report the calling account');
      return { account, tasks: await pages({ completed: false, assignee: ref('user', account) }, signal) };
    },
    get_task: taskOp('get_task'),
    list_projects: async ({ signal }) => (await call('list_projects', { connection: id }, signal)).projects.map(projectRow),
    get_project: async ({ project, signal }) => projectRow((await call('get_project', { project: ref('project', project) }, signal)).project),
    create_project: async ({ title, signal }) => projectRow((await call('create_project', { connection: id, title }, signal)).project),
    list_assignable_users: async ({ text, signal }) => (await call('list_assignable_users', { connection: id, ...(text ? { text } : {}) }, signal)).users.map(u => ({ id: raw(u.ref, 'user'), name: u.name })),
    create_task: async ({ project, assignees, title, description, due, extra, signal }) => row((await call('create_task', { connection: id, title,
      ...(project ? { project: ref('project', project) } : {}), ...(assignees ? { assignees: assignees.map(u => ref('user', u)) } : {}),
      ...(description !== undefined ? { description } : {}), ...(due !== undefined ? { due } : {}), ...(extra ? { extra } : {}) }, signal)).task),
    update_task: taskOp('update_task'),
    set_task_project: async ({ task, project, signal }) => row((await call('set_task_project', { task: ref('task', task), project: ref('project', project) }, signal)).task),
    set_task_assignees: async ({ task, assignees, signal }) => row((await call('set_task_assignees', { task: ref('task', task), assignees: assignees.map(u => ref('user', u)) }, signal)).task),
    complete_task: taskOp('complete_task'),
    reopen_task: taskOp('reopen_task'),
    describe,
    async invoke_provider_action({ task, project, action, arguments: args, signal }) {
      const result = await call('invoke_provider_action', { ...(task ? { task: ref('task', task) } : { connection: id }), ...(project ? { project: ref('project', project) } : {}), action, arguments: args }, signal);
      return { ...(result.task ? { task: row(result.task) } : {}), ...(result.result !== undefined ? { result: result.result } : {}) };
    },
  };
}

/**
 * Keeps the registered central connections equal to what the agent's MCP configuration exposes now.
 * A failed discovery changes nothing: it is not an empty result, so no connection is dropped on a transient error.
 */
export function centralConnections({ items, mcpTools, ops, log = () => {}, maxAgeMs = 600_000 /* discovery opens every configured MCP server; not more often than this */, now = Date.now }) {
  const registered = new Map(); let running, refreshedAt = -Infinity;
  async function refresh() {
    if (!mcpTools) return [...registered.keys()];
    running ??= (async () => {
      let found;
      try { found = await discoverCentral(mcpTools, ops); } catch (e) { log(`central Work Items discovery failed: ${e?.message ?? e}`); return [...registered.keys()]; }
      refreshedAt = now();
      const ids = new Set(found.map(c => c.id));
      for (const [id, entry] of registered) if (!ids.has(id) || entry.names !== JSON.stringify(found.find(c => c.id === id).names)) { entry.unregister(); registered.delete(id); }
      for (const c of found) {
        if (registered.has(c.id)) continue;
        try { registered.set(c.id, { names: JSON.stringify(c.names), unregister: items.register({ id: c.id, provider: 'webui', label: `WebUI ${c.id}`, adapter: centralAdapter(mcpTools, c) }) }); }
        catch { log(`central Work Items connection ${c.id} conflicts with a configured connection; skipped`); }
      }
      return [...registered.keys()];
    })().finally(() => { running = undefined; });
    return running;
  }
  /** For tool calls: refresh at most once per maxAgeMs; a failure never blocks the local connections. */
  const fresh = () => now() - refreshedAt < maxAgeMs ? Promise.resolve() : refresh().catch(() => {});
  return { refresh, fresh, ids: () => [...registered.keys()], stop() { for (const entry of registered.values()) entry.unregister(); registered.clear(); } };
}
