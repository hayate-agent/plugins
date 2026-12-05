import { registerCommitAndPushProvider } from './provider.mjs';
import { createProcessReviewer } from './reviewer-process.mjs';
import { createPiReviewer } from './pi-reviewer.mjs';
import { rejectKnownCredentials } from './evidence-credentials.mjs';

// Intended for a host-owned plugin module, not tool arguments. The host owner
// supplies its existing control, path and disclosure decisions and validation
// plan; this factory introduces no worktree ownership policy of its own.
export function createProviderPlugin({ reviewer, piReviewer, credentialMarkers = [], authorizeControl, authorizePaths, authorizeEvidence, validationCommands, protectedPaths = [] } = {}) {
  if (reviewer !== undefined && piReviewer !== undefined) throw new TypeError('Choose one reviewer backend');
  const review = reviewer === undefined ? createPiReviewer(piReviewer) : createProcessReviewer(reviewer);
  const disclosure = rejectKnownCredentials(credentialMarkers, authorizeEvidence);
  return Object.freeze({
    apiVersion: 1,
    activate(api) {
      registerCommitAndPushProvider(api, { authorizeControl, authorizePaths,
        authorizeEvidence: disclosure, validationCommands, protectedPaths, review });
    },
  });
}
