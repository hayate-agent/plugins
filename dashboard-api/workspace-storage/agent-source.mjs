/**
 * Agent source for the workspace read model (the `source` of sync.mjs).
 *
 * It reads an agent only through the backend's AgentHub (`request(owner,
 * agentId, capability, input, signal)`) with the existing allowlisted read
 * actions (`streams list`, `projects list`, `messages read`); no agent change is
 * needed. Every round is a diff of the agent's current lists against the stored
 * projection, so paging (`more: true`), a lost in-memory state after a restart
 * and a missed event all converge to the same result.
 *
 * Stored shape (no SQL here; all persistence goes through the storage contract):
 *   project.metadata = { project, sig }          the agent's project summary
 *   chat.metadata    = { stream, sig, sync }     the agent's stream summary;
 *                       sync = { u, e, s }       updatedAt that was read and the
 *                                                stream-delta head (epoch, seq) of that read
 *   agent.metadata   = { owner, name, adapter, features, lifecycle, settings }
 *                       (live status is runtime state of the read-model service, never stored)
 *   message.content  = the agent's message object as delivered in a page
 * Cursor: { epoch, seq, positions: { v: 1, complete } }. The epoch is chosen by
 * each snapshot; `seq` counts stored batches.
 */
import { createHash, randomUUID } from 'node:crypto';
import { LIMITS, WorkspaceStorageError } from './contract.mjs';

export const POSITIONS_VERSION = 1;
const META_BUDGET = 48 * 1024;
const validId = value => typeof value === 'string' && value.length > 0 && value.length <= LIMITS.id && !/[\u0000-\u001f]/.test(value);
const text = value => typeof value === 'string' ? value.slice(0, LIMITS.text) : null;
const bytes = value => Buffer.byteLength(JSON.stringify(value ?? null));
export const signature = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('base64url').slice(0, 22);
const toMs = value => typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const iso = value => { const ms = toMs(value); return ms === null ? null : new Date(ms).toISOString(); };
const gone = (message, code = 'CURSOR_GONE') => Object.assign(new WorkspaceStorageError(code, message), { code });

/** Live-only state (running activity, pending commands) is never persisted: a stored view must not show a stale spinner. */
export function storedStream(stream) {
  const { activity, command, busy, ...rest } = stream;
  const value = { ...rest, activity: null };
  if (bytes(value) <= META_BUDGET) return value;
  const { id, title, projectId, createdAt, updatedAt, unread, deleted, archived, origin, features, legacy } = stream;
  return { id, title: text(title), projectId, createdAt, updatedAt, unread, deleted, archived, origin, features, legacy, activity: null };
}
export function storedProject(project) {
  const value = { ...project, active: 0 };
  if (bytes(value) <= META_BUDGET) return value;
  const { id, title, parentId, shared, unread } = project;
  return { id, title: text(title), parentId, shared, unread, active: 0 };
}
function storedAgentSnapshot(answer) {
  const snapshot = { features: Array.isArray(answer?.features) ? answer.features : [], ...(answer?.lifecycle ? { lifecycle: answer.lifecycle } : {}), ...(answer?.settings ? { settings: answer.settings } : {}) };
  if (bytes(snapshot) > META_BUDGET) delete snapshot.settings;
  if (bytes(snapshot) > META_BUDGET) delete snapshot.lifecycle;
  return snapshot;
}

/** Resolves a promise unless the signal aborts first: a slow agent never holds the sync queue. */
export function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? Error('aborted'));
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? Error('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
  });
}

async function mapLimit(items, limit, task) {
  const results = new Array(items.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const index = next++; results[index] = await task(items[index]); }
  }));
  return results;
}

/**
 * @param {object} options
 * @param {object} options.storage   WorkspaceStorage (read only here; writes are done by sync.mjs)
 * @param {(owner: string, agentId: string, capability: string, input: object, signal?: AbortSignal) => Promise<any>} options.request
 * @param {(agentId: string) => ({ owner: string, name?: string, adapter?: string, capabilities: string[] }|undefined)} options.describe
 */
export function createAgentSource({ storage, request, describe, now = Date.now, maxPagesPerRound = 16, concurrency = 4, maxOperations = LIMITS.operations } = {}) {
  if (!storage || typeof request !== 'function' || typeof describe !== 'function') throw new TypeError('storage, request and describe are required');
  const forced = new Map(); // agentId -> Set(streamId): re-read even if updatedAt did not change (gap, reset)
  const stats = new Map(); // agentId -> { skipped }

  const agentOf = agentId => {
    const agent = describe(agentId);
    if (!agent) throw gone('agent is no longer registered for this owner', 'SOURCE_GONE');
    return agent;
  };
  const call = (agentId, capability, input, signal) => {
    const agent = agentOf(agentId);
    if (!agent.capabilities?.includes(capability)) throw gone(`agent does not grant ${capability}`, 'SOURCE_UNSUPPORTED');
    signal?.throwIfAborted();
    return abortable(Promise.resolve().then(() => request(agent.owner, agentId, capability, input, signal)), signal);
  };

  async function live(agentId, signal) {
    const agent = agentOf(agentId);
    const streamsAnswer = call(agentId, 'streams', { action: 'list' }, signal);
    const projectsAnswer = agent.capabilities?.includes('projects')
      ? call(agentId, 'projects', { action: 'list' }, signal).then(value => ({ ok: true, value }), error => { if (signal?.aborted) throw error; return { ok: false, error }; })
      : Promise.resolve({ ok: true, value: { projects: [] } });
    const [streams, projects] = await Promise.all([streamsAnswer, projectsAnswer]);
    if (!streams || !Array.isArray(streams.streams)) throw gone('agent answered streams list without streams', 'SOURCE_INVALID');
    // An unreadable project list is not an empty one: stored projects stay until the next readable answer.
    const projectList = projects.ok && Array.isArray(projects.value?.projects) ? projects.value.projects : null;
    return { agent, answer: streams, streams: streams.streams, projects: projectList };
  }

  function chatOperation(stream, value, sig, sync, createdFallback) {
    return { type: 'chat.upsert', chat: { id: stream.id, projectId: validId(stream.projectId) ? stream.projectId : null, title: text(stream.title),
      metadata: { stream: value, sig, sync }, createdAt: iso(stream.createdAt) ?? createdFallback, updatedAt: iso(stream.updatedAt) } };
  }
  function messageOperation(chatId, message, fallbackMs) {
    if (!message || typeof message !== 'object' || !validId(message.id)) return undefined;
    const at = toMs(message.at) ?? toMs(message.createdAt) ?? fallbackMs;
    if (bytes(message) > LIMITS.contentBytes) return undefined;
    return { type: 'message.upsert', message: { id: message.id, chatId, role: typeof message.role === 'string' && message.role ? message.role.slice(0, LIMITS.text) : 'unknown',
      content: message, createdAt: new Date(at).toISOString() } };
  }

  /** Reads the newest page of one stream and returns its operations (upserts plus deletions inside the page window). */
  async function streamOperations(agentId, item, signal) {
    const { stream, value, sig, updated } = item;
    const page = await call(agentId, 'messages', { action: 'read', streamId: stream.id }, signal);
    const messages = Array.isArray(page?.messages) ? page.messages : [];
    const fallback = toMs(stream.createdAt) ?? updated ?? 0;
    const ops = []; let skipped = 0; const present = new Set();
    for (const message of messages) {
      const op = messageOperation(stream.id, message, fallback);
      if (op) { ops.push(op); present.add(op.message.id); } else skipped++;
    }
    // A rewind or edit removes messages from the newest window. Delete only what
    // lies strictly inside the window this page proves; older history stays.
    if (item.previous) {
      const oldest = ops.length ? Date.parse(ops[0].message.createdAt) : Infinity;
      const complete = page?.historyTruncated === false && page?.before == null;
      const stored = await storage.getMessages(agentId, stream.id, { limit: LIMITS.pageMax });
      for (const message of stored.messages) {
        if (present.has(message.id)) continue;
        if (complete || message.createdMs > oldest) ops.push({ type: 'message.delete', chatId: stream.id, id: message.id });
      }
    }
    const head = page?.stream && typeof page.stream === 'object' && typeof page.stream.epoch === 'string' && Number.isSafeInteger(page.stream.seq) ? page.stream : null;
    ops.push(chatOperation(stream, value, sig, { u: updated, e: head?.epoch ?? null, s: head?.seq ?? null }, item.previous?.createdAt ?? null));
    return { ops, skipped };
  }

  /** One round: diff of live lists against `base` (the stored projection, empty for a snapshot). */
  async function round(agentId, base, signal) {
    const state = await live(agentId, signal);
    const ops = []; let skipped = 0;
    const storedAgent = base.agent;
    const agentSnapshot = storedAgentSnapshot(state.answer);

    if (state.projects) {
      const storedProjects = new Map(base.projects.map(project => [project.id, project]));
      for (const project of state.projects) {
        if (!validId(project?.id)) { skipped++; continue; }
        const value = storedProject(project), sig = signature(value), previous = storedProjects.get(project.id);
        storedProjects.delete(project.id);
        if (previous?.metadata?.sig === sig) continue;
        ops.push({ type: 'project.upsert', project: { id: project.id, name: text(project.title ?? project.name), metadata: { project: value, sig }, createdAt: iso(project.createdAt), updatedAt: iso(project.updatedAt) } });
      }
      for (const id of storedProjects.keys()) ops.push({ type: 'project.delete', id });
    }

    const messagesAllowed = state.agent.capabilities?.includes('messages');
    const storedChats = new Map(base.chats.map(chat => [chat.id, chat]));
    const force = forced.get(agentId) ?? new Set();
    const pending = [];
    for (const stream of state.streams) {
      if (!validId(stream?.id)) { skipped++; continue; }
      const value = storedStream(stream), sig = signature(value), previous = storedChats.get(stream.id);
      storedChats.delete(stream.id);
      const sync = previous?.metadata?.sync ?? null;
      const updated = toMs(stream.updatedAt) ?? toMs(stream.createdAt) ?? 0;
      const wants = messagesAllowed && stream.deleted !== true && (!sync || sync.u !== updated || force.has(stream.id));
      if (wants) pending.push({ stream, value, sig, updated, previous, sync });
      else if (!previous || previous.metadata?.sig !== sig) ops.push(chatOperation(stream, value, sig, sync, previous?.createdAt ?? null));
    }
    for (const id of storedChats.keys()) ops.push({ type: 'chat.delete', id });

    pending.sort((a, b) => (force.has(b.stream.id) - force.has(a.stream.id)) || b.updated - a.updated || (a.stream.id < b.stream.id ? -1 : 1));
    const take = pending.slice(0, maxPagesPerRound);
    let more = pending.length > take.length;
    const read = await mapLimit(take, concurrency, item => streamOperations(agentId, item, signal));
    const unread = pending.slice(take.length);
    for (const [index, result] of read.entries()) {
      // Reserve room for the summaries of the chats whose pages are left for the next round.
      if (ops.length + result.ops.length + unread.length + (take.length - index) + 1 > maxOperations) { more = true; unread.push(...take.slice(index)); break; }
      ops.push(...result.ops); skipped += result.skipped; force.delete(take[index].stream.id);
    }
    // Unread chats keep their previous read marker, so the next round reads them.
    for (const { stream, value, sig, previous, sync } of unread)
      if (!previous || previous.metadata?.sig !== sig) ops.push(chatOperation(stream, value, sig, sync, previous?.createdAt ?? null));
    if (!force.size) forced.delete(agentId);

    const identity = { owner: state.agent.owner, name: text(state.agent.name), adapter: text(state.agent.adapter) };
    const agentMeta = { ...identity, ...agentSnapshot };
    // Always part of a reset (a snapshot replaces everything); otherwise only on change.
    if (base.reset || signature(agentMeta) !== signature(storedAgent?.metadata ?? null)) {
      const at = new Date(now()).toISOString();
      ops.unshift({ type: 'agent.upsert', agent: { id: agentId, displayName: identity.name, createdAt: storedAgent?.createdAt ?? at, updatedAt: at, metadata: agentMeta } });
    }
    // Never more than one batch: the rest is picked up by the next diff round.
    if (ops.length > maxOperations) { ops.length = maxOperations; more = true; }
    stats.set(agentId, { skipped });
    return { ops, more };
  }

  return {
    async snapshot(agentId, { signal } = {}) {
      const { ops, more } = await round(agentId, { agent: await storage.getAgent(agentId), projects: [], chats: [], reset: true }, signal);
      return { cursor: { epoch: randomUUID(), seq: 1, positions: { v: POSITIONS_VERSION, complete: true } }, operations: ops, more };
    },
    async changesSince(agentId, cursor, { signal } = {}) {
      if (cursor?.positions?.v !== POSITIONS_VERSION || cursor.positions.complete !== true) throw gone('stored cursor does not describe a complete projection');
      const [agent, projects, chats] = await Promise.all([storage.getAgent(agentId), storage.listProjects(agentId), storage.listChats(agentId)]);
      const { ops, more } = await round(agentId, { agent, projects, chats }, signal);
      return { cursor: ops.length ? { epoch: cursor.epoch, seq: cursor.seq + 1, positions: cursor.positions } : cursor, operations: ops, more };
    },
    /** Marks a stream for a re-read in the next round (event gap, history reset, unknown head). */
    force(agentId, streamId) { if (validId(streamId)) { const set = forced.get(agentId) ?? new Set(); set.add(streamId); forced.set(agentId, set); } },
    forget(agentId) { forced.delete(agentId); stats.delete(agentId); },
    stats(agentId) { return stats.get(agentId) ?? { skipped: 0 }; },
    messageOperation,
  };
}
