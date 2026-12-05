// Adapter for an independently supplied, trusted review backend. The backend is
// deliberately not taken from tool input and must review the entire payload.
// This module does not authorize disclosure or provide a model backend.
export function createReviewerAdapter(backend) {
  if (typeof backend !== 'function') throw new TypeError('Independent review backend required');
  return async (snapshot, target, signal, fingerprint, commits, worktree, tree, preparedEvidence) => {
    if (signal?.aborted || typeof fingerprint !== 'string' || !fingerprint ||
        !snapshot || !target || !Array.isArray(target.commits) || !Array.isArray(commits) ||
        commits.length !== target.commits.length ||
        commits.some((c, i) => !c || c.id !== target.commits[i] || typeof c.metadata !== 'string' || typeof c.patch !== 'string') ||
        !worktree || !Buffer.isBuffer(worktree.staged) || !Buffer.isBuffer(worktree.unstaged) ||
        !Array.isArray(worktree.untracked) || typeof tree !== 'string' || !Buffer.isBuffer(preparedEvidence)) {
      throw new Error('Invalid complete review payload');
    }
    // v8 serialization preserves binary diffs; clone to prevent a backend from
    // modifying the evidence owned by the workflow during its asynchronous call.
    const { serialize, deserialize } = await import('node:v8');
    const payload = deserialize(serialize({ snapshot, target, fingerprint, commits, worktree, tree, preparedEvidence }));
    const before = serialize(payload);
    const result = await backend(payload, signal);
    if (!before.equals(serialize(payload))) throw new Error('Review payload changed during review');
    if (signal?.aborted || !result || result.reviewedFingerprint !== fingerprint ||
        result.status !== 'passed' || !Array.isArray(result.findings)) {
      throw new Error('Independent review did not pass for this payload');
    }
    return result;
  };
}
