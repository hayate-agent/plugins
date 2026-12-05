import { inspectSessionWorktree } from './context.mjs';
import { selectOwnedChanges } from './selection.mjs';
import { inspectPushTarget, inspectCommitOnlyTarget } from './target.mjs';
import { prepareReviewTree } from './prepared-tree.mjs';
import { fingerprintReviewState } from './push-review.mjs';
import { assertLocalGitConfigSafe } from './git-config-guard.mjs';
import { inspectCommitPaths } from './commit-paths.mjs';
import { assertFeatureTarget } from './branch-policy.mjs';

// A preview is evidence for a later decision, never the decision itself. It may
// inspect the remote and create temporary Git objects, but does not commit/push.
export async function previewDecision({ executionContexts, sessionKey, paths, remote, ref, noPush = false, signal }, deps = {}) {
  const inspect = deps.inspect ?? inspectSessionWorktree;
  const guard = deps.guard ?? assertLocalGitConfigSafe;
  const targetFor = deps.target ?? (noPush ? inspectCommitOnlyTarget : inspectPushTarget);
  const treeFor = deps.tree ?? prepareReviewTree;
  const snapshot = await inspect(executionContexts, sessionKey, { signal });
  assertFeatureTarget(snapshot, ref, noPush);
  await guard(snapshot.root, undefined, signal);
  const selected = selectOwnedChanges(snapshot.entries, paths);
  const target = await targetFor(snapshot, remote, ref, { signal });
  const tree = await treeFor(snapshot, selected, { signal });
  const commitPaths = await (deps.commitPaths ?? inspectCommitPaths)(snapshot, target, { signal });
  const fingerprint = fingerprintReviewState(snapshot, target, tree);
  const after = await inspect(executionContexts, sessionKey, { signal });
  if (after.root !== snapshot.root || after.fingerprint !== snapshot.fingerprint) throw new Error('Worktree changed during preview');
  const targetAfter = await targetFor(after, remote, ref, { signal });
  if (targetAfter.fingerprint !== target.fingerprint) throw new Error('Push target changed during preview');
  return { root: snapshot.root, paths: selected, remote, ref, noPush, head: snapshot.head, tree,
    worktreeFingerprint: snapshot.fingerprint, targetFingerprint: target.fingerprint,
    commits: target.commits, commitPaths, fingerprint };
}
