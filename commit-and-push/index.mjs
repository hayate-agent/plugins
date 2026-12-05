import { inspectSessionWorktree } from './context.mjs';
import { runWorkflow } from './workflow.mjs';
import { previewDecision } from './decision-preview.mjs';
import { createDecisionStore } from './decision-store.mjs';
import { registerDecisionCommand } from './decision-command.mjs';
import { createDecisionService } from './decision-service.mjs';
// The factory permits controlled orchestration tests without executing Git.
// The production export uses the actual workflow dependencies.
export function createPlugin(workflowDependencies, preview = previewDecision) { return {
  apiVersion: 1,
  activate(api) {
    if (!api.services?.get('commit-and-push-decisions') && typeof api.registerCommand === 'function' && typeof api.registerService === 'function') {
      const store = createDecisionStore();
      registerDecisionCommand(api, store);
      api.registerService('commit-and-push-decisions', 1, createDecisionService(store, api.executionContexts));
    }
    api.registerTool({
      name: 'plugin_commit_and_push',
      description: 'Review and validate the session changes, then commit and optionally push. Uses the PI reviewer and trusted decision service by default.',
      parameters: { type: 'object', additionalProperties: false, required: ['paths', 'remote', 'ref', 'message'], properties: {
        paths: { type: 'array', items: { type: 'string' }, minItems: 1 }, remote: { type: 'string' }, ref: { type: 'string' }, message: { type: 'string' }, noPush: { type: 'boolean' },
      } },
      async execute(input, context) {
        try { return JSON.stringify(await runWorkflow(api, input, context, workflowDependencies)); }
        catch (error) {
          // Do not surface provider diagnostics or sensitive evidence. Preserve
          // the uncertainty of effectful failures without automatic replay.
          if (error?.code === 'COMMIT_AND_PUSH_PROVIDER_UNAVAILABLE') throw new Error('Commit-and-push provider unavailable.');
          if (error?.code === 'COMMIT_AND_PUSH_DECISIONS_UNAVAILABLE') throw new Error('Commit-and-push decision service unavailable; a trusted integration must supply control, path and evidence decisions.');
          if (error?.effect === 'unknown') throw new Error('Git operation failed or was interrupted; effect unknown. Inspect Git state before retrying.');
          if (/Commit created, but/.test(error?.message ?? '')) throw new Error('Commit created, but verification failed; push was not attempted. Inspect Git state before retrying.');
          throw new Error('Commit-and-push workflow failed; inspect state before retrying.');
        }
      },
    });
    api.registerTool({
      name: 'plugin_commit_and_push_preview',
      description: 'Preview the worktree, push target and prepared tree for a task-specific decision. This is not a decision or review; it may inspect the remote and create Git objects.',
      parameters: { type: 'object', additionalProperties: false, required: ['paths', 'remote', 'ref'], properties: {
        paths: { type: 'array', items: { type: 'string' }, minItems: 1 }, remote: { type: 'string' }, ref: { type: 'string' }, noPush: { type: 'boolean' },
      } },
      async execute({ paths, remote, ref, noPush }, { sessionKey, signal }) {
        return JSON.stringify(await preview({ executionContexts: api.executionContexts, sessionKey, paths, remote, ref, noPush, signal }));
      },
    });
    api.registerTool({
      name: 'plugin_commit_and_push_request_decision',
      description: 'Send a fresh task preview to the configured decision service. The service decides; the preview is not a decision or a review.',
      parameters: { type: 'object', additionalProperties: false, required: ['paths', 'remote', 'ref'], properties: {
        paths: { type: 'array', items: { type: 'string' }, minItems: 1 }, remote: { type: 'string' }, ref: { type: 'string' }, noPush: { type: 'boolean' },
      } },
      async execute({ paths, remote, ref, noPush }, { sessionKey, signal }) {
        const service = api.services?.get('commit-and-push-decisions');
        if (service?.version !== 1 || typeof service.implementation?.requestDecision !== 'function') {
          throw new Error('Commit-and-push decision request service unavailable.');
        }
        const state = await preview({ executionContexts: api.executionContexts, sessionKey, paths, remote, ref, noPush, signal });
        return JSON.stringify(await service.implementation.requestDecision(state, { sessionKey, signal }));
      },
    });
    api.registerTool({
      name: 'plugin_commit_and_push_inspect',
      description: 'Inspect the current session linked worktree before a commit-and-push review. Does not commit or push.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute(_input, { sessionKey, signal }) {
        const snapshot = await inspectSessionWorktree(api.executionContexts, sessionKey, { signal });
        return JSON.stringify(snapshot);
      },
    });
  },
}; }

export default createPlugin();
