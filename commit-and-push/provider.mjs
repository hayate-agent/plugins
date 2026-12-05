// Compose a provider from trusted integration capabilities, never tool input.
// This adapter does not establish worktree ownership or reviewer independence.
export function createCommitAndPushProvider({ authorizeControl, authorizePaths, authorizeEvidence, review, validationCommands, protectedPaths = [] } = {}) {
  for (const fn of [authorizeControl, authorizePaths, authorizeEvidence, review, validationCommands]) {
    if (typeof fn !== 'function') throw new TypeError('Commit-and-push provider capabilities are required');
  }
  if (!Array.isArray(protectedPaths) || !protectedPaths.every(path => typeof path === 'string')) {
    throw new TypeError('Invalid protected paths');
  }
  return Object.freeze({
    authorizeControl, authorizePaths, authorizeEvidence, validationCommands,
    protectedPaths: Object.freeze([...protectedPaths]),
    review(snapshot, target, signal, fingerprint, commits, worktree, tree, preparedEvidence) {
      return review({ snapshot, target, fingerprint, commits, worktree, tree, preparedEvidence }, signal);
    },
  });
}

// Register during plugin activation; the actual capabilities must be supplied by
// trusted host integration, not by the model or the workflow's tool arguments.
export function registerCommitAndPushProvider(api, capabilities) {
  if (typeof api?.registerService !== 'function') throw new TypeError('Host service registration required');
  const provider = createCommitAndPushProvider(capabilities);
  api.registerService('commit-and-push-provider', 1, provider);
  return provider;
}
