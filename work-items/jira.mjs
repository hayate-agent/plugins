import { action, field, schema as s } from './contract.mjs';
import { collect, enc, fail, has, query, unsupported } from './http.mjs';

const select = 'summary,description,duedate,project,status,assignee,issuetype,creator';
const done = status => status?.statusCategory?.key === 'done';
const doc = text => ({ type: 'doc', version: 1, content: String(text).split('\n').map(line => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })) });
const flatten = node => typeof node === 'string' ? node : node?.text ?? (node?.content ?? []).map(flatten).join(node?.type === 'doc' ? '\n' : '');
const person = u => ({ id: u.accountId, name: u.displayName });
const isCustom = id => /^customfield_\d+$/.test(id);
function fieldType(meta) {
  const allowed = meta.allowedValues;
  if (Array.isArray(allowed) && allowed.length && allowed.every(v => typeof v?.id === 'string')) return s.obj({ id: { ...s.str, enum: allowed.map(o => o.id) } }, ['id']);
  if (meta.schema?.type === 'string') return s.long;
  if (meta.schema?.type === 'date') return { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
  if (meta.schema?.type === 'number') return { type: 'number' };
  return null;
}
const transitionField = (id, meta) => id === 'resolution' || id === 'assignee' ? (id === 'assignee' ? s.obj({ accountId: s.str }, ['accountId']) : fieldType(meta)) : id === 'summary' ? s.str : isCustom(id) ? fieldType(meta) : null;
const describeTransitions = rows => rows.flatMap(t => {
  const properties = {}; const required = []; const choices = {};
  for (const [id, meta] of Object.entries(t.fields ?? {})) {
    const type = transitionField(id, meta);
    if (!type) { if (meta.required && !meta.hasDefaultValue) return []; continue; }
    properties[id] = type;
    if (meta.required && !meta.hasDefaultValue) required.push(id);
    if (meta.allowedValues?.length) choices[id] = meta.allowedValues.filter(v => v?.id != null).map(v => ({ id: v.id, name: v.name ?? v.value }));
  }
  return [{ ...action(`jira.transition.${t.id}`, `${t.name} → ${t.to?.name ?? '?'}`, s.obj(properties, required)), destination: t.to?.name, completed: done(t.to), choices }];
});
const asset = value => String(value).replace(/[\\"]/g, '\\$&');
const issueRoute = a => `issue/${enc(a.task)}`;
export function jira(request, { site, defaultIssueTypeId } = {}) {
  const read = (a, route) => request(route, { signal: a.signal });
  const send = (a, route, method, body) => request(route, { signal: a.signal, method, body });
  const getRaw = a => read(a, `${issueRoute(a)}?fields=*all`);
  const customValues = f => Object.fromEntries(Object.entries(f).filter(([id]) => isCustom(id)).map(([id, value]) => [`jira.${id}`, value]));
  const mapTask = t => {
    const f = t.fields ?? {};
    return { id: t.id, title: f.summary, description: flatten(f.description), due: f.duedate, project: f.project?.id, completed: done(f.status), nativeStatus: f.status?.name, assignees: f.assignee?.accountId ? [f.assignee.accountId] : [], author: f.creator?.accountId, url: t.key ? `${site}/browse/${enc(t.key)}` : undefined, extra: customValues(f) };
  };
  const get = async a => mapTask(await getRaw(a));
  const mapProject = p => ({ id: p.id, title: p.name, url: p.key ? `${site}/browse/${enc(p.key)}` : undefined });
  const fields = a => ({ ...(has(a, 'title') ? { summary: a.title } : {}), ...(has(a, 'description') ? { description: a.description == null ? null : doc(a.description) } : {}), ...(has(a, 'due') ? { duedate: a.due } : {}), ...Object.fromEntries(Object.entries(a.extra ?? {}).map(([id, value]) => [id.slice(5), value])) });
  const offsetPages = (a, route, itemKey) => collect(0, async startAt => {
    const p = await read(a, `${route}${route.includes('?') ? '&' : '?'}${query({ startAt, maxResults: 50 })}`);
    const rows = itemKey ? p?.[itemKey] : p;
    return { rows, next: Array.isArray(rows) && rows.length && p.isLast !== true && (typeof p.total === 'number' ? startAt + rows.length < p.total : rows.length >= 50) ? startAt + rows.length : null };
  });
  const transitions = async a => describeTransitions((await read(a, `${issueRoute(a)}/transitions?expand=transitions.fields`)).transitions ?? []);
  const assignee = ids => { if (ids.length > 1) fail('invalid_input', 'Jira supports one assignee per issue'); return { accountId: ids[0] ?? null }; };
  const confirmed = async a => { try { return await get(a); } catch { fail('uncertain', 'Jira accepted the write; reading back the final state failed'); } };
  const transition = async (a, target) => {
    const before = await get(a);
    if (before.completed === target) return before;
    const candidates = (await transitions(a)).filter(t => t.completed === target);
    if (candidates.length !== 1 || candidates[0].input.required.length) fail('input_required', 'No unambiguous transition without required inputs; inspect task capabilities');
    await send(a, `${issueRoute(a)}/transitions`, 'POST', { transition: { id: candidates[0].id.slice('jira.transition.'.length) } }); return confirmed(a);
  };
  return {
    async list_tasks(a) {
      const jql = [a.project ? `project = "${asset(a.project)}"` : '', a.assignee ? `assignee = "${asset(a.assignee)}"` : '', a.completed === undefined ? '' : `statusCategory ${a.completed ? '=' : '!='} Done`].filter(Boolean).join(' AND ');
      // Enhanced JQL requires a bounded query even when the caller provides no filter.
      return (await collect('', async token => {
        const p = await read(a, `search/jql?${query({ jql: `${jql || 'created >= "1970-01-01"'} ORDER BY created DESC`, nextPageToken: token || undefined, fields: select, maxResults: 100 })}`);
        return { rows: p?.issues, next: p?.nextPageToken };
      })).map(mapTask);
    },
    get_task: get,
    async create_task(a) {
      if (!a.project || !defaultIssueTypeId) fail('input_required', 'Select a Jira project and configure a default issue type for the connection');
      const r = await send(a, 'issue', 'POST', { fields: { ...fields(a), project: { id: a.project }, issuetype: { id: defaultIssueTypeId }, ...(a.assignees?.length ? { assignee: assignee(a.assignees) } : {}) } });
      if (!r?.id) fail('uncertain', 'Jira did not return the created issue ID');
      return confirmed({ ...a, task: r.id });
    },
    async update_task(a) { const f = fields(a); if (Object.keys(f).length) { await send(a, issueRoute(a), 'PUT', { fields: f }); return confirmed(a); } return get(a); },
    complete_task: a => transition(a, true), reopen_task: a => transition(a, false),
    set_task_project: () => unsupported('Moving Jira issues across projects requires a dedicated bulk move workflow'),
    async set_task_assignees(a) { await send(a, `${issueRoute(a)}/assignee`, 'PUT', assignee(a.assignees)); return confirmed(a); },
    list_projects: async a => (await offsetPages(a, 'project/search', 'values')).map(mapProject),
    get_project: async a => mapProject(await read(a, `project/${enc(a.project)}`)),
    async list_assignable_users(a) {
      const scope = a.task ? { issueKey: (await getRaw(a)).key } : a.project ? { project: (await read(a, `project/${enc(a.project)}`)).key } : null;
      if (!scope) fail('input_required', 'Select a Jira project or issue');
      return (await offsetPages(a, `user/assignable/search?${query({ ...scope, query: a.text })}`)).filter(u => u.active !== false && u.accountId).map(person);
    },
    async describe(a) {
      const metadata = a.task ? (await read(a, `${issueRoute(a)}/editmeta`)).fields : a.project && defaultIssueTypeId ? Object.fromEntries((await offsetPages(a, `issue/createmeta/${enc(a.project)}/issuetypes/${enc(defaultIssueTypeId)}`, 'fields')).map(f => [f.fieldId ?? f.key, f])) : {};
      const extras = Object.entries(metadata ?? {}).filter(([id]) => isCustom(id)).map(([id, f]) => ({ ...field(`jira.${id}`, f.name, fieldType(f) ?? {}, Boolean(fieldType(f) && f.operations?.includes('set'))), required: !!f.required, ...(f.allowedValues?.length ? { choices: f.allowedValues.map(v => ({ id: v.id, name: v.value ?? v.name })) } : {}) }));
      return { unavailable: { set_task_project: 'Jira project moves require a dedicated bulk move workflow' }, fields: extras, actions: a.task ? [...await transitions(a), action('jira.add_comment', 'Add a comment', s.obj({ text: s.str }, ['text'])), action('jira.list_comments', 'Read comments', s.obj({}))] : [], limits: { assignees: 1 } };
    },
    async invoke_provider_action(a) {
      if (a.action === 'jira.add_comment') { const c = await send(a, `${issueRoute(a)}/comment`, 'POST', { body: doc(a.arguments.text) }); return { result: { id: c.id } }; }
      if (a.action === 'jira.list_comments') return { result: (await offsetPages(a, `${issueRoute(a)}/comment`, 'comments')).map(c => ({ id: c.id, text: flatten(c.body), createdAt: c.created })) };
      await send(a, `${issueRoute(a)}/transitions`, 'POST', { transition: { id: a.action.slice('jira.transition.'.length) }, ...(Object.keys(a.arguments).length ? { fields: a.arguments } : {}) }); return { task: await confirmed(a) };
    },
  };
}
