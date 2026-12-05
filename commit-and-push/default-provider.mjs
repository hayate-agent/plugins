import { createCommitAndPushProvider } from './provider.mjs';
import { createPiReviewer } from './pi-reviewer.mjs';
import { inspectSessionWorktree } from './context.mjs';
import { discoverValidationCommands } from './default-validation.mjs';

// Decisions come from an independently registered trusted service, not tool arguments.
// A missing capability is not an affirmative decision.
export function createDefaultProvider(api, { review, reviewerFactory = createPiReviewer, inspectSession = inspectSessionWorktree, discoverChecks = discoverValidationCommands } = {}) {
  const configuredReview = review ?? (async (payload, signal) => {
    let config = {};
    if (api.config?.read) {
      try { config = await api.config.read('commit-and-push.json'); }
      catch (error) { if (error?.code !== 'ENOENT') throw error; }
    }
    const options = config.reviewer ?? {};
    if (!options || typeof options !== 'object' || Array.isArray(options) ||
        Object.keys(options).some(key => !['model', 'fallbackModels'].includes(key))) {
      throw new TypeError('Invalid commit-and-push reviewer configuration');
    }
    return reviewerFactory(options)(payload, signal);
  });
  const decision = async (method, ...args) => {
    const service = api.services?.get('commit-and-push-decisions');
    const fn = service?.version === 1 && service.implementation?.[method];
    if (typeof fn !== 'function') return false;
    return await fn.apply(service.implementation, args) === true;
  };
  const requireDecisions = () => {
    const service = api.services?.get('commit-and-push-decisions');
    const implementation = service?.version === 1 && service.implementation;
    if (!implementation || ['authorizeControl', 'authorizePaths', 'authorizeEvidence'].some(name => typeof implementation[name] !== 'function')) {
      const error = new Error('Commit-and-push decision service unavailable');
      error.code = 'COMMIT_AND_PUSH_DECISIONS_UNAVAILABLE';
      throw error;
    }
  };
  return createCommitAndPushProvider({
    authorizeControl: (...args) => decision('authorizeControl', ...args),
    authorizePaths: (...args) => decision('authorizePaths', ...args),
    authorizeEvidence: (...args) => decision('authorizeEvidence', ...args),
    review: configuredReview,
    async validationCommands({ sessionKey, signal }) {
      requireDecisions();
      const snapshot = await inspectSession(api.executionContexts, sessionKey, { signal });
      return discoverChecks(snapshot.root);
    },
  });
}
