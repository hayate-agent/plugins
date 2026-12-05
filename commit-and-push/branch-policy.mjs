// Match the original Pi extension's protected-branch classification. This is
// specific to the commit-and-push operation, not a worktree ownership policy.
export const isProtectedBranch = branch => /^(main|master|trunk|develop|development|release(?:\/.*)?|hotfix(?:\/.*)?)$/i.test(branch ?? '');

// A push destination must be explicitly selected before preview/review. Never
// silently replace the ref after evidence and operator decisions are bound.
export function assertFeatureTarget(snapshot, ref, noPush) {
  const validRef = typeof ref === 'string' && ref.startsWith('refs/heads/');
  const protectedTarget = validRef && isProtectedBranch(ref.slice('refs/heads/'.length));
  if (!noPush && (protectedTarget || (isProtectedBranch(snapshot.branch) && !validRef))) {
    throw new Error('Protected branch requires a reviewed feature-branch target');
  }
}
