import { inspectSessionWorktree } from './context.mjs';

// The command's approval is a decision about this exact preview, not a review.
// Evidence is authorized only when the complete composite fingerprint matches.
export function createDecisionService(store, executionContexts, inspect = inspectSessionWorktree) {
  const samePaths = (a, b) => Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((path, i) => path === b[i]);
  return Object.freeze({
    requestDecision(state, { sessionKey }) {
      return { requestId: store.request(state, sessionKey) };
    },
    async authorizeControl(root, sessionKey, signal) {
      const state = store.approved(sessionKey);
      if (!state || state.root !== root || signal?.aborted) return false;
      const current = await inspect(executionContexts, sessionKey, { signal });
      return !signal?.aborted && current.root === root && current.fingerprint === state.worktreeFingerprint;
    },
    async authorizePaths(snapshot, paths, signal, sessionKey, kind) {
      const state = store.approved(sessionKey);
      return !signal?.aborted && !!state && snapshot.root === state.root &&
        snapshot.fingerprint === state.worktreeFingerprint &&
        samePaths(paths, kind === 'selected' ? state.paths : kind === 'commits' ? state.commitPaths : undefined);
    },
    async authorizeEvidence(payload, signal, sessionKey) {
      const state = store.approved(sessionKey);
      return !signal?.aborted && !!state && payload.snapshot?.root === state.root &&
        payload.snapshot.fingerprint === state.worktreeFingerprint &&
        payload.target?.remote === state.remote && payload.target?.ref === state.ref &&
        payload.target?.fingerprint === state.targetFingerprint &&
        payload.tree === state.tree && payload.fingerprint === state.fingerprint;
    },
  });
}
