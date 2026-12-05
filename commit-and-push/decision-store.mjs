import { randomBytes } from 'node:crypto';

// Memory-only decision ledger. Calling request never grants a decision; approve
// must only be exposed through an authenticated operator channel. A restart loses
// pending and approved decisions and requires a new request.
export function createDecisionStore({ nonce = () => randomBytes(16).toString('hex') } = {}) {
  const pending = new Map(), approved = new Map();
  function validSession(key) { return typeof key === 'string' && key.length > 0; }
  function validState(state) {
    return state && typeof state.root === 'string' && state.root.length > 0 &&
      typeof state.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(state.fingerprint);
  }
  return Object.freeze({
    request(state, sessionKey) {
      if (!validSession(sessionKey) || !validState(state)) throw new Error('Invalid decision request');
      const id = nonce();
      if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || pending.has(id)) throw new Error('Invalid decision request ID');
      // Retain a detached copy: later mutation by the requesting caller must
      // not alter what the operator is asked to inspect.
      pending.set(id, { sessionKey, state: structuredClone(state) });
      return id;
    },
    inspect(id, sessionKey) {
      const item = pending.get(id);
      return item && item.sessionKey === sessionKey ? structuredClone(item.state) : undefined;
    },
    // Called only by the authenticated operator command, never by a model tool.
    inspectRequest(id) {
      const item = pending.get(id);
      return item ? structuredClone(item.state) : undefined;
    },
    approveRequest(id) {
      const item = pending.get(id);
      if (!item) return false;
      pending.delete(id);
      approved.set(item.sessionKey, item);
      return true;
    },
    approve(id, sessionKey) {
      const item = pending.get(id);
      if (!item || item.sessionKey !== sessionKey) return false;
      pending.delete(id);
      approved.set(sessionKey, item);
      return true;
    },
    approved(sessionKey) {
      const item = approved.get(sessionKey);
      return item ? structuredClone(item.state) : undefined;
    },
    matches(state, sessionKey) {
      const item = approved.get(sessionKey);
      return !!item && validState(state) && item.state.root === state.root && item.state.fingerprint === state.fingerprint;
    },
    revoke(sessionKey) {
      approved.delete(sessionKey);
      for (const [id, item] of pending) if (item.sessionKey === sessionKey) pending.delete(id);
    },
  });
}
