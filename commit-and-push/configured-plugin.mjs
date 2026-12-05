import { createPlugin } from './index.mjs';
import { createProviderPlugin } from './provider-plugin.mjs';
import { inspectSessionWorktree } from './context.mjs';
import { discoverValidationCommands } from './default-validation.mjs';

// A host-owned module can export this composed plugin as its default export.
// Trusted configuration is supplied at startup, never by a tool call.
export function createConfiguredPlugin(configuration, workflowDependencies, inspectSession = inspectSessionWorktree) {
  const workflow = createPlugin(workflowDependencies);
  return Object.freeze({
    apiVersion: 1,
    activate(api) {
      const validationCommands = configuration.validationCommands ?? (async ({ sessionKey, signal }) => {
        const snapshot = await inspectSession(api.executionContexts, sessionKey, { signal });
        return discoverValidationCommands(snapshot.root);
      });
      createProviderPlugin({ ...configuration, validationCommands }).activate(api);
      workflow.activate(api);
    },
  });
}
