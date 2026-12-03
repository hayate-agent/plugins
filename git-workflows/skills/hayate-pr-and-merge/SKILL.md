---
name: hayate-pr-and-merge
description: Create and merge an authorized pull or merge request after review and green checks, then safely clean up its controlled worktree.
---

# Pull or merge request and merge

Use only when the operator authorizes both the PR/MR and merge. Follow the dedicated worktree and no-foreign-changes rules. Identify the controlled worktree, branch, remote, target and exact commits; resolve an ambiguous target with the operator. Inspect branch and staged/unstaged changes and do not include unrelated or foreign work. Push only the authorized branch and create the PR using the repository's native forge tooling. Reconcile existing PRs and uncertain effects before repeating a push, creation or merge.

Review the complete target-to-head diff and run relevant tests, typechecks and builds. Use the native review tool when available, assess findings with evidence, fix confirmed critical/high issues and document residuals. Respect any additional repository review requirements. CI must pass before merge; if no CI exists, use relevant local checks. Do not merge failing checks, unresolved conflicts or untriaged findings. If the target advances, update the branch safely and revalidate. Choose the repository's merge strategy; do not force-push or amend.

After merging, verify the forge records the intended PR and commit as merged. Then clean up the controlled worktree: inspect its current status, ensure no uncommitted or untracked work will be lost, leave the directory and use `git worktree remove` without force. Do not delete another worktree or discard changes. If cleanup is unsafe, preserve the worktree and report why. Report the PR URL, merge commit/status, checks and cleanup outcome.
