/**
 * Persistent WebUI workspace read model: keeps every principal's registered agents
 * (their projects, chats and newest messages) in WorkspaceStorage, independent of
 * any open browser. Browsers read the stored projection through the backend
 * routes first and refresh live afterwards; they never contact agents.
 *
 * Sources of change (all backend-side):
 *   - startup and a periodic sweep over the agent hub's owners and agents
 *   - relay `changed` / `roster` invalidations  -> pull (debounced)
 *   - relay `event` envelopes                   -> immediate message upsert; gaps,
 *                                                 resets and unknown kinds -> pull
 * Failures are never silent: each agent carries a runtime status (`online`,
 * `offline`, `syncing`, `revoked`, `unsupported`) with the last error, and a
 * failed pull is retried with exponential backoff. Stored data stays readable
 * while an agent is offline.
 *
 * Separation: storage partitions by agent id; every read checks that the agent
 * is currently registered for the principal in the hub AND that the stored
 * partition was written for the same owner.
 */
import { randomUUID } from 'node:crypto';
import { createWorkspaceSync } from './workspace-storage/sync.mjs';
import { createAgentSource, POSITIONS_VERSION } from './workspace-storage/agent-source.mjs';
import { LIMITS } from './workspace-storage/contract.mjs';

const AGENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const STREAM_ID = /^[^\u0000-\u001f]{1,256}$/;
const fail = (status, message) => Object.assign(Error(message), { status });
const errorText = error => String(error?.message ?? error ?? 'unknown error').slice(0, 300);
const PUSH_KINDS = new Set(['entry.appended']);
// Transient live state; the durable result arrives as entry.appended or a stream update.
const LIVE_ONLY_KINDS = new Set(['turn.status', 'tool.status', 'command.status', 'message.end', 'text.delta']);

export function createWorkspaceReadModel({ storage, services, timers = globalThis, now = Date.now,
  requestTimeoutMs = 20000, refreshMs = 5 * 60000, sweepMs = 60000, debounceMs = 250, retryBaseMs = 2000, retryMaxMs = 5 * 60000, log = () => {} } = {}) {
  if (!storage || !services?.get) throw new TypeError('storage and services are required');
  const hub = () => { const value = services.get('agent-hub'); return value?.version === 1 ? value.implementation : undefined; };
  const relay = () => { const value = services.get('agent-link-relay'); return value?.version === 1 && typeof value.implementation.subscribe === 'function' ? value.implementation : undefined; };
  const registry = new Map(); // agentId -> { owner, entry }
  const status = new Map();   // agentId -> runtime status
  const subscriptions = new Map(); // owner -> unsubscribe
  const positions = new Map(); // `${agentId}\n${streamId}` -> { epoch, seq }
  const timersByAgent = new Map();
  let stopped = false, started = false, sweepTimer, controller = new AbortController();

  const describe = agentId => {
    const known = registry.get(agentId);
    if (!known || known.entry.authorizationRevoked) return undefined;
    const current = hub()?.list(known.owner).find(agent => agent.id === agentId);
    if (!current || current.authorizationRevoked) return undefined;
    return { owner: known.owner, name: current.name, adapter: current.adapter, capabilities: current.capabilities ?? [] };
  };
  const request = (owner, agentId, capability, input, signal) => hub().request(owner, agentId, capability, input, signal);
  const source = createAgentSource({ storage, request, describe, now });
  const sync = createWorkspaceSync({ storage, source, onError: (error, context) => log('error', `[read-model] ${context.phase} ${context.agentId}: ${errorText(error)}`) });

  const setStatus = (agentId, patch) => {
    const previous = status.get(agentId) ?? { status: 'unknown', error: null, failures: 0, syncedAt: null, attemptAt: null, nextRetryAt: null };
    const next = { ...previous, ...patch };
    status.set(agentId, next);
    return next;
  };
  const relayConnected = (owner, entry) => {
    if (entry.adapter !== 'hayate-wss') return undefined;
    try { return relay()?.rosterStatus?.(owner, entry.endpoint)?.connected; } catch { return undefined; }
  };

  function schedule(agentId, delay = debounceMs, reason = 'change') {
    if (stopped || !registry.has(agentId)) return;
    const existing = timersByAgent.get(agentId);
    if (existing && existing.due <= now() + delay) return;
    if (existing) timers.clearTimeout(existing.timer);
    const timer = timers.setTimeout(() => { timersByAgent.delete(agentId); void refresh(agentId, { reason }); }, Math.max(0, delay));
    timer?.unref?.();
    timersByAgent.set(agentId, { timer, due: now() + delay });
  }

  /** One pull with a timeout. A slow or offline agent never blocks other agents or the HTTP routes. */
  async function refresh(agentId, { reason = 'manual', full = false } = {}) {
    if (stopped) return status.get(agentId);
    const known = registry.get(agentId);
    if (!known) return undefined;
    const agent = describe(agentId);
    if (!agent) { setStatus(agentId, { status: 'revoked', error: 'Agent authorization was revoked or the agent was removed', nextRetryAt: null }); return status.get(agentId); }
    if (!agent.capabilities.includes('streams')) { setStatus(agentId, { status: 'unsupported', error: 'Agent does not grant the streams capability', nextRetryAt: null }); return status.get(agentId); }
    if (relayConnected(known.owner, known.entry) === false) {
      // Known offline relay agent: not contacted; the stored view stays authoritative until it reconnects (roster event).
      schedule(agentId, refreshMs, 'offline');
      return setStatus(agentId, { status: 'offline', error: 'Agent is not connected', nextRetryAt: null });
    }
    setStatus(agentId, { status: status.get(agentId)?.status === 'online' ? 'online' : 'syncing', attemptAt: new Date(now()).toISOString(), syncing: true });
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]);
    try {
      const result = await sync.pull(agentId, { signal, full });
      const current = setStatus(agentId, { status: 'online', error: null, failures: 0, syncedAt: new Date(now()).toISOString(), nextRetryAt: null, syncing: false });
      if (!result.caughtUp) schedule(agentId, debounceMs, 'continue');
      else schedule(agentId, refreshMs, 'periodic');
      log('debug', `[read-model] ${reason} ${agentId}: ${result.appliedBatches} batch(es)`);
      return current;
    } catch (error) {
      if (stopped) return status.get(agentId);
      const failures = (status.get(agentId)?.failures ?? 0) + 1;
      const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.min(failures - 1, 16));
      const timedOut = signal.aborted && !controller.signal.aborted;
      const current = setStatus(agentId, { status: 'offline', error: timedOut ? `Agent did not answer within ${requestTimeoutMs} ms` : errorText(error), failures, nextRetryAt: new Date(now() + delay).toISOString(), syncing: false });
      log('warn', `[read-model] ${reason} ${agentId} failed (${failures}): ${current.error}`);
      schedule(agentId, delay, 'retry');
      return current;
    }
  }

  /** Applies one relay envelope: entry.appended is stored at once (idempotent by message id), everything that may change history pulls. */
  // Events of one agent are applied in arrival order (relay order); different agents never wait for each other.
  const ingesting = new Map();
  function ingest(owner, agentId, envelope) {
    const run = (ingesting.get(agentId) ?? Promise.resolve()).then(() => apply(owner, agentId, envelope));
    const tail = run.catch(() => {}); ingesting.set(agentId, tail);
    void tail.then(() => { if (ingesting.get(agentId) === tail) ingesting.delete(agentId); });
    return run;
  }
  async function apply(owner, agentId, envelope) {
    if (stopped || !registry.has(agentId)) return 'ignored';
    const key = `${agentId}\n${envelope.session}`;
    let last = positions.get(key);
    if (!last) {
      // After a restart the last read page's stream head (stored with the chat) is the position.
      const sync = (await storage.listChats(agentId)).find(item => item.id === envelope.session)?.metadata?.sync;
      if (typeof sync?.e === 'string' && Number.isSafeInteger(sync.s)) last = { epoch: sync.e, seq: sync.s };
    }
    if (last && last.epoch === envelope.epoch && envelope.seq <= last.seq) return 'duplicate';
    const contiguous = last && last.epoch === envelope.epoch && envelope.seq === last.seq + 1;
    positions.set(key, { epoch: envelope.epoch, seq: envelope.seq });
    if (LIVE_ONLY_KINDS.has(envelope.kind) && contiguous) return 'live';
    // Gap, reset, delivery status or an unknown kind: re-read that chat's newest page.
    if (!contiguous || !PUSH_KINDS.has(envelope.kind)) source.force(agentId, envelope.session);
    if (PUSH_KINDS.has(envelope.kind) && contiguous) {
      const message = envelope.data?.message;
      const op = source.messageOperation(envelope.session, message, now());
      const state = await storage.getSyncState(agentId);
      if (op && state.cursor?.positions?.v === POSITIONS_VERSION) {
        const chat = (await storage.listChats(agentId)).find(item => item.id === envelope.session);
        if (chat) {
          const batch = { from: state.cursor, cursor: { epoch: state.cursor.epoch, seq: state.cursor.seq + 1, positions: state.cursor.positions }, operations: [op] };
          const result = await sync.push(agentId, batch, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]) });
          // A concurrent pull moved the cursor: the message is not lost, that chat is re-read.
          if (result.status !== 'applied') source.force(agentId, envelope.session);
          // The chat summary (title, unread, updatedAt) follows with the debounced pull.
          schedule(agentId, debounceMs * 4, 'event');
          return result.status;
        }
      }
    }
    schedule(agentId, debounceMs, 'event');
    return 'pull';
  }

  function subscribe(owner) {
    if (subscriptions.has(owner)) return;
    const live = relay();
    if (!live) return;
    const unsubscribe = live.subscribe(owner, event => {
      if (stopped) return;
      if (event?.type === 'changed' || event?.type === 'roster') { void sweep(); for (const [agentId, known] of registry) if (known.owner === owner) schedule(agentId, debounceMs, event.type); return; }
      if (event?.type !== 'event' || !event.envelope || typeof event.relayAgent !== 'string') return;
      const entry = hub()?.list(owner).find(agent => agent.adapter === 'hayate-wss' && !agent.authorizationRevoked && agent.endpoint.endsWith('/agents/' + event.relayAgent));
      if (!entry || !registry.has(entry.id) || registry.get(entry.id).owner !== owner) return;
      void ingest(owner, entry.id, event.envelope).catch(error => { log('warn', `[read-model] event ${entry.id}: ${errorText(error)}`); schedule(entry.id, debounceMs, 'event-error'); });
    });
    subscriptions.set(owner, unsubscribe);
  }

  /** Reconciles the registry with the hub: new agents are synced, removed ones are purged from storage. */
  let sweeping = Promise.resolve();
  function sweep() { const run = sweeping.then(reconcile, reconcile); sweeping = run.catch(() => {}); return run; }
  async function reconcile() {
    const current = hub();
    if (!current || stopped) return;
    // Only a hub that can enumerate its principals is synchronized (an older hub keeps the live-only path).
    if (typeof current.owners !== 'function') return;
    const owners = current.owners();
    const seen = new Set();
    for (const owner of owners) {
      let agents; try { agents = current.list(owner); } catch { continue; }
      subscribe(owner);
      for (const entry of agents) {
        if (!AGENT_ID.test(entry.id) || entry.id.length > LIMITS.id) continue;
        seen.add(entry.id);
        const known = registry.get(entry.id);
        if (known && known.owner !== owner) { await purge(entry.id); }
        registry.set(entry.id, { owner, entry });
        if (!known || known.owner !== owner) schedule(entry.id, 0, 'discovered');
      }
    }
    for (const agentId of [...registry.keys()]) if (!seen.has(agentId)) await purge(agentId);
    for (const [owner, unsubscribe] of subscriptions) if (!owners.includes(owner)) { unsubscribe(); subscriptions.delete(owner); }
  }

  /** Clears a removed agent's stored data (reset with no operations); a later re-registration starts with a new snapshot. */
  async function purge(agentId) {
    registry.delete(agentId); status.delete(agentId); source.forget(agentId);
    const timer = timersByAgent.get(agentId); if (timer) { timers.clearTimeout(timer.timer); timersByAgent.delete(agentId); }
    for (const key of positions.keys()) if (key.startsWith(agentId + '\n')) positions.delete(key);
    await sync.idle(agentId).catch(() => {});
    if (await storage.getAgent(agentId)) {
      await storage.applyChanges(agentId, { id: 'purge:' + randomUUID(), reset: true, operations: [{ type: 'agent.upsert', agent: { id: agentId, metadata: { removed: true } } }] },
        { epoch: randomUUID(), seq: 0, positions: { v: POSITIONS_VERSION, complete: false } });
    }
  }

  /** Principal-scoped access to one stored partition, or a 404 without revealing whether the agent exists for someone else. */
  async function owned(principal, agentId, capability = 'streams') {
    if (typeof agentId !== 'string' || !AGENT_ID.test(agentId)) throw fail(400, 'Invalid agent id');
    const entry = hub()?.list(principal).find(agent => agent.id === agentId);
    if (!entry) throw fail(404, 'Agent not found');
    // The stored copy is served under the same grant as a live read: revoked or narrowed access hides it.
    if (entry.authorizationRevoked || !entry.capabilities?.includes(capability)) return { entry, stored: null };
    const stored = await storage.getAgent(agentId);
    return { entry, stored: usable(stored, principal) ? stored : null };
  }
  const usable = (stored, principal) => !!stored && stored.metadata?.owner === principal && stored.metadata?.removed !== true;
  const statusOf = (principal, entry) => {
    const value = status.get(entry.id);
    const connected = relayConnected(principal, entry);
    const base = entry.authorizationRevoked ? 'revoked' : connected === false ? 'offline' : value?.status ?? 'unknown';
    return { status: base, error: value?.error ?? (connected === false ? 'Agent is not connected' : null), syncedAt: value?.syncedAt ?? null, nextRetryAt: value?.nextRetryAt ?? null, ...(connected !== undefined ? { connected } : {}) };
  };

  return {
    storage,
    async start() {
      if (started) return; started = true; stopped = false;
      await sweep();
      sweepTimer = timers.setInterval(() => { void sweep().catch(error => log('warn', `[read-model] sweep: ${errorText(error)}`)); }, sweepMs);
      sweepTimer?.unref?.();
    },
    async stop() {
      stopped = true; controller.abort(Error('read model stopping'));
      if (sweepTimer) timers.clearInterval(sweepTimer);
      for (const { timer } of timersByAgent.values()) timers.clearTimeout(timer);
      timersByAgent.clear();
      for (const unsubscribe of subscriptions.values()) unsubscribe();
      subscriptions.clear();
      await sync.idle().catch(() => {});
      await storage.close();
    },
    sweep, refresh, purge, ingest,
    async idle() { await Promise.all(ingesting.values()); await sync.idle(); },
    status: agentId => status.get(agentId),

    /** Stored roster of the principal with runtime status (never contacts an agent). */
    async agents(principal) {
      const current = hub();
      if (!current) throw fail(409, 'Install backend plugin agent-hub to use this feature');
      return Promise.all(current.list(principal).map(async entry => {
        const stored = entry.authorizationRevoked ? null : await storage.getAgent(entry.id).catch(() => null);
        const valid = usable(stored, principal);
        return { id: entry.id, name: entry.name, adapter: entry.adapter, stored: !!valid, ...(valid ? { features: stored.metadata.features ?? [], ...(stored.metadata.lifecycle ? { lifecycle: stored.metadata.lifecycle } : {}) } : {}), ...statusOf(principal, entry) };
      }));
    },
    /** Stored projects and chat summaries in the shape of a live `streams list` + `projects list` answer. */
    async snapshot(principal, agentId) {
      const { entry, stored } = await owned(principal, agentId);
      if (!stored) return { agentId, stored: false, projects: [], streams: [], ...statusOf(principal, entry) };
      const [projects, chats] = await Promise.all([storage.listProjects(agentId), storage.listChats(agentId)]);
      return { agentId, stored: true, features: stored.metadata.features ?? [], ...(stored.metadata.lifecycle ? { lifecycle: stored.metadata.lifecycle } : {}), ...(stored.metadata.settings ? { settings: stored.metadata.settings } : {}),
        projects: projects.map(project => project.metadata?.project ?? { id: project.id, title: project.name }),
        streams: chats.map(chat => chat.metadata?.stream ?? { id: chat.id, title: chat.title, projectId: chat.projectId }), ...statusOf(principal, entry) };
    },
    /** Stored messages of one chat, newest page by default, in the shape of a live `messages read` answer (oldest first). */
    async messages(principal, agentId, streamId, { before, limit } = {}) {
      if (typeof streamId !== 'string' || !STREAM_ID.test(streamId)) throw fail(400, 'Invalid chat id');
      const { entry, stored } = await owned(principal, agentId, 'messages');
      const chat = stored ? (await storage.listChats(agentId)).find(item => item.id === streamId) : undefined;
      if (!chat) return { id: streamId, stored: false, messages: [], ...statusOf(principal, entry) };
      let page;
      try { page = await storage.getMessages(agentId, streamId, { ...(before ? { before } : {}), limit: limit ?? 40 }); }
      catch (error) { if (error?.code === 'INVALID_ARGUMENT') throw fail(400, error.message); throw error; }
      const summary = chat.metadata?.stream ?? { id: chat.id, title: chat.title, projectId: chat.projectId };
      return { ...summary, id: streamId, stored: true, messages: page.messages.map(message => message.content), hasOlder: page.hasOlder, olderCursor: page.hasOlder ? page.olderCursor : null, ...statusOf(principal, entry) };
    },
  };
}
