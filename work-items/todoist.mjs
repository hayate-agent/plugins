import { action, field, schema as s } from './contract.mjs';
import { collect, enc, fail, has, patch, query } from './http.mjs';

const priority = { type: 'integer', minimum: 1, maximum: 4 };
const labels = s.array(s.str);
const mapTask = t => ({ id: t.id ?? t.task_id, title: t.content, description: t.description, project: t.project_id, due: t.due?.date?.slice(0, 10), completed: Boolean(t.checked || t.completed_at), assignees: t.responsible_uid ? [t.responsible_uid] : [], author: t.added_by_uid, url: t.url ?? `https://app.todoist.com/app/task/${enc(t.id ?? t.task_id)}`, extra: { 'todoist.priority': t.priority, 'todoist.labels': t.labels } });
const mapProject = p => ({ id: p.id, title: p.name, url: p.url });
const bodyFor = a => ({ ...patch(a, { title: 'content', description: 'description', due: 'due_date', project: 'project_id' }), ...(has(a, 'due') && a.due === null ? { due_date: undefined, due_string: 'no date' } : {}), ...patch(a.extra ?? {}, { 'todoist.priority': 'priority', 'todoist.labels': 'labels' }) });
const single = ids => { if (ids.length > 1) fail('invalid_input', 'Todoist supports one assignee per task'); return ids[0] ?? null; };
export function todoist(request, { historyDays = 30 } = {}) {
  const read = (a, route) => request(route, { signal: a.signal });
  const post = (a, route, body) => request(route, { method: 'POST', body, signal: a.signal });
  const pages = (a, route, filter = {}) => collect('', async cursor => {
    const page = await read(a, `${route}?${query({ ...filter, cursor: cursor || undefined, limit: 100 })}`);
    return { rows: page?.results ?? page?.items ?? (Array.isArray(page) ? page : undefined), next: page?.next_cursor };
  });
  const route = id => `tasks/${enc(id)}`;
  const completed = a => {
    const until = new Date(); const since = new Date(until.valueOf() - historyDays * 86400000);
    return pages(a, 'tasks/completed/by_completion_date', { project_id: a.project, since: since.toISOString(), until: until.toISOString() });
  };
  const get = async a => {
    try { return mapTask(await read(a, route(a.task))); }
    catch (e) {
      if (e.code !== 'not_found') throw e;
      const found = (await completed(a)).find(row => String(row.id ?? row.task_id) === a.task);
      if (!found) throw e;
      return { ...mapTask(found), completed: true };
    }
  };
  const change = async (a, suffix, body) => {
    const row = await post(a, `${route(a.task)}${suffix}`, body);
    if (row?.id) return mapTask(row);
    try { return await get(a); } catch { fail('uncertain', 'Todoist accepted the write; reading back the final state failed'); }
  };
  return {
    async list_tasks(a) {
      const filter = { project_id: a.project };
      const active = a.completed === true ? [] : await pages(a, 'tasks', filter);
      const done = a.completed === false ? [] : await completed(a);
      return [...active.map(mapTask), ...done.map(t => ({ ...mapTask(t), completed: true }))];
    },
    get_task: get,
    async create_task(a) { return mapTask(await post(a, 'tasks', { ...bodyFor(a), ...(a.assignees?.length ? { assignee_id: single(a.assignees) } : {}) })); },
    async update_task(a) { const body = bodyFor(a); return Object.keys(body).length ? mapTask(await post(a, route(a.task), body)) : get(a); },
    async complete_task(a) { const t = await get(a); if (!t.completed) await post(a, `${route(a.task)}/close`); return { ...t, completed: true }; },
    async reopen_task(a) {
      try { return mapTask(await read(a, route(a.task))); }
      catch (e) { if (e.code !== 'not_found') throw e; }
      return change(a, '/reopen');
    },
    set_task_project: a => change(a, '/move', { project_id: a.project }),
    set_task_assignees: a => change(a, '', { assignee_id: single(a.assignees) }),
    list_projects: async a => (await pages(a, 'projects')).map(mapProject),
    get_project: async a => mapProject(await read(a, `projects/${enc(a.project)}`)),
    create_project: async a => mapProject(await post(a, 'projects', { name: a.title })),
    async list_assignable_users(a) {
      const project = a.project ?? (a.task && (await get(a)).project);
      if (!project) fail('input_required', 'Select a Todoist project or task');
      return (await pages(a, `projects/${enc(project)}/collaborators`)).filter(u => !a.text || u.name?.toLowerCase().includes(a.text.toLowerCase())).map(u => ({ id: u.id, name: u.name }));
    },
    describe: ({ task }) => ({ fields: [field('todoist.priority', 'Todoist priority 1–4', priority), field('todoist.labels', 'Task labels', labels)], actions: task ? [
      action('todoist.add_comment', 'Add a task comment', s.obj({ text: s.str }, ['text'])), action('todoist.list_comments', 'Read task comments', s.obj({})),
    ] : [], limits: { assignees: 1, completedHistoryDays: historyDays } }),
    async invoke_provider_action(a) {
      if (a.action === 'todoist.list_comments') return { result: (await pages(a, 'comments', { task_id: a.task })).map(c => ({ id: c.id, text: c.content, createdAt: c.posted_at })) };
      const c = await post(a, 'comments', { task_id: a.task, content: a.arguments.text }); return { result: { id: c.id } };
    },
  };
}
