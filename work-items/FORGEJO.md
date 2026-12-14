# Optional Forgejo project plugin

Install `work-items/forgejo.mjs` as a separate Hayate plugin on the project controller with credentials v1, central Work Items MCP and foreground work. Nothing is enabled by default. Configure operator-owned `forgejo-projects.json` in agent home (not a checkout). Use the native project UUID from the central WebUI, not a project title. Example:

```json
[{"connection":"webui-0123456789abcdef","project":"project-uuid","origin":"https://git.example.org","repo":"team/repo","credential":"forgejo-read","importIssues":true,"pulls":[{"number":18,"task":"task-uuid"}]}]
```

Use a scoped read credential. Independent three-minute sync, no LLM, no redirects. Import creates unassigned cards only; the WebUI deduplicates URLs. Only configured PRs are monitored. No comment text is treated as approval. Keep protected branch checks enforced in Forgejo. To explicitly permit merging a specific reviewed revision, set `mergeBase` on the route and `mergeSha` on that pull to the full 40-character hash, and use an appropriate limited credential. Requires exact board acceptance, current independent formal review, successful CI and a mergeable non-draft PR on that base. An operator-installed `forgejo-atomic-merge` service v1 must implement `mergeIfCurrent` with atomic base, head and protected-check validation. Forgejo 15 REST has no expected-base argument; without that additional provider only the read path is active. No force or bypass. Without both settings no merge is attempted. Do not copy deployment or operator secrets into this file. No production rollout is implied by a merge.
