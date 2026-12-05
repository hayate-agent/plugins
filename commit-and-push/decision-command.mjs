// Registration is intended for the host's admin-only slash-command surface,
// never a model tool. This adapter records an explicit decision but does not
// itself authorize the workflow or claim that the changes belong to the task.
export function registerDecisionCommand(api, store) {
  if (typeof api?.registerCommand !== 'function' || typeof store?.inspect !== 'function' || typeof store?.approve !== 'function' || typeof store?.inspectRequest !== 'function' || typeof store?.approveRequest !== 'function' || typeof store?.revoke !== 'function') {
    throw new TypeError('Decision command requires a host and decision store');
  }
  api.registerCommand({
    name: 'commit_push_decision',
    help: 'Inspect and approve: show/approve <request-id> in this session, or show-request/approve-request <request-id> from another admin session; revoke.',
    admin: true,
    async run(args, { sessionKey }) {
      const parts = typeof args === 'string' ? args.trim().split(/\s+/) : [];
      if (parts.length === 1 && parts[0] === 'revoke') {
        store.revoke(sessionKey);
        return 'Commit-and-push decisions for this session revoked.';
      }
      // API sessions cannot invoke slash commands. The admin can use the
      // opaque request ID from another command-capable session; the decision
      // remains bound to the original requesting session in the store.
      if (parts.length === 2 && parts[0] === 'show-request' && /^[a-f0-9]{32}$/.test(parts[1])) {
        const state = store.inspectRequest(parts[1]);
        return state ? JSON.stringify({ decision: 'Approve only if this worktree is controlled, selected and commit paths belong to the task, and the complete worktree and commit evidence may be disclosed to the reviewer. This decision is not a review.', preview: state }) : 'Request unavailable.';
      }
      if (parts.length === 2 && parts[0] === 'approve-request' && /^[a-f0-9]{32}$/.test(parts[1])) {
        return store.approveRequest(parts[1]) ? 'Decision recorded for the requesting session; this is not a review.' : 'Decision not recorded: request unavailable.';
      }
      if (parts.length === 2 && parts[0] === 'show' && /^[a-f0-9]{32}$/.test(parts[1])) {
        const state = store.inspect(parts[1], sessionKey);
        return state ? JSON.stringify({ decision: 'Approve only if this worktree is controlled, selected and commit paths belong to the task, and the complete worktree and commit evidence may be disclosed to the reviewer. This decision is not a review.', preview: state }) : 'Request unavailable or belongs to another session.';
      }
      if (parts.length === 2 && parts[0] === 'approve' && /^[a-f0-9]{32}$/.test(parts[1])) {
        return store.approve(parts[1], sessionKey)
          ? 'Decision recorded for this session and requested state; this is not a review.'
          : 'Decision not recorded: request unavailable or belongs to another session.';
      }
      return 'Usage: /commit_push_decision show|approve|show-request|approve-request <request-id> | revoke';
    },
  });
}
