// Optional guidance plugin. It does not intercept shell commands or enforce Git policy.
export default {
  apiVersion: 1,
  activate(api) {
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
