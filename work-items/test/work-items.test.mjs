import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import plugin from '../index.mjs';
import { Store } from '../../shared/store.mjs';
import { WorkItems } from '../contract.mjs';
import { Assignments } from '../assignments.mjs';
import { client, fail } from '../http.mjs';
import { todoist } from '../todoist.mjs';
import { planner } from '../planner.mjs';
import { jira } from '../jira.mjs';

async function directory(t) { const d = await mkdtemp(path.join(os.tmpdir(), 'work-items-')); t.after(() => rm(d, { recursive: true, force: true })); return d; }
const context = { sessionKey: 'test' };
async function host(t, home, entries = []) {
  const tools = new Map(), services = new Map(entries), channels = new Map(); const stops = [];
  await plugin.activate({ home, services, foregroundWork: f => f(), registerService: (n, version, implementation) => services.set(n, { version, implementation }), registerTool: t => tools.set(t.name, t), registerChannel: c => channels.set(c.name, c), onStop: cb => stops.push(cb) });
  const stop = async () => { while (stops.length) await stops.pop()(); }; t.after(stop);
  return { tools, services, channels, stop, run: async (name, args = {}) => JSON.parse(await tools.get(`plugin_work_items_${name}`).execute(args, context)) };
}

test('loads in Hayate-shaped host; internal projects, assignees, extras and state survive restart', async t => {
  const home = await directory(t); const h = await host(t, home);
  const { project } = await h.run('create_project', { title: 'Release' });
  const { users } = await h.run('list_assignable_users', { project: project.ref });
  const { task } = await h.run('create_task', { title: 'Prepare release', project: project.ref, assignees: [users[0].ref] });
  assert.deepEqual(task.assignees, [users[0].ref]);
  assert.equal((await h.run('list_tasks', { project: project.ref, assignee: users[0].ref })).tasks.length, 1);
  assert.equal((await h.run('describe_capabilities', { task: task.ref })).actions.length, 3);
  assert.equal((await h.run('invoke_provider_action', { task: task.ref, action: 'internal.set_status', arguments: { status: 'invalid' } })).error.code, 'invalid_input');
  assert.equal((await h.run('invoke_provider_action', { task: task.ref, action: 'internal.set_status', arguments: { status: 'in_progress' } })).task.nativeStatus, 'in_progress');
  await h.run('invoke_provider_action', { task: task.ref, action: 'internal.add_comment', arguments: { text: 'Ready to review' } });
  assert.equal((await h.run('complete_task', { task: task.ref })).task.completed, true);
  await h.stop();
  const restarted = await host(t, home);
  assert.equal((await restarted.run('get_task', { task: task.ref })).task.completed, true);
  assert.equal((await restarted.run('reopen_task', { task: task.ref })).task.completed, false);
  assert.deepEqual((await restarted.run('set_task_assignees', { task: task.ref, assignees: [] })).task.assignees, []);
  assert.equal((await restarted.run('invoke_provider_action', { task: task.ref, action: 'internal.list_comments', arguments: {} })).result[0].text, 'Ready to review');
});

test('all four providers configured in one host; add and remove a fifth without a new tool', async t => {
  const home = await directory(t);
  await writeFile(path.join(home, 'work-items.json'), JSON.stringify({ assignmentPollSeconds: 0, connections: [
    { id: 'todo', provider: 'todoist', credential: 'todo' }, { id: 'plan', provider: 'planner', credential: 'plan' }, { id: 'issues', provider: 'jira', site: 'https://acme.atlassian.net', email: 'account@example.org', credential: 'jira' },
  ] }));
  const h = await host(t, home, [['credentials', { version: 1, implementation: { withSecret() { throw Error('Not used for discovery'); } } }]]);
  assert.deepEqual((await h.run('list_providers')).providers.map(p => p.provider), ['internal', 'todoist', 'planner', 'jira']);
  const service = h.services.get('work-items'); assert.equal(service.version, 1);
  const before = h.tools.size;
  const drop = service.implementation.registerConnection({ id: 'fifth', provider: 'new', adapter: { list_tasks: () => [{ id: 'one', title: 'Fifth', completed: false }] } });
  assert.equal((await h.run('list_tasks', { connection: 'fifth' })).tasks[0].title, 'Fifth');
  assert.deepEqual((await h.run('list_projects', { connection: 'fifth' })).projects, []);
  assert.equal(h.tools.size, before); drop(); assert.equal((await h.run('list_providers')).providers.length, 4);
});

const todoRow = { id: '1', content: 'Todo', project_id: 'p', checked: false, responsible_uid: 'person' };
test('Todoist maps projects, collaborators, close/reopen, validation and comment actions', async () => {
  const row = { ...todoRow }; const requests = [];
  const request = async (url, opts = {}) => {
    requests.push([url, opts]);
    if (url.startsWith('projects/p/collaborators?')) return { results: [{ id: 'person', name: 'Alex' }] };
    if (url.startsWith('projects?')) return { results: [{ id: 'p', name: 'Inbox' }] };
    if (url.startsWith('tasks?')) return { results: [row] };
    if (url === 'tasks/1/close') { row.checked = true; return null; }
    if (url === 'tasks/1/reopen') { row.checked = false; return null; }
    if (url.startsWith('tasks/completed/by_completion_date?')) return { items: row.checked ? [row] : [] };
    if (url === 'tasks/1') { if (row.checked && !opts.method) fail('not_found', 'Active task not found'); if (opts.method) { if ('priority' in opts.body) row.priority = opts.body.priority; if ('assignee_id' in opts.body) row.responsible_uid = opts.body.assignee_id; } return row; }
    if (url === 'comments') return { id: 'comment' };
    throw Error(`Unexpected ${url}`);
  };
  const service = new WorkItems(); service.register({ id: 'one', provider: 'todoist', adapter: todoist(request) });
  const run = (k, a) => service.run(k, a);
  const { tasks: [task] } = await run('list_tasks', { completed: false });
  const { users: [user] } = await run('list_assignable_users', { task: task.ref });
  assert.equal(user.name, 'Alex'); assert.equal((await run('list_projects', {})).projects[0].title, 'Inbox');
  assert.equal((await run('complete_task', { task: task.ref })).task.completed, true);
  assert.equal((await run('get_task', { task: task.ref })).task.completed, true);
  assert.equal((await run('reopen_task', { task: task.ref })).task.completed, false);
  assert.deepEqual((await run('set_task_assignees', { task: task.ref, assignees: [] })).task.assignees, []);
  await assert.rejects(run('update_task', { task: task.ref, extra: { 'todoist.priority': 0 } }), { code: 'invalid_input' });
  assert.equal((await run('update_task', { task: task.ref, extra: { 'todoist.priority': 3 } })).task.extra['todoist.priority'], 3);
  assert.deepEqual((await run('invoke_provider_action', { task: task.ref, action: 'todoist.add_comment', arguments: { text: 'Hi' } })).result, { id: 'comment' });
  assert(requests.some(([url, opts]) => url === 'tasks/1' && opts.method === 'POST' && opts.body.assignee_id === null));
});

test('Planner sends ETags and an assignment delta; moves via discovered bucket action', async () => {
  const row = { id: 't', title: 'Plan task', planId: 'p', bucketId: 'b1', percentComplete: 0, assignments: { old: {} }, '@odata.etag': 'W/"t"' };
  const request = async (url, opts = {}) => {
    if (url === 'me/planner/tasks') return { value: [row] };
    if (url === 'planner/plans/p') return { id: 'p', title: 'Plan', container: { type: 'group', containerId: 'g' } };
    if (url === 'planner/plans/p/tasks') return { value: [row] };
    if (url === 'planner/plans/p/buckets') return { value: [{ id: 'b2', name: 'Review' }] };
    if (url.startsWith('groups/g/members/')) return { value: [{ id: 'new', displayName: 'Alex' }] };
    if (url === 'planner/tasks/t/details') return { description: 'Details', '@odata.etag': 'W/"d"' };
    if (url === 'planner/tasks/t' && opts.method === 'PATCH') {
      assert.equal(opts.headers['If-Match'], 'W/"t"');
      if (opts.body.assignments) { assert.equal(opts.body.assignments.old, null); assert.equal(opts.body.assignments.new['@odata.type'], '#microsoft.graph.plannerAssignment'); row.assignments = { new: {} }; }
      else Object.assign(row, opts.body);
      return row;
    }
    if (url === 'planner/tasks/t') return row;
    throw Error(`Unexpected ${url}`);
  };
  const service = new WorkItems(); service.register({ id: 'one', provider: 'planner', adapter: planner(request) });
  const run = (k, a) => service.run(k, a);
  const { projects: [project] } = await run('list_projects', {});
  const { tasks: [task] } = await run('list_tasks', { project: project.ref });
  const { users: [user] } = await run('list_assignable_users', { task: task.ref });
  assert.equal((await run('set_task_assignees', { task: task.ref, assignees: [user.ref] })).task.assignees[0], user.ref);
  const d = await run('describe_capabilities', { task: task.ref }); assert(!d.operations.includes('set_task_project'));
  await assert.rejects(run('invoke_provider_action', { task: task.ref, action: 'planner.move_to_bucket', arguments: { bucket: 'other-plan' } }), { code: 'invalid_input' });
  assert.equal((await run('invoke_provider_action', { task: task.ref, action: 'planner.move_to_bucket', arguments: { bucket: 'b2' } })).task.extra['planner.bucket_id'], 'b2');
  assert.equal((await run('complete_task', { task: task.ref })).task.completed, true);
});

test('Jira exposes workflow actions and safe custom fields; never guesses an ambiguous completion', async () => {
  const status = (name, key) => ({ name, statusCategory: { key } });
  const issue = { id: '1', key: 'P-1', fields: { summary: 'Issue', project: { id: 'p' }, status: status('Open', 'new') } };
  const steps = [{ id: '10', name: 'Review', to: status('In Review', 'indeterminate') }, { id: '12', name: 'Close', to: status('Closed', 'done') }, { id: '13', name: 'Reject', to: status('Rejected', 'done') }];
  const request = async (url, opts = {}) => {
    if (url.startsWith('search/jql?')) return { issues: [issue] };
    if (url === 'issue/1?fields=*all') return issue;
    if (url === 'issue/1/editmeta') return { fields: { customfield_42: { name: 'Estimate', schema: { type: 'number' }, operations: ['set'] } } };
    if (url === 'issue/1/transitions?expand=transitions.fields') return { transitions: steps };
    if (url === 'issue/1/transitions') { issue.fields.status = steps.find(s => s.id === opts.body.transition.id).to; return null; }
    if (url === 'issue/1') { Object.assign(issue.fields, opts.body.fields); return null; }
    throw Error(`Unexpected ${url}`);
  };
  const service = new WorkItems(); service.register({ id: 'one', provider: 'jira', adapter: jira(request, { site: 'https://acme.atlassian.net' }) });
  const run = (k, a) => service.run(k, a);
  const { tasks: [task] } = await run('list_tasks', {});
  await assert.rejects(run('complete_task', { task: task.ref }), { code: 'input_required' });
  const d = await run('describe_capabilities', { task: task.ref });
  assert.equal(d.actions.find(a => a.destination === 'In Review').id, 'jira.transition.10');
  await assert.rejects(run('update_task', { task: task.ref, extra: { 'jira.customfield_42': '5' } }), { code: 'invalid_input' });
  assert.equal((await run('update_task', { task: task.ref, extra: { 'jira.customfield_42': 5 } })).task.extra['jira.customfield_42'], 5);
  assert.equal((await run('invoke_provider_action', { task: task.ref, action: 'jira.transition.10', arguments: {} })).task.nativeStatus, 'In Review');
});

test('polling baselines persist, errors do not advance them, and a reassignment creates a new event', async t => {
  const home = await directory(t); const filename = path.join(home, 'events.json');
  const initial = { version: 1, baselines: [], events: [], sequence: 0 };
  let store = new Store(filename, initial); await store.load(); let watcher = new Assignments(store);
  let ids = ['old']; let broken = false;
  const c = { id: 'a', provider: 'planner', adapter: { async list_my_assignments() { if (broken) throw Error('bad'); return { account: 'a', tasks: ids.map(id => ({ id, title: id, completed: false })) }; } } };
  await watcher.poll([c]); assert.equal(watcher.list(0, 50).events.length, 0);
  broken = true; assert.deepEqual(await watcher.poll([c]), ['a']); broken = false;
  ids.push('new'); await watcher.poll([c]); await store.stop();
  store = new Store(filename, initial); await store.load(); watcher = new Assignments(store);
  await watcher.poll([c]); assert.equal(watcher.list(0, 50).events.length, 1);
  ids.pop(); await watcher.poll([c]); ids.push('new'); await watcher.poll([c]); assert.equal(watcher.list(1, 50).events[0].id, 2);
  await store.stop();
});

test('rejects mixed references, keeps partial reads, and never retries a write or follows an outside cursor', async () => {
  const service = new WorkItems();
  for (const id of ['one', 'two']) service.register({ id, provider: id, adapter: { list_tasks: () => [{ id: 'same', title: 'Same' }], list_projects: () => [{ id: 'same', title: 'Same' }] } });
  service.register({ id: 'broken', provider: 'broken', adapter: { list_tasks: () => { throw Error('not exposed'); } } });
  const report = await service.run('list_tasks', {});
  assert(report.partial); assert.equal(report.tasks.length, 2); assert.equal(report.errors[0].connection, 'broken');
  const p = (await service.run('list_projects', { connection: 'two' })).projects[0];
  await assert.rejects(service.run('set_task_project', { task: report.tasks[0].ref, project: p.ref }), { code: 'invalid_input' });
  let requests = 0;
  const request = client({ base: 'https://example.test/api/', secret: cb => cb('mock'), fetchImpl: async () => { requests++; throw Error('socket interrupted'); } });
  await assert.rejects(request('../not-api'), { code: 'provider_error' });
  await assert.rejects(request('https://elsewhere.test/api/t'), { code: 'provider_error' });
  await assert.rejects(request('tasks', { method: 'POST' }), { code: 'uncertain' }); assert.equal(requests, 1);
});
