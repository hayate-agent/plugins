/**
 * WorkspaceStorage contract: the domain-level persistence API for the WebUI
 * read model (agent assignments, projects, chats, bounded message pages and
 * sync positions). The backend only ever talks to this contract; SQL dialects,
 * schemas, migrations, transactions, pooling and drivers live exclusively in
 * the adapters. Everything in this file is database-neutral and shared by all
 * adapters, so validation, ordering, pagination tokens and cursor rules exist
 * exactly once.
 *
 * @typedef {{ id: string, displayName: string|null, metadata: object, createdAt: string|null, updatedAt: string|null }} Agent
 * @typedef {{ id: string, agentId: string, name: string|null, metadata: object, createdAt: string|null, updatedAt: string|null }} Project
 * @typedef {{ id: string, agentId: string, projectId: string|null, title: string|null, metadata: object, createdAt: string|null, updatedAt: string|null, activityMs: number }} Chat
 * @typedef {{ id: string, agentId: string, chatId: string, role: string, content: any, metadata: object, createdAt: string, updatedAt: string|null, createdMs: number }} Message
 * @typedef {{ limit?: number, before?: string, after?: string }} Pagination
 * @typedef {{ messages: Message[], hasOlder: boolean, hasNewer: boolean, olderCursor: string|null, newerCursor: string|null }} MessagePage
 * @typedef {{ epoch: string, seq: number, positions: object }} SyncCursor
 * @typedef {{ agentId: string, cursor: SyncCursor|null, lastChangeSetId: string|null, syncedAt: string|null }} SyncState
 * @typedef {{ type: string, [key: string]: any }} ChangeOperation
 * @typedef {{ id: string, reset?: boolean, operations: ChangeOperation[] }} ChangeSet
 * @typedef {{ expectedCursor?: SyncCursor|null }} ApplyOptions
 * @typedef {{ status: 'applied'|'duplicate'|'stale', cursor: SyncCursor|null }} ApplyResult
 *
 * @typedef {object} WorkspaceStorage
 * @property {() => Promise<void>} initialize   Opens connections and runs the adapter's own versioned migrations.
 * @property {() => Promise<void>} close
 * @property {() => Promise<Agent[]>} listAgents
 * @property {(agentId: string) => Promise<Agent|null>} getAgent
 * @property {(agentId: string) => Promise<Project[]>} listProjects
 * @property {(agentId: string) => Promise<Chat[]>} listChats
 * @property {(agentId: string, chatId: string, options?: Pagination) => Promise<MessagePage>} getMessages
 * @property {(agentId: string) => Promise<SyncState>} getSyncState
 * @property {(agentId: string, changes: ChangeSet, cursor: SyncCursor, options?: ApplyOptions) => Promise<ApplyResult>} applyChanges
 *   Applies all operations AND the new sync cursor in one atomic unit: either
 *   everything (data + cursor + idempotency record) is durable or nothing is.
 */

export const CONTRACT_VERSION = 1;
export const STORAGE_METHODS = Object.freeze(['initialize', 'close', 'listAgents', 'getAgent', 'listProjects', 'listChats', 'getMessages', 'getSyncState', 'applyChanges']);
export const LIMITS = Object.freeze({
  id: 256, text: 4096, metadataBytes: 64 * 1024, contentBytes: 1024 * 1024,
  operations: 1000, pageDefault: 50, pageMax: 200,
  /** Minimum number of recent change-set ids every adapter must remember per agent for duplicate detection. */
  appliedChangeSets: 256,
});
export const OPERATION_TYPES = Object.freeze(['agent.upsert', 'project.upsert', 'project.delete', 'chat.upsert', 'chat.delete', 'message.upsert', 'message.delete']);

export class WorkspaceStorageError extends Error {
  /** @param {'INVALID_ARGUMENT'|'CURSOR_CONFLICT'|'NOT_INITIALIZED'|'CLOSED'|'CONFIG_INVALID'|'PROVIDER_UNKNOWN'|'PROVIDER_UNAVAILABLE'|'UNAVAILABLE'} code */
  constructor(code, message, details = {}) {
    super(message); this.name = 'WorkspaceStorageError'; this.code = code; this.details = details;
    this.status = { INVALID_ARGUMENT: 400, CURSOR_CONFLICT: 409, CONFIG_INVALID: 500, PROVIDER_UNKNOWN: 500, PROVIDER_UNAVAILABLE: 503, UNAVAILABLE: 503 }[code] ?? 500;
  }
}
const invalid = (message, details) => new WorkspaceStorageError('INVALID_ARGUMENT', message, details);

export function requireId(value, field = 'id') {
  if (typeof value !== 'string' || !value || value.length > LIMITS.id || /[\u0000-\u001f]/.test(value)) throw invalid(`${field} must be a non-empty string of at most ${LIMITS.id} characters`, { field });
  return value;
}
const optionalText = (value, field) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > LIMITS.text) throw invalid(`${field} must be a string of at most ${LIMITS.text} characters`, { field });
  return value;
};
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value));
const metadata = (value, field = 'metadata') => {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw invalid(`${field} must be an object`, { field });
  let copy; try { copy = JSON.parse(JSON.stringify(value)); } catch { throw invalid(`${field} must be JSON`, { field }); }
  if (jsonBytes(copy) > LIMITS.metadataBytes) throw invalid(`${field} exceeds ${LIMITS.metadataBytes} bytes`, { field });
  return copy;
};
/** Normalises a timestamp to canonical ISO-8601 (UTC, ms precision) so every adapter stores and returns identical values. */
export function timestamp(value, field, { required = false } = {}) {
  if (value === undefined || value === null) { if (required) throw invalid(`${field} is required`, { field }); return null; }
  const ms = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(ms)) throw invalid(`${field} must be a valid timestamp`, { field });
  return new Date(ms).toISOString();
}
const ms = iso => iso === null ? 0 : Date.parse(iso);

export function normalizeAgent(input, agentId) {
  if (!input || typeof input !== 'object') throw invalid('agent must be an object');
  if (input.id !== undefined && input.id !== agentId) throw invalid('agent.id must match the agent of the change set', { field: 'agent.id' });
  return { id: agentId, displayName: optionalText(input.displayName, 'agent.displayName'), metadata: metadata(input.metadata, 'agent.metadata'),
    createdAt: timestamp(input.createdAt, 'agent.createdAt'), updatedAt: timestamp(input.updatedAt, 'agent.updatedAt') };
}
export function normalizeProject(input, agentId) {
  if (!input || typeof input !== 'object') throw invalid('project must be an object');
  return { id: requireId(input.id, 'project.id'), agentId, name: optionalText(input.name, 'project.name'), metadata: metadata(input.metadata, 'project.metadata'),
    createdAt: timestamp(input.createdAt, 'project.createdAt'), updatedAt: timestamp(input.updatedAt, 'project.updatedAt') };
}
export function normalizeChat(input, agentId) {
  if (!input || typeof input !== 'object') throw invalid('chat must be an object');
  const createdAt = timestamp(input.createdAt, 'chat.createdAt'), updatedAt = timestamp(input.updatedAt, 'chat.updatedAt');
  return { id: requireId(input.id, 'chat.id'), agentId, projectId: input.projectId == null ? null : requireId(input.projectId, 'chat.projectId'),
    title: optionalText(input.title, 'chat.title'), metadata: metadata(input.metadata, 'chat.metadata'), createdAt, updatedAt, activityMs: ms(updatedAt ?? createdAt) };
}
export function normalizeMessage(input, agentId) {
  if (!input || typeof input !== 'object') throw invalid('message must be an object');
  const createdAt = timestamp(input.createdAt, 'message.createdAt', { required: true });
  if (input.content === undefined) throw invalid('message.content is required', { field: 'message.content' });
  let content; try { content = JSON.parse(JSON.stringify(input.content)); } catch { throw invalid('message.content must be JSON', { field: 'message.content' }); }
  if (jsonBytes(content) > LIMITS.contentBytes) throw invalid(`message.content exceeds ${LIMITS.contentBytes} bytes`, { field: 'message.content' });
  const role = optionalText(input.role, 'message.role');
  if (!role) throw invalid('message.role is required', { field: 'message.role' });
  return { id: requireId(input.id, 'message.id'), agentId, chatId: requireId(input.chatId, 'message.chatId'), role, content,
    metadata: metadata(input.metadata, 'message.metadata'), createdAt, updatedAt: timestamp(input.updatedAt, 'message.updatedAt'), createdMs: ms(createdAt) };
}

/** Validates a cursor. `seq` orders positions within one `epoch`; `positions` is opaque, sync-owned JSON stored atomically with it. */
export function normalizeCursor(input, field = 'cursor') {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid(`${field} must be an object`, { field });
  const epoch = requireId(input.epoch, `${field}.epoch`);
  if (!Number.isSafeInteger(input.seq) || input.seq < 0) throw invalid(`${field}.seq must be a non-negative safe integer`, { field: `${field}.seq` });
  return { epoch, seq: input.seq, positions: metadata(input.positions, `${field}.positions`) };
}
export const sameCursor = (a, b) => (a === null && b === null) || (!!a && !!b && a.epoch === b.epoch && a.seq === b.seq);

/** Normalises and validates a change set before an adapter opens a transaction. Unknown operation types are rejected, never ignored. */
export function normalizeChangeSet(agentId, changes) {
  requireId(agentId, 'agentId');
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw invalid('changes must be an object');
  const id = requireId(changes.id, 'changes.id');
  if (changes.reset !== undefined && typeof changes.reset !== 'boolean') throw invalid('changes.reset must be boolean');
  const list = changes.operations ?? [];
  if (!Array.isArray(list)) throw invalid('changes.operations must be an array');
  if (list.length > LIMITS.operations) throw invalid(`a change set holds at most ${LIMITS.operations} operations`);
  const operations = list.map((op, index) => {
    const type = op?.type;
    if (!OPERATION_TYPES.includes(type)) throw invalid(`unsupported operation type at ${index}`, { index, type });
    switch (type) {
      case 'agent.upsert': return { type, agent: normalizeAgent(op.agent, agentId) };
      case 'project.upsert': return { type, project: normalizeProject(op.project, agentId) };
      case 'chat.upsert': return { type, chat: normalizeChat(op.chat, agentId) };
      case 'message.upsert': return { type, message: normalizeMessage(op.message, agentId) };
      case 'project.delete': case 'chat.delete': return { type, id: requireId(op.id, `${type}.id`) };
      case 'message.delete': return { type, chatId: requireId(op.chatId, 'message.delete.chatId'), id: requireId(op.id, 'message.delete.id') };
    }
  });
  return { id, reset: changes.reset === true, operations };
}

/**
 * Decides, from the stored sync state alone, what an adapter must do with an
 * incoming change set. Adapters call this INSIDE their transaction (after
 * reading the current state under lock) so the decision and the write are one
 * atomic unit. Returns 'apply' | 'duplicate' | 'stale' or throws CURSOR_CONFLICT.
 *   - a remembered change-set id is a duplicate (idempotent replay, no effect)
 *   - `expectedCursor` (compare-and-set) must match the stored cursor exactly
 *   - without reset, the epoch must stay the same and seq must advance
 */
export function decideApply(state, changeSet, cursor, options = {}) {
  if (state.applied.includes(changeSet.id)) return 'duplicate';
  if (options.expectedCursor !== undefined && !sameCursor(state.cursor, options.expectedCursor))
    throw new WorkspaceStorageError('CURSOR_CONFLICT', 'stored sync cursor differs from the expected cursor', { reason: 'expected', stored: state.cursor });
  if (changeSet.reset || state.cursor === null) return 'apply';
  if (state.cursor.epoch !== cursor.epoch)
    throw new WorkspaceStorageError('CURSOR_CONFLICT', 'cursor epoch changed; a reset change set is required', { reason: 'epoch', stored: state.cursor });
  return cursor.seq > state.cursor.seq ? 'apply' : 'stale';
}
export function normalizeApplyOptions(options = {}) {
  if (!options || typeof options !== 'object') throw invalid('options must be an object');
  if (options.expectedCursor === undefined) return {};
  return { expectedCursor: options.expectedCursor === null ? null : normalizeCursor(options.expectedCursor, 'expectedCursor') };
}
/**
 * Bounded idempotency memory shared by all adapters: newest ids last, at least
 * LIMITS.appliedChangeSets retained. A reset starts a new generation: the data
 * it replaces and the ids that produced it are forgotten together, so a later
 * re-sync can legitimately produce the same page ids again.
 */
export const rememberChangeSet = (applied, changeSet, keep = LIMITS.appliedChangeSets) =>
  changeSet.reset ? [changeSet.id] : [...applied.filter(item => item !== changeSet.id), changeSet.id].slice(-keep);

// ---- Ordering and keyset pagination (identical for every adapter) ----
/** Message order: createdMs ascending, then id by UTF-16 code units (SQL adapters: binary/"C" collation). */
export const compareMessages = (a, b) => a.createdMs - b.createdMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/**
 * Chat order: newest activity first, then id ascending. Activity is the maximum
 * of the chat's updatedAt/createdAt and the createdAt of every message ever
 * stored in it; it never decreases (deleting messages does not reorder).
 * Project order: id ascending.
 */
export const compareChats = (a, b) => b.activityMs - a.activityMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
export const compareIds = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function encodePageToken(message) { return Buffer.from(JSON.stringify({ v: 1, t: message.createdMs, id: message.id })).toString('base64url'); }
export function decodePageToken(token, field) {
  let value; try { value = JSON.parse(Buffer.from(String(token), 'base64url').toString('utf8')); } catch { value = null; }
  if (!value || value.v !== 1 || !Number.isSafeInteger(value.t) || typeof value.id !== 'string' || !value.id) throw invalid(`${field} is not a valid page cursor`, { field });
  return { createdMs: value.t, id: value.id };
}
/**
 * Validates pagination input. Returns `{ limit, direction: 'latest'|'older'|'newer', key }`.
 * Adapters fetch `limit + 1` rows strictly beyond `key` in `direction` order to learn whether more exist.
 */
export function normalizePagination(options = {}) {
  if (!options || typeof options !== 'object') throw invalid('pagination must be an object');
  const limit = options.limit ?? LIMITS.pageDefault;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LIMITS.pageMax) throw invalid(`limit must be between 1 and ${LIMITS.pageMax}`, { field: 'limit' });
  if (options.before != null && options.after != null) throw invalid('use either before or after, not both');
  if (options.before != null) return { limit, direction: 'older', key: decodePageToken(options.before, 'before') };
  if (options.after != null) return { limit, direction: 'newer', key: decodePageToken(options.after, 'after') };
  return { limit, direction: 'latest', key: null };
}
/**
 * Builds a MessagePage from at most `limit + 1` rows that the adapter read in
 * the requested direction ('latest'/'older': newest first; 'newer': oldest
 * first). `existsBeyond` reports whether rows exist on the other side of the key
 * (adapters answer it with one bounded EXISTS query).
 */
export function buildMessagePage(rows, { limit, direction, key }, existsBeyond) {
  const more = rows.length > limit;
  const slice = rows.slice(0, limit);
  const messages = direction === 'newer' ? slice : slice.reverse();
  const hasOlder = direction === 'newer' ? !!key && existsBeyond : more;
  const hasNewer = direction === 'newer' ? more : direction === 'older' && existsBeyond;
  return { messages, hasOlder, hasNewer,
    olderCursor: messages.length ? encodePageToken(messages[0]) : null,
    newerCursor: messages.length ? encodePageToken(messages.at(-1)) : key ? encodePageToken(key) : null };
}

/** Rejects objects that do not implement the full contract (used by the factory for third-party providers). */
export function assertWorkspaceStorage(storage, provider = 'storage') {
  const missing = STORAGE_METHODS.filter(name => typeof storage?.[name] !== 'function');
  if (missing.length) throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `${provider} does not implement WorkspaceStorage: ${missing.join(', ')}`, { provider, missing });
  return storage;
}
