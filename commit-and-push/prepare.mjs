import { inspectSessionWorktree } from './context.mjs';
import { reviewPushSnapshot } from './push-review.mjs';
import { selectOwnedChanges } from './selection.mjs';
import { validateSnapshot } from './validation.mjs';
import { inspectPushTarget, inspectCommitOnlyTarget } from './target.mjs';
import { assertLocalGitConfigSafe } from './git-config-guard.mjs';
import { assertFeatureTarget } from './branch-policy.mjs';

// Dependency injection permits isolated tests. authorizeControl must consult a
// trusted ownership source; a session directory or a path list is not proof.
export async function prepareCommit({ executionContexts, sessionKey, paths, remote, ref, noPush = false, authorizeControl, authorizePaths, authorizeEvidence, review, validationCommands, signal, inspectSession = inspectSessionWorktree, reviewChanges = reviewPushSnapshot, validate = validateSnapshot, inspectTarget = inspectPushTarget, guardGit = assertLocalGitConfigSafe }) {
  if (typeof authorizeControl !== 'function') throw new Error('Worktree control verifier is required');
  // Capture configuration before the first await: a reload during review must
  // not change which commands authorize this particular preparation.
  if (!Array.isArray(validationCommands)) throw new Error('Configured validation commands are required');
  const validationPlan = Object.freeze(validationCommands.map(command => {
    if (!command || typeof command.file !== 'string' || !command.file || command.file.includes('\0') ||
        !Array.isArray(command.args) || !command.args.every(x => typeof x === 'string' && !x.includes('\0')) ||
        !Number.isSafeInteger(command.timeoutMs) || command.timeoutMs < 1) throw new Error('Invalid configured validation command');
    return Object.freeze({ file: command.file, args: Object.freeze([...command.args]), timeoutMs: command.timeoutMs });
  }));
  const initial = await inspectSession(executionContexts, sessionKey, { signal });
  assertFeatureTarget(initial, ref, noPush);
  if (await authorizeControl(initial.root, sessionKey, signal) !== true) throw new Error('Worktree is not controlled by this session');
  const gitConfig = await guardGit(initial.root, undefined, signal);
  const selected = selectOwnedChanges(initial.entries, paths);
  if (typeof authorizePaths !== 'function' || await authorizePaths(initial, selected, signal) !== true) throw new Error('Protected path check did not authorize changes');
  const result = await reviewChanges(initial.root, remote, ref, review, { signal, paths: selected, authorizeEvidence, ...(noPush ? { inspectTarget: inspectCommitOnlyTarget } : {}) });
  if (initial.fingerprint !== result.snapshot.fingerprint || initial.root !== result.snapshot.root) {
    throw new Error('Worktree changed before or during review');
  }
  selectOwnedChanges(result.snapshot.entries, paths);
  if (!result.target || result.target.remote !== remote || result.target.ref !== ref ||
      typeof result.target.fingerprint !== 'string' || !result.target.fingerprint ||
      !Array.isArray(result.target.commits)) throw new Error('Review returned an invalid push target');
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.tree ?? '') || result.tree.length !== initial.head?.length) throw new Error('Review returned an invalid prepared tree');
  const validation = await validate(result.snapshot, validationPlan, { signal });
  if (!validation || validation.fingerprint !== result.snapshot.fingerprint ||
      validation.count !== validationPlan.length) throw new Error('Validation did not verify reviewed state and all configured commands');
  // Validation can take time; its worktree checks do not check the push target.
  await guardGit(initial.root, gitConfig, signal);
  const currentTarget = await (noPush ? inspectCommitOnlyTarget : inspectTarget)(result.snapshot, remote, ref, { signal });
  await guardGit(initial.root, gitConfig, signal);
  if (!currentTarget || currentTarget.fingerprint !== result.target.fingerprint) {
    throw new Error('Push target changed during validation');
  }
  return { snapshot: result.snapshot, target: result.target, tree: result.tree, review: result.review, validation, paths: selected, gitConfig };
}
