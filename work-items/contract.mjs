import { fail, has, WorkError, unsupported } from './http.mjs';

const str = { type: 'string', minLength: 1, maxLength: 4096 };
const long = { type: 'string', maxLength: 60000 };
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const obj = (properties, required = []) => ({ type: 'object', additionalProperties: false, properties, required });
const array = (items) => ({ type: 'array', items, maxItems: 100 });
const extra = { type: 'object', maxProperties: 100 };
const fields = { title: str, description: nullable(long), due: nullable({ type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }), extra };
export const ops = {
  list_providers: ['List Work Items providers and their visible connections.', obj({})],
  describe_capabilities: ['Discover operations, typed extra fields and registered actions for a connection, project or task.', obj({ connection: str, project: str, task: str })],
  list_tasks: ['Find Work Items across connections, or filter by connection, project, assignee, completion or text.', obj({ connection: str, project: str, assignee: str, completed: { type: 'boolean' }, text: long, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } })],
  get_task: ['Read one task by its Work Items reference.', obj({ task: str }, ['task'])],
  create_task: ['Create a task in the specified connection, project or configured default.', obj({ connection: str, project: str, assignees: array(str), ...fields }, ['title'])],
  update_task: ['Change common fields and/or discovered writable task fields.', obj({ task: str, ...fields }, ['task'])],
  complete_task: ['Mark a task done. If a workflow has multiple candidate transitions, inspect task capabilities.', obj({ task: str }, ['task'])],
  reopen_task: ['Reopen a completed task.', obj({ task: str }, ['task'])],
  list_projects: ['Find available projects; providers without projects can return no entries.', obj({ connection: str })],
  get_project: ['Read a project by its Work Items reference.', obj({ project: str }, ['project'])],
  create_project: ['Create a project where this connection supports it.', obj({ connection: str, title: str }, ['title'])],
  set_task_project: ['Move a task to another project on the same connection.', obj({ task: str, project: str }, ['task', 'project'])],
  list_assignable_users: ['Find people who can be assigned a task in the selected scope.', obj({ connection: str, project: str, task: str, text: long })],
  set_task_assignees: ['Replace task assignees; use an empty array to unassign.', obj({ task: str, assignees: array(str) }, ['task', 'assignees'])],
  invoke_provider_action: ['Run an action discovered for the target via describe_capabilities. Supply its exact ID and typed arguments.', obj({ connection: str, project: str, task: str, action: str, arguments: extra }, ['action', 'arguments'])],
  list_assignment_events: ['Read durable new-assignment events. Supply after from a prior successful read.', obj({ after: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 100 } })],
};
export const schema = { obj, str, long, array, nullable };
export const action = (id, description, input) => ({ id, description, input });
export const field = (id, description, value, writable = true) => ({ id, description, value, writable });

export function validate(value, rule, path = 'input') {
  const invalid = (expected) => fail('invalid_input', `${path}: ${expected}`);
  if (rule.anyOf) {
    for (const option of rule.anyOf) { try { validate(value, option, path); return; } catch (e) { if (e.code !== 'invalid_input') throw e; } }
    invalid('value does not match allowed types');
  }
  if (rule.enum && !rule.enum.includes(value)) invalid('value is not an allowed option');
  if (rule.type === 'null' && value !== null) invalid('expected null');
  if (rule.type === 'string') {
    if (typeof value !== 'string' || value.length < (rule.minLength ?? 0) || value.length > (rule.maxLength ?? Infinity) || (rule.pattern && !new RegExp(rule.pattern).test(value))) invalid('invalid string');
  }
  if (rule.type === 'boolean' && typeof value !== 'boolean') invalid('expected boolean');
  if (rule.type === 'number' && !Number.isFinite(value)) invalid('expected finite number');
  if (rule.type === 'integer' && (!Number.isSafeInteger(value) || value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))) invalid('invalid integer');
  if (rule.type === 'array') {
    if (!Array.isArray(value) || value.length > (rule.maxItems ?? Infinity)) invalid('invalid array');
    value.forEach((v, i) => validate(v, rule.items, `${path}[${i}]`));
  }
  if (rule.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length > (rule.maxProperties ?? Infinity)) invalid('invalid object');
    const props = rule.properties ?? {};
    for (const key of rule.required ?? []) if (!has(value, key)) invalid(`missing ${key}`);
    for (const [k, v] of Object.entries(value)) {
      if (has(props, k)) validate(v, props[k], `${path}.${k}`);
      else if (rule.additionalProperties === false) invalid(`unknown field ${k}`);
    }
  }
}

const address = (c, kind, id) => `${kind}.${c}.${Buffer.from(String(id)).toString('base64url')}`;
function parse(ref, kind) {
  const [type, connection, encoded, ...rest] = String(ref).split('.');
  if (type !== kind || !connection || !encoded || rest.length || !/^[\w-]+$/.test(encoded)) fail('invalid_input', `Invalid ${kind} reference`);
  const id = Buffer.from(encoded, 'base64url').toString();
  if (!id || address(connection, kind, id) !== ref) fail('invalid_input', `Invalid ${kind} reference`);
  return { connection, id };
}
const project = (c, p) => ({ ref: address(c.id, 'project', p.id), connection: c.id, title: p.title, ...(p.url ? { url: p.url } : {}) });
const user = (c, u) => ({ ref: address(c.id, 'user', u.id), name: u.name });
export const task = (c, t) => ({
  ref: address(c.id, 'task', t.id), provider: c.provider, connection: c.id, title: t.title, description: t.description ?? null, due: t.due ?? null,
  completed: t.completed, nativeStatus: t.nativeStatus ?? null, project: t.project == null ? null : address(c.id, 'project', t.project),
  assignees: (t.assignees ?? []).map(u => address(c.id, 'user', u)), author: t.author == null ? null : String(t.author), url: t.url ?? null, extra: t.extra ?? {},
  ...(t.warnings?.length ? { warnings: t.warnings } : {}),
});
export function problem(error) {
  return error instanceof WorkError ? { code: error.code, message: error.message } : { code: 'unavailable', message: 'Connection operation failed; check its host configuration' };
}

export class WorkItems {
  #connections = new Map();
  constructor({ defaultConnection, events } = {}) { this.defaultConnection = defaultConnection; this.events = events; }
  register({ id, provider, label, adapter }) {
    if (typeof id !== 'string' || typeof provider !== 'string' || !/^[\w-]{1,80}$/.test(id) || !/^[\w-]{1,80}$/.test(provider) || !adapter || this.#connections.has(id)) throw Error('Invalid or duplicate Work Items connection');
    const entry = { id, provider, label: label ?? id, adapter };
    this.#connections.set(id, entry);
    return () => { if (this.#connections.get(id) === entry) this.#connections.delete(id); };
  }
  connections() { return [...this.#connections.values()]; }
  async run(op, raw, signal) {
    if (!has(ops, op)) fail('invalid_input', 'Unknown Work Items operation');
    validate(raw, ops[op][1]);
    if (op === 'list_providers') return { providers: this.connections().map(({ id, provider, label, adapter }) => ({ connection: id, provider, label, status: adapter.status ?? 'configured' })) };
    if (op === 'list_assignment_events') return this.events.list(raw.after ?? 0, raw.limit ?? 50);
    const a = { ...raw, signal }; let connection = a.connection;
    const bind = (ref, kind) => {
      const p = parse(ref, kind);
      if (connection && connection !== p.connection) fail('invalid_input', 'References belong to different connections');
      connection = p.connection; return p.id;
    };
    for (const k of ['task', 'project', 'assignee']) if (a[k]) a[k] = bind(a[k], k === 'assignee' ? 'user' : k);
    if (a.assignees) a.assignees = [...new Set(a.assignees.map(ref => bind(ref, 'user')))];
    if (!connection && !['list_tasks', 'list_projects'].includes(op)) connection = this.defaultConnection ?? (this.#connections.size === 1 ? this.connections()[0].id : null);
    if (connection && !this.#connections.has(connection)) fail('not_found', 'Unknown Work Items connection');
    const call = (c, method, input = a) => {
      if (!c.adapter[method]) unsupported(method);
      return c.adapter[method](input);
    };
    if (op === 'list_tasks' || op === 'list_projects') {
      const batch = await Promise.all((connection ? [this.#connections.get(connection)] : this.connections()).map(async c => {
        try {
          const rows = op === 'list_projects' && !c.adapter[op] ? [] : await call(c, op);
          return { rows: op === 'list_projects' ? rows.map(p => project(c, p)) : rows.map(t => task(c, t)) };
        } catch (e) { return { error: { connection: c.id, ...problem(e) } }; }
      }));
      const errors = batch.flatMap(b => b.error ? [b.error] : []);
      const rows = batch.flatMap(b => b.rows ?? []);
      if (op === 'list_projects') return { projects: rows, partial: !!errors.length, errors };
      const filtered = rows.filter(t => (raw.completed === undefined || t.completed === raw.completed) && (!raw.assignee || t.assignees.includes(raw.assignee)) && (!raw.project || t.project === raw.project) && (!a.text || `${t.title} ${t.description ?? ''}`.toLowerCase().includes(a.text.toLowerCase())));
      const offset = a.offset ?? 0; const limit = a.limit ?? 50;
      return { tasks: filtered.slice(offset, offset + limit), nextOffset: offset + limit < filtered.length ? offset + limit : null, partial: !!errors.length, errors };
    }
    const c = this.#connections.get(connection);
    if (!c) fail('input_required', 'Select a connection or provide a task/project reference');
    const describe = async () => {
      const description = await c.adapter.describe?.(a) ?? {};
      return { operations: Object.keys(ops).filter(key => typeof c.adapter[key] === 'function' && !has(description.unavailable ?? {}, key)), fields: [], actions: [], ...description };
    };
    if (op === 'describe_capabilities') return { connection, ...(await describe()) };
    if (a.extra) {
      const { fields } = await describe();
      for (const [id, value] of Object.entries(a.extra)) {
        const f = fields.find(f => f.id === id && f.writable);
        if (!f) fail('invalid_input', `Unknown or read-only extra field ${id}`);
        validate(value, f.value, id);
      }
    }
    if (op === 'invoke_provider_action') {
      const { actions } = await describe(); const def = actions.find(item => item.id === a.action);
      if (!def) fail('unsupported', 'Action is not registered or currently available at the target');
      validate(a.arguments, def.input, 'arguments');
      const result = await call(c, op); return { confirmed: true, ...(result?.task ? { task: task(c, result.task) } : {}), ...(result?.result !== undefined ? { result: result.result } : {}) };
    }
    if (op === 'list_assignable_users') return { users: (await call(c, op)).map(u => user(c, u)) };
    if (op === 'get_project' || op === 'create_project') return { project: project(c, await call(c, op)) };
    return { task: task(c, await call(c, op)) };
  }
}
