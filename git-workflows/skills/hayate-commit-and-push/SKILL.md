---
name: hayate-commit-and-push
description: Review, validate, commit and push authorized changes from a controlled worktree without including other people's changes.
---

# Commit and push

Use only when the operator authorizes a commit or push. Follow the operator's durable worktree rules. Normally create a dedicated worktree from the appropriate base or use one under your control; do not touch unrelated worktrees. A concrete exception may justify another arrangement. Inspect the worktree, branch, remote, status and diff first; identify ownership and scope of every change and stage only explicitly scoped paths. Never commit other people's changes or secrets. If ownership or scope is unclear, stop and resolve it. Inspect the staged diff and check for credentials before committing.

When the native `plugin_commit_and_push` tool is available and its workflow is appropriate, invoke it with JSON fields `paths` (nonempty array of scoped paths), `remote`, `ref`, and `message`; set `noPush: true` when only a commit is authorized. It operates on the current session's linked worktree, not a `--repo` argument. Use `plugin_commit_and_push_inspect` to inspect that worktree when needed. If the tool is unavailable, do not claim it ran; use the available authorized workflow instead.

Review the changes using the available native review tool; critically assess P0/P1 findings and resolve confirmed blockers. Run relevant tests and typechecks, and report any unavailable check. Respect repository policies, protected paths and the operator's constraints. The PI `commit_and_push` tool is not assumed to be available: never claim its partition PASS receipts or other guarantees if it was not run. Do not amend or force-push. Commit and push only what is authorized; if only a commit is authorized, do not push. Confirm and report the commit, branch, remote and actual push result; pushing is not deployment.
