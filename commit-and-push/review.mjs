import { inspectChanges } from './inspect.mjs';

// The review callback must be supplied by the eventual Hayate integration.
// A passing result binds to the exact snapshot before AND after the review.
export async function reviewSnapshot(cwd, review, options = {}) {
  if (typeof review !== 'function') throw new TypeError('A reviewer is required');
  const inspect = options.inspect ?? inspectChanges;
  const before = await inspect(cwd, options);
  if (!before || !Array.isArray(before.entries) || typeof before.fingerprint !== 'string' || !before.fingerprint) {
    throw new Error('Invalid review snapshot');
  }
  if (!before.entries.length) throw new Error('No changes to review');
  const result = await review(before, options.signal);
  if (!result || result.status !== 'passed' || !Array.isArray(result.findings)) {
    throw new Error('Review did not return a valid passing result');
  }
  if (result.findings.some(f => !f || typeof f !== 'object' || !['P0', 'P1', 'P2', 'P3'].includes(f.priority))) {
    throw new Error('Review returned malformed findings');
  }
  if (result.findings.some(f => (f.priority === 'P0' || f.priority === 'P1') &&
    (f.disposition !== 'false-positive' || typeof f.evidence !== 'string' || !f.evidence.trim()))) {
    throw new Error('Review has unresolved P0/P1 findings');
  }
  const after = await inspect(cwd, options);
  if (!after || typeof after.fingerprint !== 'string' || !after.fingerprint || before.fingerprint !== after.fingerprint) {
    throw new Error('Worktree changed during review');
  }
  return { snapshot: after, review: result };
}
