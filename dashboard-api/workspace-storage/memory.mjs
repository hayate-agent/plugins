/**
 * In-memory WorkspaceStorage adapter for automated tests and development.
 * Not durable across processes. `createMemoryStore()` can be shared between
 * adapter instances to simulate a restart against the same "database".
 * Atomicity: every change set is applied to a private copy of the agent's
 * partition; the copy replaces the committed partition only after every
 * operation, the cursor and the idempotency record succeeded.
 */
import {
  WorkspaceStorageError, requireId, normalizeChangeSet, normalizeCursor, normalizeApplyOptions, normalizePagination,
  decideApply, rememberChangeSet, compareMessages, compareChats, compareIds, buildMessagePage,
} from './contract.mjs';

export const createMemoryStore = () => ({ agents: new Map(), queue: Promise.resolve() });
const emptyPartition = agentId => ({ agent: { id: agentId, displayName: null, metadata: {}, createdAt: null, updatedAt: null },
  projects: new Map(), chats: new Map(), messages: new Map(), cursor: null, applied: [], lastChangeSetId: null, syncedAt: null });
const clone = value => structuredClone(value);
const keyOf = (chatId, id) => JSON.stringify([chatId, id]);
const publicChat = ({ activityMs, ...chat }) => chat;
const publicMessage = ({ createdMs, ...message }) => message;

export function createMemoryWorkspaceStorage({ store = createMemoryStore(), hooks = {}, now = () => new Date() } = {}) {
  store.queue ??= Promise.resolve();
  let state = 'new';
  const ready = () => {
    if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed');
    if (state !== 'open') throw new WorkspaceStorageError('NOT_INITIALIZED', 'workspace storage is not initialized');
  };
  // Serialises writers per store (shared by every instance over the same
  // store, like a database lock); readers see only committed partitions.
  const exclusive = task => { const run = store.queue.then(task, task); store.queue = run.catch(() => {}); return run; };

  return {
    provider: 'memory',
    async initialize() { if (state === 'closed') throw new WorkspaceStorageError('CLOSED', 'workspace storage is closed'); state = 'open'; },
    async close() { await store.queue; state = 'closed'; },
    async listAgents() {
      ready();
      return [...store.agents.values()].map(partition => clone(partition.agent)).sort(compareIds);
    },
    async getAgent(agentId) {
      ready(); requireId(agentId, 'agentId');
      const partition = store.agents.get(agentId); return partition ? clone(partition.agent) : null;
    },
    async listProjects(agentId) {
      ready(); requireId(agentId, 'agentId');
      return [...(store.agents.get(agentId)?.projects.values() ?? [])].sort(compareIds).map(clone);
    },
    async listChats(agentId) {
      ready(); requireId(agentId, 'agentId');
      return [...(store.agents.get(agentId)?.chats.values() ?? [])].sort(compareChats).map(chat => clone(publicChat(chat)));
    },
    async getMessages(agentId, chatId, options = {}) {
      ready(); requireId(agentId, 'agentId'); requireId(chatId, 'chatId');
      const page = normalizePagination(options);
      const all = [...(store.agents.get(agentId)?.messages.values() ?? [])].filter(message => message.chatId === chatId).sort(compareMessages);
      const cmpKey = message => page.key ? compareMessages(message, page.key) : 0;
      let rows, beyond = false;
      if (page.direction === 'newer') { rows = all.filter(m => cmpKey(m) > 0).slice(0, page.limit + 1); beyond = all.some(m => cmpKey(m) <= 0); }
      else { rows = all.filter(m => page.direction === 'latest' || cmpKey(m) < 0).reverse().slice(0, page.limit + 1); beyond = page.direction === 'older' && all.some(m => cmpKey(m) >= 0); }
      const result = buildMessagePage(rows, page, beyond);
      return { ...result, messages: result.messages.map(message => clone(publicMessage(message))) };
    },
    async getSyncState(agentId) {
      ready(); requireId(agentId, 'agentId');
      const partition = store.agents.get(agentId);
      return { agentId, cursor: partition?.cursor ? clone(partition.cursor) : null, lastChangeSetId: partition?.lastChangeSetId ?? null, syncedAt: partition?.syncedAt ?? null };
    },
    async applyChanges(agentId, changes, cursor, options) {
      ready();
      const changeSet = normalizeChangeSet(agentId, changes);
      const next = normalizeCursor(cursor);
      const apply = normalizeApplyOptions(options);
      return exclusive(async () => {
        ready();
        const committed = store.agents.get(agentId);
        const current = committed ?? emptyPartition(agentId);
        const decision = decideApply(current, changeSet, next, apply);
        if (decision !== 'apply') return { status: decision, cursor: current.cursor ? clone(current.cursor) : null };
        const draft = clone(current);
        if (changeSet.reset) { draft.projects.clear(); draft.chats.clear(); draft.messages.clear(); }
        for (const op of changeSet.operations) applyOperation(draft, op);
        draft.cursor = next; draft.applied = rememberChangeSet(draft.applied, changeSet);
        draft.lastChangeSetId = changeSet.id; draft.syncedAt = now().toISOString();
        await hooks.beforeCommit?.({ agentId, changeSet, cursor: next });
        store.agents.set(agentId, draft); // the commit point
        return { status: 'applied', cursor: clone(next) };
      });
    },
  };
}

function applyOperation(draft, op) {
  switch (op.type) {
    case 'agent.upsert': draft.agent = op.agent; return;
    case 'project.upsert': draft.projects.set(op.project.id, op.project); return;
    case 'project.delete':
      draft.projects.delete(op.id);
      for (const chat of draft.chats.values()) if (chat.projectId === op.id) chat.projectId = null;
      return;
    case 'chat.upsert': {
      // Activity never moves backwards because of a metadata-only chat update.
      const previous = draft.chats.get(op.chat.id);
      draft.chats.set(op.chat.id, { ...op.chat, activityMs: Math.max(op.chat.activityMs, previous?.activityMs ?? 0) }); return;
    }
    case 'chat.delete':
      draft.chats.delete(op.id);
      for (const [key, message] of draft.messages) if (message.chatId === op.id) draft.messages.delete(key);
      return;
    case 'message.upsert': {
      const { message } = op;
      if (!draft.chats.has(message.chatId)) draft.chats.set(message.chatId, { id: message.chatId, agentId: message.agentId, projectId: null, title: null,
        metadata: {}, createdAt: message.createdAt, updatedAt: null, activityMs: message.createdMs });
      const chat = draft.chats.get(message.chatId);
      chat.activityMs = Math.max(chat.activityMs, message.createdMs);
      draft.messages.set(keyOf(message.chatId, message.id), message); return;
    }
    case 'message.delete': draft.messages.delete(keyOf(op.chatId, op.id)); return;
  }
}
