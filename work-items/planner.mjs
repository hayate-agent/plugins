import { action, field, schema as s } from './contract.mjs';
import { collect, enc, fail, has, unsupported } from './http.mjs';

const priority = { type: 'integer', minimum: 0, maximum: 10 };
const progress = { type: 'integer', minimum: 0, maximum: 100 };
const mapper = (t, details) => ({ id: t.id, title: t.title, description: details?.description, due: t.dueDateTime?.slice(0, 10), project: t.planId, completed: t.percentComplete === 100, nativeStatus: String(t.percentComplete), assignees: Object.keys(t.assignments ?? {}), author: t.createdBy?.user?.id, url: `https://planner.cloud.microsoft/webui/plan/${enc(t.planId)}/view/board/task/${enc(t.id)}`, extra: { 'planner.priority': t.priority, 'planner.percent_complete': t.percentComplete, 'planner.bucket_id': t.bucketId } });
const profile = u => ({ id: u.id, name: u.displayName });
function assignmentPatch(before, after) {
  return Object.fromEntries([...Object.keys(before ?? {}).filter(k => !after.includes(k)).map(k => [k, null]), ...after.filter(k => !has(before ?? {}, k)).map(k => [k, { '@odata.type': '#microsoft.graph.plannerAssignment', orderHint: ' !' }])]);
}
const taskId = id => `planner/tasks/${enc(id)}`;
const planId = id => `planner/plans/${enc(id)}`;
const etag = (row) => row?.['@odata.etag'] ?? fail('provider_error', 'Graph did not supply a resource ETag');
export function planner(request, { groups = [], accountId } = {}) {
  const read = (a, path) => request(path, { signal: a.signal });
  const send = (a, path, method, body, row) => request(path, { signal: a.signal, method, body, headers: row ? { 'If-Match': etag(row), Prefer: 'return=representation' } : undefined });
  const all = (a, path) => collect(path, async cursor => { const p = await read(a, cursor); return { rows: p?.value, next: p?.['@odata.nextLink'] }; });
  const raw = a => read(a, taskId(a.task));
  const plan = p => ({ id: p.id, title: p.title });
  const get = async a => { const t = await raw(a); return mapper(t, await read(a, `${taskId(a.task)}/details`)); };
  const extra = (body, a) => { if (has(a.extra ?? {}, 'planner.priority')) body.priority = a.extra['planner.priority']; return body; };
  const update = async (a, before, body) => { if (Object.keys(body).length) await send(a, taskId(a.task), 'PATCH', body, before); return get(a); };
  async function principal(a) {
    const me = await read(a, 'me?$select=id');
    if (!me?.id || (accountId && me.id !== accountId)) fail('forbidden', 'Planner connection is not the configured Microsoft account');
    return me.id;
  }
  async function plans(a, mine) {
    const result = new Map();
    for (const group of groups) for (const p of await all(a, `groups/${enc(group)}/planner/plans`)) result.set(p.id, p);
    for (const id of new Set(mine.map(t => t.planId))) if (!result.has(id)) result.set(id, await read(a, planId(id)));
    return [...result.values()].map(plan);
  }
  return {
    async list_tasks(a) {
      if (a.project) return (await all(a, `${planId(a.project)}/tasks`)).map(t => mapper(t));
      const mine = await all(a, 'me/planner/tasks');
      const projects = await plans(a, mine);
      const rows = new Map(mine.map(t => [t.id, t]));
      for (const p of projects) for (const t of await all(a, `${planId(p.id)}/tasks`)) rows.set(t.id, t);
      return [...rows.values()].map(t => mapper(t));
    },
    get_task: get,
    async create_task(a) {
      if (!a.project) fail('input_required', 'Select a Planner plan');
      const body = extra({ planId: a.project, title: a.title }, a);
      if (a.due) body.dueDateTime = `${a.due}T00:00:00Z`;
      if (a.assignees?.length) body.assignments = assignmentPatch({}, a.assignees);
      const t = await send(a, 'planner/tasks', 'POST', body);
      if (!t?.id) fail('uncertain', 'Planner did not return the created task ID');
      if (a.description != null) {
        try { const d = await read(a, `${taskId(t.id)}/details`); await send(a, `${taskId(t.id)}/details`, 'PATCH', { description: a.description }, d); }
        catch { const error = mapper(t); return { ...error, warnings: ['Task created, but the description write was not confirmed. Read it before retrying.'] }; }
      }
      return mapper(t, { description: a.description });
    },
    async update_task(a) {
      const before = await raw(a); const body = extra({}, a);
      if (has(a, 'title')) body.title = a.title;
      if (has(a, 'due')) body.dueDateTime = a.due === null ? null : `${a.due}T00:00:00Z`;
      if (Object.keys(body).length) await send(a, taskId(a.task), 'PATCH', body, before);
      if (has(a, 'description')) {
        try { const d = await read(a, `${taskId(a.task)}/details`); await send(a, `${taskId(a.task)}/details`, 'PATCH', { description: a.description ?? '' }, d); }
        catch (e) { if (!Object.keys(body).length) throw e; return { ...mapper({ ...before, ...body }), warnings: ['Task fields updated, but description write was not confirmed. Read it before retrying.'] }; }
      }
      return get(a);
    },
    async complete_task(a) { const t = await raw(a); return update(a, t, t.percentComplete === 100 ? {} : { percentComplete: 100 }); },
    async reopen_task(a) { const t = await raw(a); return update(a, t, t.percentComplete === 100 ? { percentComplete: 0 } : {}); },
    async set_task_assignees(a) { const t = await raw(a); return update(a, t, { assignments: assignmentPatch(t.assignments, a.assignees) }); },
    set_task_project: () => unsupported('Moving a Planner task between plans'),
    async list_projects(a) { return plans(a, await all(a, 'me/planner/tasks')); },
    get_project: async a => plan(await read(a, planId(a.project))),
    async list_assignable_users(a) {
      const id = a.project ?? (a.task && (await raw(a)).planId);
      if (!id) fail('input_required', 'Select a Planner plan or task');
      const p = await read(a, planId(id));
      const group = p.container?.type === 'group' ? p.container.containerId : (!p.container ? p.owner : null);
      if (!group) unsupported('Directory lookup for this Planner container');
      return (await all(a, `groups/${enc(group)}/members/microsoft.graph.user?$select=id,displayName`)).map(profile).filter(u => !a.text || u.name?.toLowerCase().includes(a.text.toLowerCase()));
    },
    describe: async a => {
      const t = a.task ? await raw(a) : null;
      const buckets = t ? await all(a, `${planId(t.planId)}/buckets`) : [];
      return { unavailable: { set_task_project: 'Planner cannot move tasks between plans via this API' }, fields: [field('planner.priority', 'Planner priority', priority), field('planner.percent_complete', 'Percent complete; use the status action to write', progress, false)], actions: t ? [
        action('planner.set_progress', 'Set native progress', s.obj({ percent: progress }, ['percent'])),
        ...(buckets.length ? [action('planner.move_to_bucket', 'Move to a bucket in the current plan', s.obj({ bucket: { ...s.str, enum: buckets.map(b => b.id) } }, ['bucket'])),] : []),
      ] : [], options: { buckets: buckets.map(b => ({ id: b.id, title: b.name })) } };
    },
    async invoke_provider_action(a) {
      const t = await raw(a);
      return { task: await update(a, t, a.action === 'planner.set_progress' ? { percentComplete: a.arguments.percent } : { bucketId: a.arguments.bucket }) };
    },
    async list_my_assignments(a) { return { account: await principal(a), tasks: (await all(a, 'me/planner/tasks')).map(t => mapper(t)) }; },
  };
}
