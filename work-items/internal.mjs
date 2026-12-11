import { randomUUID } from 'node:crypto';
import { action, schema as s } from './contract.mjs';
import { fail, patch } from './http.mjs';

const find = (rows, id, type) => rows.find(row => row.id === id) ?? fail('not_found', `${type} not found`);
export function internal(store, users) {
  const status = (task, value) => ({ ...task, completed: value === 'done', nativeStatus: value });
  const checkUsers = ids => ids.forEach(id => find(users, id, 'User'));
  const edit = (id, fn) => store.change(data => {
    const t = find(data.tasks, id, 'Task'); Object.assign(t, fn(t, data)); return t;
  });
  return {
    status: 'ready',
    list_tasks: () => store.read().tasks,
    get_task: ({ task }) => find(store.read().tasks, task, 'Task'),
    list_projects: () => store.read().projects,
    get_project: ({ project }) => find(store.read().projects, project, 'Project'),
    create_project: ({ title }) => store.change(data => { const p = { id: randomUUID(), title }; data.projects.push(p); return p; }),
    list_assignable_users: ({ text }) => users.filter(u => !text || u.name.toLowerCase().includes(text.toLowerCase())),
    create_task: ({ project, assignees = [], title, description, due }) => store.change(data => {
      if (project) find(data.projects, project, 'Project'); checkUsers(assignees);
      const task = status({ id: randomUUID(), project, assignees, title, description, due, author: 'agent', comments: [] }, 'open'); data.tasks.push(task); return task;
    }),
    update_task: ({ task, ...a }) => edit(task, () => patch(a, { title: 'title', description: 'description', due: 'due' })),
    set_task_project: ({ task, project }) => edit(task, (_, data) => ({ project: find(data.projects, project, 'Project').id })),
    set_task_assignees: ({ task, assignees }) => edit(task, () => { checkUsers(assignees); return { assignees }; }),
    complete_task: ({ task }) => edit(task, t => status(t, 'done')),
    reopen_task: ({ task }) => edit(task, t => status(t, 'open')),
    describe: ({ task }) => ({ actions: task ? [
      action('internal.add_comment', 'Add a comment', s.obj({ text: s.str }, ['text'])),
      action('internal.list_comments', 'Read comments', s.obj({})),
      action('internal.set_status', 'Move the task to a status', s.obj({ status: { type: 'string', enum: ['open', 'in_progress', 'done'] } }, ['status'])),
    ] : [] }),
    async invoke_provider_action({ task, action: id, arguments: args }) {
      if (id === 'internal.list_comments') return { result: find(store.read().tasks, task, 'Task').comments };
      if (id === 'internal.set_status') return { task: await edit(task, t => status(t, args.status)) };
      return { task: await edit(task, t => ({ comments: [...t.comments, { id: randomUUID(), text: args.text, createdAt: new Date().toISOString() }] })) };
    },
  };
}
