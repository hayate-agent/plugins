# Optional project automation v1

Install this directory together with its parent work-items modules from a pinned, trusted release. Standard agents and standard dashboards load none of the providers. Do **not** enable the old polling Forgejo plugin for the same project. Run one owner per binding, on an existing Central backend with persistent local storage, not on an operator laptop. No new daemon or port is required.

## Central WebUI add-on (recommended)

Mount the trusted plugin checkout read-only. Set `HAYATE_PROJECT_ADDON=/opt/plugins/work-items/automation/addon.mjs` and `HAYATE_PROJECT_ADDON_CONFIG=/etc/hayate/project-bindings.json`. Restart Central. With neither setting the host exposes no hook or automation capability. The operator owns the file, trusted origins, exact credentials and maximum action set. Example (replace IDs with native UUIDs, not encoded references):

```json
{"secretDirectory":"/run/project-secrets","bindings":[
 {"id":"product","provider":"forgejo","project":"example-project","identity":"controller-id","origin":"https://git.example.org","repo":"org/product","reader":"product-read","webhook":"product-hmac","allow":["import","evidence","merge"],"base":"main","actor":"hayate-merge-product","guard":"pre-receive-v2","credential":"product-merge","policyCredential":"product-policy","reviewers":["reviewer"],"intervalSeconds":3600},
 {"id":"documents","provider":"feed","project":"example-project","identity":"controller-id","origin":"https://docs.example.org","reader":"docs-read","webhook":"docs-hmac","allow":["import"]}
]}
```

The WebUI host calls only board.read/ingest/evidence using the configured connected controller's ACL, never an operator cookie or model. The adapter runs as trusted server code; external accounts are separately provisioned machine identities. Store secret files outside Git; use a different random key per hook, at least 24 characters. Use separate read-only provider credentials, policy reader and non-admin merger. For merges follow `../FORGEJO.md`, including the server-side v2 receive guard and branch protection. Restrict approval to exact user names, no team wildcard. The protected provider is authoritative for the current independent approval, required checks and base/head. Do not mount credentials for unneeded actions.

Open Projektsteuerung → Automatisierung. New or modified bindings start disabled. Choose capabilities for each source and save. This triggers reconciliation, not direct execution of model-generated code. Review recent outcomes or request another reconciliation there. Disabling cancels queued deliveries, not already issued requests. Disable rules before rotating or removing a binding. Removed bindings are discarded on restart.

Send signed POSTs to `/api/work-items/v1/hooks/<binding-id>` on the same backend over TLS; no browser cookies, Origin or bearer. Forgejo: HMAC-SHA256 hex in X-Forgejo-Signature or X-Gitea-Signature, repository.full_name must match. Subscribe to issues, pull requests, reviews and status changes. Feed: X-Project-Signature over `{"source":"documents"}` with a unique event identifier in the JSON for each distinct notification; HTTPS GET `/items` with a reader bearer returns `{items:[{url,title,description}]}` (same origin, max 100). The payload is a wakeup, not authority to write or merge. Signed payloads replayed within seven days are coalesced by raw body. The inbox stores hashes, not payloads. A paused or unauthorized project cannot be used to import or merge. External text is untrusted backlog content, never an automatic assignment.

One local SQLite inbox, single writer. Provider calls occur on activation, signed events, recovery, explicit refresh or optional per-binding `intervalSeconds` (minimum 60); no mandatory repository poll. The shared local queue checks due work every two seconds. Retry up to six attempts; review failed audit entries and refresh manually after repair. Audit retention 30 days. At-least-once processing: provider operations must be idempotent and re-read remote state, especially after uncertain writes. No webhook delivery guarantee. Issue ingestion does not close, delete or reassign work. One PR per managed card: title starts with the stable task key and body references `#<issue>`; ambiguous associations are skipped. Formal approval, green checks and a managed card in review/done are required. No comment counts as approval. No deployment or release action.

## Alternative controller agent plugin

Load `plugin.mjs` only on the controller, with `project-automation.json` in agent home containing the same settings plus `connection` and `agent` matching its Central MCP grant. Service `project-automation` v1 exposes settings and webhook to trusted host plugins, never model tools. Without an HTTP bridge use explicit reconciliation or the optional interval. Never install both owners for the same route. No credentials in board data.

Provider extension: a trusted module can call `activate` with a `providers` Map. Each provider declares `rules` (key to UI label), authenticates and normalizes a bounded raw request in `verify`, and implements `handle` with `allowed`, `invoke`, `state`, `audit` and `receipt`. Check capabilities and current state again before side effects. Run `node --test work-items/test/*.test.mjs` and `node work-items/automation/integration.mjs /path/to/webui` with Node >=22.19.
