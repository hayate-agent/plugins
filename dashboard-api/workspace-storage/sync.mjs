/**
 * Shared synchronisation core for the WebUI workspace read model. It exists
 * once for all storage adapters and knows nothing about databases: it reads
 * the stored cursor, obtains changes from an agent source and hands each batch
 * to `storage.applyChanges` together with the new cursor, so data and cursor
 * are committed atomically by the adapter.
 *
 * Source contract (implemented by the agent integration, not here):
 *   snapshot(agentId, { signal })            -> { cursor, operations }            full state, applied with reset
 *   changesSince(agentId, cursor, { signal }) -> { cursor, operations, reset? }   incremental; reset:true = full replacement
 *     may throw an error with `code: 'CURSOR_GONE'` when the agent can no longer
 *     answer from that cursor (history compacted, other epoch); the core then
 *     falls back to a full snapshot.
 *   Both may return `more: true` to page large states: every page carries the
 *   cursor that is valid once that page is stored, and the core continues with
 *   `changesSince(thatCursor)`. A stored cursor therefore always describes
 *   exactly the data that is durable, never more.
 *
 * Guarantees:
 *   - per-agent serialisation; different agents never block each other
 *   - deterministic change-set ids (agent + from + to cursor), so a retry after
 *     a crash or a duplicated push is recognised by the storage as duplicate
 *   - compare-and-set on the stored cursor (`expectedCursor`), so two backend
 *     instances cannot interleave and skip a range
 *   - pushed batches are applied only when contiguous with the stored cursor;
 *     a gap triggers a pull instead of storing a cursor past missing data
 */
import { createHash, randomUUID } from 'node:crypto';
import { WorkspaceStorageError, normalizeCursor, requireId, sameCursor, LIMITS } from './contract.mjs';

const cursorKey = cursor => cursor ? `${cursor.epoch}:${cursor.seq}` : 'none';
export function changeSetId(agentId, from, to, reset = false) {
  return 'sync:' + createHash('sha256').update(JSON.stringify([agentId, cursorKey(from), cursorKey(to), reset])).digest('base64url').slice(0, 43);
}
export function createWorkspaceSync({ storage, source, onError = () => {}, maxRounds = 64 } = {}) {
  if (!storage || typeof storage.applyChanges !== 'function') throw new TypeError('storage is required');
  if (!source || typeof source.snapshot !== 'function' || typeof source.changesSince !== 'function') throw new TypeError('source must implement snapshot and changesSince');
  const running = new Map(); // agentId -> promise chain

  const serial = (agentId, task) => {
    const previous = running.get(agentId) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tail = next.catch(() => {});
    running.set(agentId, tail);
    tail.then(() => { if (running.get(agentId) === tail) running.delete(agentId); });
    return next;
  };

  /**
   * Writes one bounded batch atomically together with its target cursor.
   * Sources page large histories with `more: true`; an oversized batch is
   * rejected rather than split, because a partially written batch must never
   * carry a cursor.
   */
  async function write(agentId, from, batch, expected = from, attempt = '') {
    const to = normalizeCursor(batch.cursor, 'source.cursor');
    const reset = batch.reset === true;
    const operations = batch.operations ?? [];
    if (!Array.isArray(operations) || operations.length > LIMITS.operations)
      throw new WorkspaceStorageError('INVALID_ARGUMENT', `a sync batch holds at most ${LIMITS.operations} operations; the source must page with more:true`, { agentId });
    return storage.applyChanges(agentId, { id: changeSetId(agentId, from, to, reset) + attempt, reset, operations }, to, { expectedCursor: expected });
  }

  /** Pulls until the agent reports no further changes (bounded by maxRounds). Returns the stored sync state plus `caughtUp`. */
  async function pull(agentId, { signal, full = false } = {}) {
    requireId(agentId, 'agentId');
    return serial(agentId, async () => {
      let rounds = 0, applied = 0, caughtUp = false;
      let state = await storage.getSyncState(agentId);
      let forceSnapshot = full || state.cursor === null;
      while (rounds++ < maxRounds) {
        signal?.throwIfAborted?.();
        let batch;
        if (forceSnapshot) batch = { ...(await source.snapshot(agentId, { signal })), reset: true };
        else {
          try { batch = await source.changesSince(agentId, state.cursor, { signal }); }
          catch (error) {
            if (error?.code !== 'CURSOR_GONE') throw error;
            forceSnapshot = true; continue;
          }
        }
        const target = normalizeCursor(batch.cursor, 'source.cursor');
        const empty = !batch.reset && !(batch.operations?.length);
        if (empty && sameCursor(target, state.cursor)) { caughtUp = true; break; }
        // A pulled snapshot is a deliberate new generation (initial, forced or
        // after CURSOR_GONE); it has no redelivery and must never be mistaken
        // for an earlier reset with the same cursors.
        const result = await write(agentId, state.cursor, batch, state.cursor, batch.reset ? ':' + randomUUID() : '');
        if (result.status === 'applied') applied++;
        state = await storage.getSyncState(agentId);
        forceSnapshot = false;
        if (batch.more !== true) { caughtUp = true; break; }
      }
      // caughtUp:false = maxRounds exhausted; the caller schedules another pull.
      return { ...state, appliedBatches: applied, caughtUp };
    });
  }

  /**
   * Applies a pushed batch `{ from, cursor, operations, reset? }`. It is stored
   * only if `from` equals the stored cursor (or it is a reset). Otherwise the
   * push is a gap or a replay: the core pulls from the agent to close it.
   * Returns { status: 'applied'|'duplicate'|'stale'|'resynced', cursor }.
   */
  async function push(agentId, batch, { signal } = {}) {
    requireId(agentId, 'agentId');
    if (!batch || typeof batch !== 'object') throw new WorkspaceStorageError('INVALID_ARGUMENT', 'batch must be an object');
    const outcome = await serial(agentId, async () => {
      const state = await storage.getSyncState(agentId);
      const from = batch.from == null ? null : normalizeCursor(batch.from, 'batch.from');
      const target = normalizeCursor(batch.cursor, 'batch.cursor');
      // Already covered by the stored cursor (redelivery of an incremental batch
      // or of a reset that was followed by newer data): no effect, no pull.
      const covered = state.cursor && target.epoch === state.cursor.epoch && target.seq <= state.cursor.seq;
      if (batch.reset === true) {
        if (covered) return { result: { status: 'duplicate', cursor: state.cursor } };
        // The id derives from the delivered batch only, so a redelivery maps to the same change set.
        return { result: await write(agentId, from, batch, state.cursor) };
      }
      if (!sameCursor(from, state.cursor)) return covered ? { result: { status: 'duplicate', cursor: state.cursor } } : { gap: true, state };
      const result = await write(agentId, from, batch);
      return { result };
    });
    if (outcome.result) return outcome.result;
    try { const state = await pull(agentId, { signal }); return { status: 'resynced', cursor: state.cursor }; }
    catch (error) { onError(error, { agentId, phase: 'gap' }); throw error; }
  }

  return {
    pull, push,
    /** Waits for all queued work of an agent (or all agents). */
    async idle(agentId) { if (agentId) await running.get(agentId); else await Promise.all(running.values()); },
  };
}
