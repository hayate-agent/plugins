import { runOperation } from './pr-operations.mjs';
import { createReviewWorkflow } from './review-workflow.mjs';
import { createPiPrReviewer } from './pi-pr-reviewer.mjs';
import { createPrAndMerge } from './pr-and-merge.mjs';
import { createCommitPush } from './commit-push.mjs';
import { createForgeAdapters } from './forge-adapters.mjs';
import { createWorktreeCleanup } from './cleanup-worktree.mjs';

// Optional plugin. It does not intercept shell commands or enforce Git policy.
export function createPlugin(overrides = {}) {
 return {
  apiVersion: 1,
  updateAdmission: 'foreground-owned',
  activate(api) {
    if (!api.foregroundWork) throw Error('PR operations require foreground-work admission');
    let closing = false;
    const pending = new Set();
    api.onStop(async () => { closing = true; await Promise.allSettled([...pending]); });
    const reviewWorkflow = createReviewWorkflow(runOperation, createPiPrReviewer({ cwd: api.cwd }));
    const workflow = createPrAndMerge({ commitPush: createCommitPush(), ...createForgeAdapters(), reviewWorkflow, cleanup: createWorktreeCleanup(), ...overrides });
    api.registerCommand({
      name: 'pr-and-merge',
      help: 'Run the PR workflow with a JSON argument; see git-workflows README.',
      async run(args, context = {}) {
        if (closing) throw Error('Plugin is stopping');
        let input;
        try { input = JSON.parse(args); } catch { throw Error('Expected a JSON object; see git-workflows README'); }
        if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('Expected a JSON object');
        if (api.orders?.reviewRequirement?.(context.sessionKey)) throw Error('Review assignment cannot authorize a merge workflow');
        const work = api.foregroundWork(() => workflow(input, context));
        pending.add(work);
        try { return JSON.stringify(await work); } finally { pending.delete(work); }
      },
    });
    api.registerTool({
      name: 'plugin_pr_review_workflow',
      description: 'Prepare a PR snapshot, run an independent Pi review or record a self-attestation, and merge an unchanged reviewed PR. Results are session-local; record is not an independent review.',
      parameters: { type: 'object', properties: {
        action: { type: 'string', enum: ['prepare', 'review', 'record', 'merge'] },
        provider: { type: 'string', enum: ['github', 'forgejo'] },
        login: { type: 'string' }, expectedHost: { type: 'string' },
        repo: { type: 'string' }, number: { type: 'integer', minimum: 1 }, id: { type: 'string' },
        outcome: { type: 'string', enum: ['pass', 'blocked'] }, findings: { type: 'string' },
        strategy: { type: 'string', enum: ['merge', 'squash', 'rebase'] },
      }, required: ['action'], additionalProperties: false },
      async execute(input, context = {}) {
        if (closing) throw Error('Plugin is stopping');
        const assignment=api.orders?.reviewRequirement?.(context.sessionKey);
        if (assignment && input.action==='merge') throw Error('Review assignment cannot authorize merge');
        const work = api.foregroundWork(() => reviewWorkflow(input, {...context,assignment}));
        pending.add(work);
        try { return await work; } finally { pending.delete(work); }
      },
    });
    api.registerTool({
      name: 'plugin_pr_operations',
      description: 'Inspect a PR and its diff, create a PR, submit a review, or merge an explicitly authorized PR using the configured gh or tea CLI. For GitHub, checked-merge verifies current readiness and the expected head before merging. Review and reconcile state before mutations.',
      parameters: {
        type: 'object',
        properties: {
          provider: { type: 'string', enum: ['github', 'forgejo'] },
          operation: { type: 'string', enum: ['inspect', 'diff', 'review-snapshot', 'create', 'review', 'merge', 'checked-merge'] },
          repo: { type: 'string', description: 'Explicit owner/name.' },
          login: { type: 'string', description: 'Required for Forgejo: explicit configured tea login.' },
          expectedHost: { type: 'string', description: 'Required for Forgejo: expected tea login server URL.' },
          number: { type: 'integer', minimum: 1 }, title: { type: 'string' }, body: { type: 'string' },
          head: { type: 'string' }, base: { type: 'string' },
          strategy: { type: 'string', enum: ['merge', 'squash', 'rebase'] }, verdict: { type: 'string', enum: ['approve', 'request-changes'] },
          expectedHead: { type: 'string', description: 'Required for merge and Forgejo review: reviewed head SHA.' },
          expectedBase: { type: 'string', description: 'Required for Forgejo review and merge: reviewed base SHA; checked before mutation, not atomically.' },
        },
        required: ['provider', 'operation', 'repo'], additionalProperties: false,
      },
      async execute(input, { signal, sessionKey } = {}) {
        if (closing) throw Error('Plugin is stopping');
        const assignment = api.orders?.reviewRequirement?.(sessionKey);
        const work = api.foregroundWork(() => runOperation(input, { signal, assignment }));
        pending.add(work);
        try { return await work; } finally { pending.delete(work); }
      },
    });
    api.registerTool({
      name: 'plugin_git_workflow_guidance',
      description: 'Get the Hayate guidance for a controlled Git worktree, commit/push, or pull request and merge. This is guidance, not a shell guard.',
      parameters: {
        type: 'object',
        properties: { workflow: { type: 'string', enum: ['worktree', 'commit-and-push', 'pr-and-merge'] } },
        required: ['workflow'], additionalProperties: false,
      },
      async execute({ workflow }) {
        const guidance = {
          worktree: 'Normally create a dedicated worktree or use one under your control; inspect status and ownership first. Exceptions are possible. Never include foreign changes. After an authorized PR is confirmed merged, remove only the controlled worktree, without force, after verifying no work would be lost.',
          'commit-and-push': 'Use the hayate-commit-and-push skill. Check scope, ownership and staged diff; review and test. Commit and push only as authorized; do not amend or force-push.',
          'pr-and-merge': 'Use the hayate-pr-and-merge skill. Review and test the exact target diff, wait for green CI when configured, confirm merge, then safely clean up the controlled worktree.',
        };
        if (!Object.hasOwn(guidance, workflow)) throw new Error('Unknown workflow');
        return guidance[workflow];
      },
    });
  },
 };
}
export default createPlugin();
