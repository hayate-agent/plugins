import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { inspectChanges } from './inspect.mjs';
import { inspectPushTarget } from './target.mjs';
import { reviewSnapshot } from './review.mjs';
import { collectCommitEvidence } from './commit-evidence.mjs';
import { collectWorktreeEvidence } from './worktree-evidence.mjs';
import { prepareReviewTree } from './prepared-tree.mjs';
import { collectPreparedEvidence } from './prepared-evidence.mjs';

// The preview and reviewer must use exactly the same state binding. This is a
// fingerprint only: it is neither an ownership decision nor a review receipt.
export function fingerprintReviewState(snapshot, target, tree) {
  if (typeof snapshot?.fingerprint !== 'string' || !snapshot.fingerprint ||
      typeof target?.fingerprint !== 'string' || !target.fingerprint ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree ?? '') || tree.length !== snapshot.head?.length) {
    throw new Error('Invalid review state');
  }
  return createHash('sha256').update(JSON.stringify([snapshot.fingerprint, target.fingerprint, tree])).digest('hex');
}

// The caller must provide a trusted reviewer that reviews both the prepared
// changes and every commit in target.commits against target.base. This function
// binds its result to a freshly observed target, but does not establish reviewer
// independence, ownership, or authorize subsequent Git operations.
export async function reviewPushSnapshot(cwd, remote, ref, review, options = {}) {
  if (typeof review !== 'function') throw new TypeError('A reviewer is required');
  // The reviewer may be remote. A trusted integration-owned policy must inspect
  // the complete payload before it leaves this process; tool input cannot grant
  // permission to disclose credentials or protected paths.
  if (typeof options.authorizeEvidence !== 'function') throw new TypeError('An evidence disclosure policy is required');
  const inspect = options.inspect ?? inspectChanges;
  const inspectTarget = options.inspectTarget ?? inspectPushTarget;
  const prepareTree = options.prepareTree ?? prepareReviewTree;
  let originalSnapshot;
  let originalTarget;
  let originalTree;
  const inspectCombined = async () => {
    const snapshot = await inspect(cwd, options);
    const target = await inspectTarget(snapshot, remote, ref, options);
    if (!target || typeof target.fingerprint !== 'string' || !target.fingerprint ||
        !Array.isArray(target.commits) || !(target.base === null || typeof target.base === 'string')) {
      throw new Error('Invalid target snapshot');
    }
    if (typeof snapshot?.fingerprint !== 'string' || !snapshot.fingerprint) throw new Error('Invalid worktree snapshot');
    const tree = await prepareTree(snapshot, options.paths, { signal: options.signal });
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(tree ?? '') || tree.length !== snapshot.head?.length) throw new Error('Invalid prepared review tree');
    originalSnapshot = snapshot;
    originalTarget = target;
    originalTree = tree;
    const fingerprint = fingerprintReviewState(snapshot, target, tree);
    return { ...snapshot, fingerprint, target, tree };
  };
  const result = await reviewSnapshot(cwd, async (combined, signal) => {
    const { target, tree, ...snapshot } = combined;
    // The reviewer must explicitly identify the composite it reviewed. This
    // binds the receipt to both the worktree and push target; the integration
    // must still establish reviewer independence rather than accepting input.
    const reviewedFingerprint = combined.fingerprint;
    const collect = options.collectCommitEvidence ?? collectCommitEvidence;
    const commitEvidence = await collect(originalSnapshot, target, { signal });
    if (!Array.isArray(commitEvidence) || commitEvidence.length !== target.commits.length ||
        commitEvidence.some((item, index) => !item || item.id !== target.commits[index] ||
          typeof item.metadata !== 'string' || typeof item.patch !== 'string')) {
      throw new Error('Commit evidence does not cover the inspected push range');
    }
    const collectWorktree = options.collectWorktreeEvidence ?? collectWorktreeEvidence;
    const worktreeEvidence = await collectWorktree(originalSnapshot, { signal });
    if (!worktreeEvidence || !Buffer.isBuffer(worktreeEvidence.staged) ||
        !Buffer.isBuffer(worktreeEvidence.unstaged) || !Array.isArray(worktreeEvidence.untracked)) {
      throw new Error('Invalid worktree review evidence');
    }
    const collectPrepared = options.collectPreparedEvidence ?? collectPreparedEvidence;
    const preparedEvidence = await collectPrepared(originalSnapshot, tree, { signal });
    if (!Buffer.isBuffer(preparedEvidence)) throw new Error('Invalid prepared tree review evidence');
    const reviewSnapshot = { ...snapshot, fingerprint: originalSnapshot.fingerprint };
    // A disclosure policy receives the same evidence as the reviewer. Reject
    // mutation by that asynchronous callback, including changes to Buffer bytes;
    // otherwise a receipt could bind the original tree to different evidence.
    const payload = { snapshot: reviewSnapshot, target, fingerprint: reviewedFingerprint, commits: commitEvidence, worktree: worktreeEvidence, tree, preparedEvidence };
    const evidenceHash = () => createHash('sha256').update(serialize(payload)).digest('hex');
    const beforeAuthorization = evidenceHash();
    let authorized;
    try {
      authorized = await options.authorizeEvidence(payload, signal);
    } catch {
      // Policy implementations may include sensitive payloads in diagnostics.
      throw new Error('Review evidence disclosure policy failed');
    }
    if (authorized !== true) throw new Error('Review evidence disclosure not authorized');
    if (evidenceHash() !== beforeAuthorization) throw new Error('Review evidence changed during disclosure authorization');
    let receipt;
    try {
      receipt = await review(reviewSnapshot, target, signal, reviewedFingerprint, commitEvidence, worktreeEvidence, tree, preparedEvidence);
    } catch {
      // Reviewer exceptions may echo evidence or credential-bearing URLs.
      throw new Error('Independent review failed or was interrupted');
    }
    // A reviewer can retain and mutate the evidence it receives. Do not bind a
    // passing receipt to the original tree if the reviewed payload changed.
    if (evidenceHash() !== beforeAuthorization) throw new Error('Review evidence changed during review');
    if (!receipt || receipt.reviewedFingerprint !== reviewedFingerprint) {
      throw new Error('Review evidence does not match the prepared push');
    }
    return receipt;
  }, { ...options, inspect: inspectCombined });
  return { snapshot: originalSnapshot, target: originalTarget, tree: originalTree, review: result.review };
}
