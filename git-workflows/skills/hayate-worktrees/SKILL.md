---
name: hayate-worktrees
description: Isolate repository edits in a controlled Git worktree, protect unrelated changes, and safely clean up after an authorized merged pull request.
---

# Controlled worktrees

Before repository edits, inspect repository root, status, worktrees, branch and base. Normally create a dedicated worktree on its own branch or reuse one demonstrably under your control. Choose a unique path and branch, preserving other people's work. The operator permits exceptions where a new worktree is not appropriate; explain the concrete reason and still isolate the authorized changes. Do not copy, stage, commit, reset, clean or delete foreign or ambiguous changes.

Record the worktree and branch used. Before committing, inspect the staged diff and ensure every change belongs to the authorized task. Once an authorized PR has actually merged, verify its outcome and inspect the worktree for tracked and untracked work. If clean and controlled, leave it and remove it with `git worktree remove` without force. If cleanup would lose data, preserve it and report the blocker. Never remove unrelated worktrees or use force to bypass Git's checks.
