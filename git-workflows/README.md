# Git workflow skills and guidance plugin

This optional Hayate API v1 plugin registers `plugin_git_workflow_guidance` for worktree, commit/push and PR/merge guidance. The three skills in `skills/` provide detailed procedures. They are adapted from PI's commit-and-push and pr-and-merge workflows but do not claim PI's `commit_and_push` implementation or its PASS receipts exist in Hayate.

## Installation

Copy the three skill directories into a configured Hayate skill path (the default is `<agent-home>/skills`) and add the absolute path to `index.mjs` as an entry in the `plugins` list in `hayate-agent.yaml`. Ensure an explicit tool allowlist includes `plugin_git_workflow_guidance` if one is in use. Restart the agent to load a changed startup configuration and verify the skills/tool are exposed. See Core's `docs/plugins.md` for the actual configuration shape.

## Enforcement limits

The plugin returns guidance; neither it nor the skills intercept shell commands, stage files, perform merges or enforce worktree isolation. Use durable operator rules for agent-wide expectations. The operator's normal-worktree rule permits concrete exceptions. No tool or instruction can prove ownership of every change; inspect before staging. Cleanup after a confirmed merge never force-removes dirty worktrees. A true mandatory shell/workspace guard requires host enforcement, which this optional plugin does not implement.
