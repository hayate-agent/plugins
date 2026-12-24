import { readFile, mkdir, rename, writeFile, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

/** Per-operator WebUI preferences, stored on the server so every browser of the operator sees the same sidebar, theme and titles. */
export const THEMES = Object.freeze(['green', 'blue', 'gray', 'red', 'violet', 'sand', 'slate', 'rose']);
export const MODES = Object.freeze(['system', 'light', 'dark']);
const MAX_HIDDEN = 2000, MAX_TITLE = 60, MAX_PINNED = 200;
// Same shapes the browser builds: a bare agent id, or `project:<agent>:<id>` / `chat:<agent>:<id>` (agent `local` = the host's own agent).
const KEY = /^(?:(?:project|chat):[^\s:]{1,200}:\S{1,200}|[^\s:]{1,200})$/;
// Pinned chats: `chat:<agent>:<id>`, in the order the operator put them (first = top of the sidebar).
const PIN = /^chat:[^\s:]{1,200}:\S{1,200}$/;
// Chat order of the sidebar, per agent: how the chats are sorted, the operator's own order (`custom`), and after how many hours without
// activity a chat rests in the "dormant" area (a central default plus an override per agent; 0 = never).
export const SORTS = Object.freeze(['activity', 'activity-oldest', 'newest', 'oldest', 'custom']);
const MAX_AGENTS = 200, MAX_ORDER = 2000, MAX_DORMANT_HOURS = 24 * 365, AGENT = /^[^\s:]{1,200}$/;
// Defaults for NEW chats: a model reference and a reasoning level, centrally and per agent (each field on its own; absent = inherit).
// The agent applies them through its own model choice; existing chats never change. The level names are the neutral ones.
export const LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const MODEL = /^[^\s\u0000-\u001f\u007f]{1,300}$/;
export const defaults = Object.freeze({ theme: 'green', mode: 'system', pageTitle: '', headerTitle: '', hidden: [], pinned: [], sort: {}, order: {}, dormant: { hours: 24, agents: {} }, sessionDefaults: { model: null, thinking: null, agents: {} }, revision: 0 });
const bad = message => Object.assign(new Error(message), { status: 400 });

function text(value, name) {
  if (typeof value !== 'string' || value.length > MAX_TITLE || /[\u0000-\u001f\u007f]/.test(value)) throw bad(`${name} must be text of at most ${MAX_TITLE} characters`);
  return value.trim();
}
function pins(value, name) {
  if (!Array.isArray(value)) throw bad(`${name} must be a list`);
  for (const key of value) if (typeof key !== 'string' || !PIN.test(key)) throw bad(`${name} contains an invalid item`);
  return value;
}
function keys(value, name) {
  if (!Array.isArray(value)) throw bad(`${name} must be a list`);
  for (const key of value) if (typeof key !== 'string' || !KEY.test(key)) throw bad(`${name} contains an invalid item`);
  return value;
}

function agent(value, name) {
  if (typeof value !== 'string' || !AGENT.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) throw bad(`${name} must be an agent id`);
  return value;
}
function hours(value, name) {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_DORMANT_HOURS) throw bad(`${name} must be a whole number of hours between 0 and ${MAX_DORMANT_HOURS}`);
  return value;
}
function model(value, name) {
  if (value !== null && (typeof value !== 'string' || !MODEL.test(value))) throw bad(`${name} must be a model reference or null`);
  return value;
}
function level(value, name) {
  if (value !== null && !LEVELS.includes(value)) throw bad(`${name} must be one of ${LEVELS.join(', ')} or null`);
  return value;
}
function plain(value, name, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw bad(`${name} must be {${allowed.join(', ')}}`);
  return value;
}

/** Validates a client patch and applies it to `current`. Unknown fields are refused. `hide`/`show` change single items, so two
 *  browsers hiding different things never overwrite each other. */
export function applyPatch(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw bad('Preferences patch must be an object');
  const allowed = new Set(['theme', 'mode', 'pageTitle', 'headerTitle', 'hide', 'show', 'pin', 'unpin', 'move', 'sort', 'order', 'dormant', 'sessionDefaults']);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw bad(`Unknown preference: ${key}`);
  const next = { ...current, hidden: [...current.hidden], pinned: [...(current.pinned ?? [])], sort: { ...(current.sort ?? {}) }, order: { ...(current.order ?? {}) }, dormant: { hours: current.dormant?.hours ?? defaults.dormant.hours, agents: { ...(current.dormant?.agents ?? {}) } },
    sessionDefaults: { model: current.sessionDefaults?.model ?? null, thinking: current.sessionDefaults?.thinking ?? null, agents: Object.fromEntries(Object.entries(current.sessionDefaults?.agents ?? {}).map(([id, value]) => [id, { ...value }])) } };
  if (patch.theme !== undefined) { if (!THEMES.includes(patch.theme)) throw bad('Unknown theme'); next.theme = patch.theme; }
  if (patch.mode !== undefined) { if (!MODES.includes(patch.mode)) throw bad('Unknown mode'); next.mode = patch.mode; }
  if (patch.pageTitle !== undefined) next.pageTitle = text(patch.pageTitle, 'pageTitle');
  if (patch.headerTitle !== undefined) next.headerTitle = text(patch.headerTitle, 'headerTitle');
  const hide = patch.hide === undefined ? [] : keys(patch.hide, 'hide'), show = patch.show === undefined ? [] : keys(patch.show, 'show');
  const hidden = new Set(next.hidden); for (const key of show) hidden.delete(key); for (const key of hide) hidden.add(key);
  if (hidden.size > MAX_HIDDEN) throw bad(`At most ${MAX_HIDDEN} hidden items`); // also bounds a single huge list
  next.hidden = [...hidden].sort();
  // Pinned chats change one item at a time (like hide/show), so two browsers never overwrite each other's list:
  // `pin` adds to the end, `unpin` removes, `move` puts one pinned chat in front of another (before: null = last).
  let pinned = next.pinned;
  if (patch.unpin !== undefined) { const gone = new Set(pins(patch.unpin, 'unpin')); pinned = pinned.filter(key => !gone.has(key)); }
  if (patch.pin !== undefined) for (const key of pins(patch.pin, 'pin')) if (!pinned.includes(key)) pinned.push(key);
  if (patch.move !== undefined) {
    const move = patch.move;
    if (!move || typeof move !== 'object' || Array.isArray(move) || Object.keys(move).some(key => !['key', 'before'].includes(key))) throw bad('move must be {key, before}');
    pins([move.key], 'move.key'); if (move.before !== null) pins([move.before], 'move.before');
    if (!pinned.includes(move.key)) throw bad('Only a pinned chat can be moved');
    if (move.before !== null && !pinned.includes(move.before)) throw bad('Only a pinned chat can be moved before');
    if (move.before !== move.key) { pinned = pinned.filter(key => key !== move.key); const at = move.before === null ? pinned.length : pinned.indexOf(move.before); pinned.splice(at, 0, move.key); }
  }
  if (pinned.length > MAX_PINNED) throw bad(`At most ${MAX_PINNED} pinned chats`);
  next.pinned = pinned;
  // How the chats of ONE agent are sorted. The default (latest activity) is not stored.
  if (patch.sort !== undefined) {
    const sort = plain(patch.sort, 'sort', ['agent', 'mode']), id = agent(sort.agent, 'sort.agent');
    if (!SORTS.includes(sort.mode)) throw bad('Unknown sort order');
    if (sort.mode === 'activity') delete next.sort[id]; else next.sort[id] = sort.mode;
    if (Object.keys(next.sort).length > MAX_AGENTS) throw bad(`At most ${MAX_AGENTS} agents`);
  }
  // The operator's own order of one agent's chats (the whole list, first = top). An empty list forgets it.
  if (patch.order !== undefined) {
    const order = plain(patch.order, 'order', ['agent', 'keys']), id = agent(order.agent, 'order.agent'), list = pins(order.keys, 'order.keys');
    if (list.length > MAX_ORDER) throw bad(`At most ${MAX_ORDER} chats in a custom order`);
    if (list.some(key => !key.startsWith(`chat:${id}:`))) throw bad('order.keys must be chats of order.agent');
    if (new Set(list).size !== list.length) throw bad('order.keys contains a chat twice');
    if (list.length) next.order[id] = list; else delete next.order[id];
    if (Object.keys(next.order).length > MAX_AGENTS) throw bad(`At most ${MAX_AGENTS} agents`);
  }
  // Dormant chats: `agent: null` sets the central default, an agent id sets that agent's own interval (`hours: null` = back to the default).
  if (patch.dormant !== undefined) {
    const dormant = plain(patch.dormant, 'dormant', ['agent', 'hours']);
    if (dormant.agent === null) next.dormant.hours = hours(dormant.hours, 'dormant.hours');
    else {
      const id = agent(dormant.agent, 'dormant.agent');
      if (dormant.hours === null) delete next.dormant.agents[id]; else next.dormant.agents[id] = hours(dormant.hours, 'dormant.hours');
      if (Object.keys(next.dormant.agents).length > MAX_AGENTS) throw bad(`At most ${MAX_AGENTS} agents`);
    }
  }
  // New-chat defaults: `agent: null` changes the central default, an agent id that agent's own default. Only the given fields change;
  // `null` resets a field (central: no default, the agent's own; per agent: inherit the central default).
  if (patch.sessionDefaults !== undefined) {
    const change = plain(patch.sessionDefaults, 'sessionDefaults', ['agent', 'model', 'thinking']);
    if (change.model === undefined && change.thinking === undefined) throw bad('sessionDefaults needs model or thinking');
    const wanted = { ...(change.model !== undefined ? { model: model(change.model, 'sessionDefaults.model') } : {}), ...(change.thinking !== undefined ? { thinking: level(change.thinking, 'sessionDefaults.thinking') } : {}) };
    if (change.agent === null) Object.assign(next.sessionDefaults, wanted);
    else {
      const id = agent(change.agent, 'sessionDefaults.agent'), own = { ...(next.sessionDefaults.agents[id] ?? {}) };
      for (const [key, value] of Object.entries(wanted)) { if (value === null) delete own[key]; else own[key] = value; }
      if (Object.keys(own).length) next.sessionDefaults.agents[id] = own; else delete next.sessionDefaults.agents[id];
      if (Object.keys(next.sessionDefaults.agents).length > MAX_AGENTS) throw bad(`At most ${MAX_AGENTS} agents`);
    }
  }
  return next;
}

export class Preferences {
  #file; #data = { ...defaults, hidden: [] }; #serial = Promise.resolve();
  constructor(file) { this.#file = file; }
  get value() { return structuredClone(this.#data); }
  async load() {
    try {
      const stored = JSON.parse(await readFile(this.#file, 'utf8'));
      const clean = applyPatch({ ...defaults }, { theme: stored.theme, mode: stored.mode, pageTitle: stored.pageTitle, headerTitle: stored.headerTitle, hide: stored.hidden, ...(Array.isArray(stored.pinned) ? { pin: stored.pinned.filter(key => typeof key === 'string' && PIN.test(key)).slice(0, MAX_PINNED) } : {}) });
      // Chat order fields are read one entry at a time: one damaged entry costs only itself, never the theme or the pins.
      let data = clean; const take = patch => { try { data = applyPatch(data, patch); } catch { /* Skip the damaged entry. */ } };
      const own = value => value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
      for (const [id, mode] of own(stored.sort)) take({ sort: { agent: id, mode } });
      for (const [id, keys] of own(stored.order)) take({ order: { agent: id, keys } });
      take({ dormant: { agent: null, hours: stored.dormant?.hours } });
      for (const [id, value] of own(stored.dormant?.agents)) take({ dormant: { agent: id, hours: value } });
      for (const key of ['model', 'thinking']) if (stored.sessionDefaults?.[key] != null) take({ sessionDefaults: { agent: null, [key]: stored.sessionDefaults[key] } });
      for (const [id, value] of own(stored.sessionDefaults?.agents)) for (const key of ['model', 'thinking']) if (value?.[key] != null) take({ sessionDefaults: { agent: id, [key]: value[key] } });
      this.#data = { ...data, revision: Number.isSafeInteger(stored.revision) && stored.revision >= 0 ? stored.revision : 0 };
    } catch { /* Missing, damaged or hostile file: start from the defaults; the next change rewrites it. */ }
    return this.value;
  }
  /** Serialised, atomic read-modify-write. */
  patch(patch) {
    const run = this.#serial.then(async () => {
      const next = applyPatch(this.#data, patch); next.revision = this.#data.revision + 1;
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      const temp = `${this.#file}.${randomUUID()}.tmp`;
      try { await writeFile(temp, JSON.stringify(next), { mode: 0o600 }); await rename(temp, this.#file); }
      catch (error) { await rm(temp, { force: true }); throw error; }
      this.#data = next; return this.value;
    });
    this.#serial = run.catch(() => {});
    return run;
  }
}
