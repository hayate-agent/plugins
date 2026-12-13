import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { MCP_ACTIVE_ORDER_REASON } from '../shared/mcp-delivery-refusal.mjs';

/** Recoverable outbox for CHAT MESSAGES ONLY (`messages` / `send`).
 *
 * Why chat messages may be retried while generic commands may not: a chat
 * message carries a stable client UUID that the agent persists before handing
 * it to Core (`workspace/service.mjs` #submit). A repeated send with the same
 * UUID returns the stored receipt once accepted; an unaccepted stored row is
 * redelivered under the same Core input id, which Core deduplicates. Changed
 * content under a known UUID is a definite identity conflict. So exactly one
 * chat admission results no matter how often this outbox retries. Generic
 * commands (stop, order control, media chunks, ...) stay on the command ledger,
 * which never replays an unknown outcome.
 *
 * Guarantees:
 * - An entry is journaled durably (fsync file + directory) BEFORE `enqueue`
 *   reports it queued. A damaged journal fails closed: nothing is accepted.
 * - (principal, message id) is unique. The same id with the same content is a
 *   duplicate and returns the current status; different content is a conflict.
 * - Delivery retries with exponential backoff, wakes on agent reconnect and
 *   resumes after a backend restart. An attempt interrupted by a restart is
 *   retried with the same id (safe, see above).
 * - `delivered` only on the agent's receipt (`accepted: true`), which the
 *   agent returns after its durable record and Core acceptance.
 * - Terminal `failed` only for definite refusals (identity conflict, forbidden,
 *   missing/revoked agent, repeated pre-delivery rejection) or expiry. The
 *   `outcome` field says whether the message is definitely not delivered or
 *   whether an earlier attempt may still have reached the agent.
 * - Messages of one (principal, agent, stream) are delivered in FIFO order.
 * - Owner binding: the target is re-authorized before every attempt
 *   (`authorize(principal, agentId)`); a removed or revoked agent ends queued
 *   messages without sending.
 * - Steering (`mode: 'steer'`) is never queued: it only makes sense live.
 */
export const MESSAGE_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STREAM_ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const STATES = new Set(['queued', 'sending', 'delivered', 'failed']);
const TERMINAL_REASONS = { conflict: 'The agent already has a different message with this id.', forbidden: 'The agent does not allow this message.', 'not-found': 'The agent no longer has this chat.', invalid: 'The agent rejected the message as invalid.', 'too-large': 'The message is too large for the agent link.', revoked: 'The agent was removed or its authorization was revoked.', missing: 'This agent is not registered for this account.', [MCP_ACTIVE_ORDER_REASON]: 'The agent refused input while its MCP order is active.', 'not-delivered': 'The agent repeatedly refused the message before delivery.', expired: 'The message could not be delivered in time.', unsupported: 'The agent no longer supports durable chat delivery.' };

const fail = (status, error) => Object.assign(Error(error), { status });
/** The only refusal a client may treat as "nothing was queued under this id, the
 * agent cannot dedup": serialized as `{ code, queued: false }` by the HTTP route. */
export const DURABLE_CHAT_UNSUPPORTED = 'DURABLE_CHAT_UNSUPPORTED';

/** How one failed attempt continues. `sent: false` = the request certainly
 * never reached the agent; otherwise the agent may have admitted it. */
export function classifyChatFailure(error) {
 const reason = error?.reason, code = error?.code, message = String(error?.message ?? '');
 // The live agent session (or its adapter) cannot prove same-id dedup: never sent.
 if (code === 'DURABLE_CHAT_UNSUPPORTED') return { kind: 'terminal', reason: 'unsupported', sent: false };
 if (code === 'MESSAGE_IDENTITY_CONFLICT' || reason === 'conflict') return { kind: 'terminal', reason: 'conflict', sent: true };
 if (reason === MCP_ACTIVE_ORDER_REASON) return { kind: 'terminal', reason: MCP_ACTIVE_ORDER_REASON, sent: false };
 // Definitely not admitted this time. Also covers a briefly stopped agent
 // ingress (restart), so it is retried a bounded number of times.
 if (code === 'PRE_DELIVERY_REJECTED' || reason === 'not-delivered') return { kind: 'refused', reason: 'not-delivered', sent: false };
 // The agent's own classification for a send it cannot prove (see the refusal
 // handling in `attempt`). Distinct from transport-level unknowns below.
 if (reason === 'send-unknown' || code === 'SEND_OUTCOME_UNKNOWN') return { kind: 'retry', sent: true, agentUnknown: true };
 if (['forbidden', 'not-found', 'invalid', 'too-large'].includes(reason)) return { kind: 'terminal', reason, sent: false };
 if (/^Agent removal is in progress or target authorization was revoked|^AgentLink relay authorization refused/.test(message)) return { kind: 'terminal', reason: 'revoked', sent: false };
 if (/^Agent\/capability unavailable/.test(message)) return { kind: 'terminal', reason: 'missing', sent: false };
 if (!reason && Number.isInteger(error?.status) && code !== 'SEND_OUTCOME_UNKNOWN') {
  const mapped = { 400: 'invalid', 403: 'forbidden', 404: 'not-found', 413: 'too-large' }[error.status];
  if (mapped) return { kind: 'terminal', reason: mapped, sent: false };
 }
 // Never sent: the agent is offline, the relay or hub is busy or stopping.
 if (/^Outbound agent disconnected; no work sent|^Request cancelled before send|^Relay request limit reached|^Relay request\/backpressure limit reached|^Agent hub stopping|^The configured adapter is not installed|^Install backend plugin|^Workspace ingress is not running/.test(message)) return { kind: 'offline', sent: false };
 // Older HTTP AgentLink peers collapse refusals into one message. Bounded.
 if (/^Peer request refused/.test(message)) return { kind: 'refused', reason: 'not-delivered', sent: true };
 // Lost acknowledgement, timeout, disconnect after send, `send-unknown`, `limit`, `unavailable`, ...
 return { kind: 'retry', sent: true };
}

export function createChatOutbox({ file, deliver, authorize = () => 'ok', watch, onStatus = () => {}, now = Date.now, random = Math.random,
 minBackoffMs = 1000, maxBackoffMs = 60_000, expiryMs = 24 * 60 * 60 * 1000, retentionMs = 7 * 24 * 60 * 60 * 1000,
 maxEntries = 2048, maxBytes = 16 * 1024 * 1024, maxInFlight = 8, maxRefusals = 5 } = {}) {
 if (typeof deliver !== 'function') throw Error('Chat outbox needs a delivery function');
 const entries = new Map(); // key -> entry; insertion order = FIFO order
 // key -> promise of an enqueue still authorizing (before its entry exists).
 const admitting = new Map();
 const inFlight = new Set(); const watched = new Map(); const aborts = new Set();
 // Without a journal file nothing can be accepted durably: fail closed.
 let state = file ? 'loading' : 'unavailable', writes = Promise.resolve(), timer, closing = false, pumping = false, pumpAgain = false;
 const keyOf = (principal, id) => JSON.stringify([principal, id]);
 const laneOf = entry => JSON.stringify([entry.principal, entry.agentId, entry.streamId]);
 const fingerprintOf = ({ agentId, streamId, text, attachments, mode }) => createHash('sha256').update(JSON.stringify([agentId, streamId, text, attachments.map(item => item.id), mode ?? null])).digest('hex');
 const sizeOf = entry => 512 + Buffer.byteLength(entry.text ?? '');
 const usedBytes = () => { let total = 0; for (const entry of entries.values()) total += sizeOf(entry); return total; };
 const terminal = entry => entry.state === 'delivered' || entry.state === 'failed';
 const view = entry => ({ id: entry.id, agentId: entry.agentId, streamId: entry.streamId, state: entry.state, attempts: entry.attempts, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
  ...(entry.state === 'queued' ? { nextAttemptAt: entry.nextAt } : {}), ...(entry.deliveryStatus ? { deliveryStatus: entry.deliveryStatus } : {}),
  ...(entry.state === 'failed' ? { outcome: entry.outcome, error: { reason: entry.reason, message: TERMINAL_REASONS[entry.reason] ?? 'The message was not delivered.' } } : {}) });
 const record = entry => ({ principal: entry.principal, id: entry.id, agentId: entry.agentId, streamId: entry.streamId, fingerprint: entry.fingerprint,
  ...(entry.state === 'delivered' ? {} : { text: entry.text, attachments: entry.attachments, ...(entry.mode !== undefined ? { mode: entry.mode } : {}) }),
  state: entry.state, attempts: entry.attempts, refusals: entry.refusals, uncertain: entry.uncertain, createdAt: entry.createdAt, updatedAt: entry.updatedAt, nextAt: entry.nextAt,
  ...(entry.deliveryStatus ? { deliveryStatus: entry.deliveryStatus } : {}), ...(entry.state === 'failed' ? { reason: entry.reason, outcome: entry.outcome } : {}), ...(entry.offline ? { offline: true } : {}) });

 // Serialized atomic rewrites (same durability as the command ledger). A failed
 // write fails the outbox closed: later enqueues are refused.
 const persist = () => {
  if (!file) return Promise.resolve();
  if (state === 'failed') return Promise.reject(Error('Chat outbox unavailable'));
  const snapshot = JSON.stringify({ version: 1, entries: [...entries.values()].map(record) });
  const write = writes.then(async () => {
   if (state === 'failed') throw Error('Chat outbox unavailable');
   const temporary = `${file}.${randomUUID()}.tmp`;
   const handle = await open(temporary, 'w', 0o600);
   try { await handle.writeFile(snapshot); await handle.sync(); } finally { await handle.close(); }
   await rename(temporary, file);
   const directory = await open(path.dirname(file), 'r');
   try { await directory.sync(); } finally { await directory.close(); }
  });
  writes = write.catch(() => { state = 'failed'; });
  return write;
 };
 const validRecord = item => {
  if (!item || typeof item !== 'object' || typeof item.principal !== 'string' || !item.principal || !MESSAGE_ID.test(item.id ?? '') || !AGENT_ID.test(item.agentId ?? '') || !STREAM_ID.test(item.streamId ?? '')) return false;
  if (!/^[0-9a-f]{64}$/.test(item.fingerprint ?? '') || !STATES.has(item.state) || ![item.attempts, item.refusals, item.createdAt, item.updatedAt, item.nextAt].every(Number.isSafeInteger) || typeof item.uncertain !== 'boolean') return false;
  if (item.state === 'failed' && (!Object.hasOwn(TERMINAL_REASONS, item.reason) || !['not-delivered', 'unknown'].includes(item.outcome))) return false;
  if (item.state !== 'delivered') {
   if (typeof item.text !== 'string' || !Array.isArray(item.attachments) || item.attachments.some(ref => !ref || typeof ref.id !== 'string') || ![undefined, 'followUp', 'idle'].includes(item.mode)) return false;
   if (fingerprintOf(item) !== item.fingerprint) return false;
  }
  return true;
 };
 const loaded = (async () => {
  if (!file) return;
  try {
   await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
   let journal; try { journal = JSON.parse(await readFile(file, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
   if (journal !== undefined && (journal?.version !== 1 || !Array.isArray(journal.entries))) throw Error('Invalid chat outbox journal');
   for (const item of journal?.entries ?? []) {
    const key = keyOf(item?.principal, item?.id);
    if (!validRecord(item) || entries.has(key)) throw Error('Damaged chat outbox entry');
    // An attempt interrupted by the restart may have reached the agent. Retry
    // it with the same id: the agent answers with its stored receipt.
    const resumed = item.state === 'sending';
    entries.set(key, { ...item, ...(resumed ? { state: 'queued', uncertain: true, nextAt: now() } : {}) });
   }
   state = 'ready';
   if ([...entries.values()].some(entry => !terminal(entry))) await persist();
  } catch { state = 'failed'; }
 })();

 const prune = () => {
  for (const [key, entry] of entries) if (terminal(entry) && entry.updatedAt <= now() - retentionMs) entries.delete(key);
 };
 const emit = entry => { try { onStatus(entry.principal, view(entry)); } catch { /* isolated consumer */ } };
 const observe = principal => {
  if (!watch || watched.has(principal) || closing) return;
  try { const stop = watch(principal, () => wake(principal)); if (typeof stop === 'function') watched.set(principal, stop); } catch { /* no live hint; backoff still retries */ }
 };
 const access = (principal, agentId) => Promise.resolve().then(() => authorize(principal, agentId)).catch(() => 'unavailable');
 const schedule = () => {
  clearTimeout(timer); timer = undefined;
  if (closing || state !== 'ready') return;
  let next = Infinity;
  for (const entry of entries.values()) if (entry.state === 'queued') next = Math.min(next, entry.nextAt);
  if (next === Infinity) return;
  timer = setTimeout(pump, Math.max(0, Math.min(next - now(), 2_147_000_000)));
  timer.unref?.();
 };
 const backoff = attempts => Math.round(Math.min(maxBackoffMs, minBackoffMs * 2 ** Math.max(0, attempts - 1)) * (0.5 + random() * 0.5));
 const finish = async (entry, patch) => {
  Object.assign(entry, patch, { updatedAt: now() });
  // Delivered content is the agent's now; failed content stays for a same-id retry.
  if (entry.state === 'delivered') { delete entry.text; delete entry.attachments; delete entry.mode; }
  await persist().catch(() => {});
  emit(entry);
 };
 const attempt = async entry => {
  const allowed = await access(entry.principal, entry.agentId);
  if (['missing', 'revoked', 'forbidden', 'unsupported'].includes(allowed)) {
   await finish(entry, { state: 'failed', reason: allowed, outcome: entry.uncertain ? 'unknown' : 'not-delivered' }); return;
  }
  if (allowed !== 'ok') { await finish(entry, { state: 'queued', offline: true, nextAt: now() + backoff(entry.attempts + 1) }); return; }
  entry.state = 'sending'; entry.attempts++; entry.updatedAt = now();
  try { await persist(); } catch { entry.state = 'queued'; entry.attempts--; return; }
  emit(entry);
  const input = { action: 'send', streamId: entry.streamId, id: entry.id, text: entry.text, ...(entry.attachments.length ? { attachments: entry.attachments } : {}), ...(entry.mode !== undefined ? { mode: entry.mode } : {}) };
  let result, failure;
  // Stopping cancels the wait (not accepted work); the same-id retry after the
  // restart reconciles it.
  const abort = new AbortController(); aborts.add(abort);
  try { result = await deliver(entry.principal, entry.agentId, input, abort.signal); } catch (error) { failure = error; } finally { aborts.delete(abort); }
  if (!failure && result?.accepted === true && result.id === entry.id) {
   await finish(entry, { state: 'delivered', deliveryStatus: typeof result.deliveryStatus === 'string' ? result.deliveryStatus.slice(0, 40) : 'accepted', offline: false }); return;
  }
  const verdict = failure ? classifyChatFailure(failure) : { kind: 'retry', sent: true };
  // After a definite refusal the agent keeps the message as an unaccepted row and
  // answers later same-id attempts conservatively with `send-unknown`. Such an
  // answer counts as another refusal, not as new uncertainty: had any attempt
  // been admitted, the next same-id attempt would return the stored receipt.
  const afterRefusal = entry.refusals > 0 && verdict.agentUnknown;
  const uncertain = entry.uncertain || (verdict.sent && !afterRefusal);
  if (verdict.kind === 'terminal') { await finish(entry, { state: 'failed', reason: verdict.reason, outcome: verdict.reason === 'conflict' || uncertain ? 'unknown' : 'not-delivered', uncertain }); return; }
  // Bounded retries for ambiguous refusals of older HTTP AgentLink peers.
  const refusals = entry.refusals + (verdict.kind === 'refused' || afterRefusal ? 1 : 0);
  if (refusals >= maxRefusals) { await finish(entry, { state: 'failed', reason: 'not-delivered', outcome: uncertain ? 'unknown' : 'not-delivered', refusals, uncertain }); return; }
  await finish(entry, { state: 'queued', refusals, uncertain, offline: verdict.kind === 'offline', nextAt: now() + backoff(entry.attempts) });
 };
 async function pump() {
  if (pumping) { pumpAgain = true; return; }
  pumping = true;
  try {
   do {
    pumpAgain = false;
    await loaded;
    if (closing || state !== 'ready') return;
    prune();
    const busy = new Set([...inFlight].map(item => item.lane));
    for (const entry of entries.values()) {
     if (terminal(entry)) continue;
     const lane = laneOf(entry);
     // FIFO per chat: a later message waits for every earlier one in its chat.
     if (busy.has(lane)) continue;
     busy.add(lane);
     if (entry.state !== 'queued' || entry.pending || inFlight.size >= maxInFlight) continue;
     if (entry.createdAt <= now() - expiryMs) { await finish(entry, { state: 'failed', reason: 'expired', outcome: entry.uncertain ? 'unknown' : 'not-delivered' }); continue; }
     if (entry.nextAt > now()) continue;
     const work = { lane, promise: undefined };
     work.promise = attempt(entry).catch(() => {}).finally(() => { inFlight.delete(work); void pump(); });
     inFlight.add(work);
    }
   } while (pumpAgain);
  } finally { pumping = false; schedule(); }
 }
 function wake(principal) {
  let woke = false;
  for (const entry of entries.values()) if (entry.principal === principal && entry.state === 'queued' && entry.offline && entry.nextAt > now()) { entry.nextAt = now(); woke = true; }
  if (woke) void pump();
 }
 const normalize = message => {
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw fail(400, 'Chat message object required');
  const { id, agentId, streamId, text = '', attachments = [], mode } = message;
  if (!MESSAGE_ID.test(id ?? '')) throw fail(400, 'A stable message UUID (v4) is required');
  if (!AGENT_ID.test(agentId ?? '') || !STREAM_ID.test(streamId ?? '')) throw fail(400, 'Valid agentId and streamId required');
  if (mode === 'steer') throw fail(400, 'Steering is not queued; send it as a live command');
  if (mode !== undefined && !['followUp', 'idle'].includes(mode)) throw fail(400, 'Invalid delivery mode');
  if (typeof text !== 'string' || !Array.isArray(attachments) || attachments.length > 4 || attachments.some(ref => !ref || typeof ref !== 'object' || typeof ref.id !== 'string' || ref.id.length > 64)) throw fail(400, 'Invalid message text or image references');
  if (!text.trim() && !attachments.length) throw fail(400, 'Message text or an image is required');
  if (Buffer.byteLength(text) > 200_000) throw fail(413, 'Message too large');
  return { id, agentId, streamId, text, attachments: attachments.map(ref => ({ id: ref.id })), ...(mode !== undefined ? { mode } : {}) };
 };
 // A duplicate of an entry whose journal write is still pending answers only
 // after that write: never `queued` for something that is not durable yet.
 const duplicateOf = async (known, fingerprint) => {
  if (known.fingerprint !== fingerprint) throw fail(409, 'Message id already used for different content');
  if (known.pending) { try { await known.pending; } catch { throw fail(503, 'Chat outbox unavailable; nothing was queued'); } }
  return { duplicate: true, entry: view(known) };
 };
 const journal = entry => {
  const write = persist().then(() => { if (state !== 'ready') throw Error('Chat outbox unavailable'); });
  entry.pending = write; write.catch(() => {});
  return write;
 };
 // Authorizes and journals one new id; callers serialize same-id admissions.
 const admit = async (principal, normalized, key, fingerprint) => {
  const allowed = await access(principal, normalized.agentId);
  if (allowed === 'missing') throw fail(404, 'This agent is not registered for this account');
  if (allowed === 'revoked') throw fail(403, 'The agent was removed or its authorization was revoked');
  if (allowed === 'forbidden') throw fail(403, 'This agent does not accept chat messages');
  // Checked after the duplicate lookup: nothing exists under this id, nothing is queued.
  if (allowed === 'unsupported') throw Object.assign(fail(409, 'This agent does not support durable chat delivery; nothing was queued. Send the message live.'), { code: DURABLE_CHAT_UNSUPPORTED, queued: false });
  if (closing) throw fail(503, 'Chat outbox stopping; nothing was queued');
  prune();
  const entry = { principal, ...normalized, fingerprint, state: 'queued', attempts: 0, refusals: 0, uncertain: false, createdAt: now(), updatedAt: now(), nextAt: now(), ...(allowed !== 'ok' ? { offline: true } : {}) };
  if (entries.size >= maxEntries || usedBytes() + sizeOf(entry) > maxBytes) throw fail(503, 'Chat outbox full; nothing was queued, retry later');
  // A concurrent identical enqueue may have won while authorizing.
  const raced = entries.get(key);
  if (raced) return duplicateOf(raced, fingerprint);
  // Not attempted (and not reported to duplicates) before its journal record is durable.
  entries.set(key, entry);
  try { await journal(entry); }
  catch { if (entries.get(key) === entry) entries.delete(key); throw fail(503, 'Chat outbox unavailable; nothing was queued'); }
  finally { delete entry.pending; }
  observe(principal); emit(entry); void pump();
  return { duplicate: false, entry: view(entry) };
 };
 return {
  ready: () => loaded,
  get state() { return state; },
  /** Durably queues one chat message. Resolves `{ duplicate, entry }` only
   * after the journal write; throws `{ status }` when nothing was queued. */
  async enqueue(principal, message) {
   if (typeof principal !== 'string' || !principal) throw fail(401, 'Authenticated principal required');
   const normalized = normalize(message);
   await loaded;
   if (closing) throw fail(503, 'Chat outbox stopping; nothing was queued');
   if (state !== 'ready') throw fail(503, 'Chat outbox unavailable; nothing was queued');
   const key = keyOf(principal, normalized.id), fingerprint = fingerprintOf(normalized);
   // A same-id enqueue still authorizing may yet queue: never answer this one
   // (e.g. `unsupported`) before that outcome is settled.
   while (admitting.has(key)) await admitting.get(key).catch(() => {});
   const known = entries.get(key);
   if (known) return duplicateOf(known, fingerprint);
   let settle; admitting.set(key, new Promise(resolve => { settle = resolve; }));
   try { return await admit(principal, normalized, key, fingerprint); }
   finally { admitting.delete(key); settle(); }
  },
  /** Re-queues a failed message under the SAME id (safe: the agent
   * deduplicates). An identity conflict is final. */
  async retry(principal, id) {
   await loaded;
   if (closing || state !== 'ready') throw fail(503, 'Chat outbox unavailable; nothing was queued');
   const entry = entries.get(keyOf(principal, id));
   if (!entry) throw fail(404, 'Unknown chat message');
   if (entry.pending) { try { await entry.pending; } catch { throw fail(503, 'Chat outbox unavailable; nothing was queued'); } }
   if (entry.state !== 'failed') return view(entry);
   if (entry.reason === 'conflict') throw fail(409, 'Message id already used for different content');
   const previous = { ...entry };
   Object.assign(entry, { state: 'queued', attempts: 0, refusals: 0, createdAt: now(), updatedAt: now(), nextAt: now(), offline: false });
   delete entry.reason; delete entry.outcome;
   try { await journal(entry); }
   catch { Object.keys(entry).forEach(key => delete entry[key]); Object.assign(entry, previous); throw fail(503, 'Chat outbox unavailable; nothing was queued'); }
   finally { delete entry.pending; }
   observe(principal); emit(entry); void pump();
   return view(entry);
  },
  async status(principal, id) { await loaded; const entry = entries.get(keyOf(principal, id)); return entry ? view(entry) : undefined; },
  async list(principal, { agentId, streamId, limit = 100 } = {}) {
   await loaded;
   const result = [];
   for (const entry of entries.values()) if (entry.principal === principal && (agentId === undefined || entry.agentId === agentId) && (streamId === undefined || entry.streamId === streamId)) result.push(view(entry));
   return result.slice(-Math.max(1, Math.min(500, limit)));
  },
  /** Re-checks queued work now (e.g. after an agent reconnected). */
  wake,
  /** Whether accepted entries survive a restart (journal file configured). */
  durable: !!file,
  async start() { closing = false; await loaded; for (const entry of entries.values()) if (!terminal(entry)) observe(entry.principal); void pump(); },
  async close() {
   closing = true; clearTimeout(timer); timer = undefined;
   for (const abort of aborts) abort.abort();
   for (const unsubscribe of watched.values()) { try { unsubscribe?.(); } catch { /* ignore */ } }
   watched.clear();
   await Promise.allSettled([...inFlight].map(item => item.promise));
   await loaded; await writes;
  },
  get size() { return entries.size; },
 };
}
