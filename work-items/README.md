# Hayate Work Items

## Optional backlog bridges

GitHub.com read-only issues: add `{"id":"gh","provider":"github","repo":"org/repo","credential":"gh-read"}` to connections. For GitHub, Jira Cloud, Todoist or the existing local `internal` task store, set `"backlogImports":[{"source":"gh","sourceProject":"org/repo","destination":"webui-0123456789abcdef","project":"central-project-uuid"}]` in `work-items.json` on the controller. Use native source project IDs, not encoded references. The local adapter uses stable synthetic local.invalid identifiers, not a network service. The bridge imports open items to the unassigned backlog at startup and every five minutes; no reverse writes or automatic execution. No configuration means no polling. The owner must select a target with suitable read ACLs. Pi and Hermes use the same central Work Items MCP interface; the provider runs once, not once per client. See [Forgejo](FORGEJO.md) for the separate optional plugin.

One opt-in agent toolset for internal tasks, Todoist, Planner Basic and Jira Cloud. All four adapters ship in this package; only the internal connection is enabled before per-agent configuration. This is separate from Hayate jobs and Teams messaging. Tasks and provider text are data, not instructions.

## Install and configure

Use the Hayate host's explicit plugin file list, with `credentials/index.mjs` (if using external services) before `work-items/index.mjs`; retain the repository's `shared/` directory next to `work-items/`. This package requires Node 22.19+. The plugin reads `work-items.json` in the agent home. For internal-only operation no config file is necessary. A single trusted Hayate host owns each agent home; tools use the connections configured for that agent, not a credential chosen by the model or per-chat account isolation. Do not expose an agent's Work Items tools to people who should not use those connections. Configure least-privilege accounts and vendor permissions accordingly.

Example `work-items.json` (IDs below are references, not credentials):

```json
{
  "defaultConnection": "internal",
  "internalUsers": [{ "id": "operator", "name": "Operator" }],
  "assignmentPollSeconds": 60,
  "connections": [
    { "id": "personal", "provider": "todoist", "credential": "todoist-credential" },
    { "id": "m365", "provider": "planner", "credential": "ms-refresh-credential", "tenantId": "00000000-0000-0000-0000-000000000001", "clientId": "00000000-0000-0000-0000-000000000002", "groups": [] },
    { "id": "jira-cloud", "provider": "jira", "credential": "jira-credential", "site": "https://example.atlassian.net", "email": "agent@example.org", "defaultIssueTypeId": "10001" }
  ]
}
```

Store secret values under the `operator` principal using the existing Hayate credentials flow. Never put tokens in this file. `enabled: false` skips a connection.

- **Todoist:** [Todoist API v1](https://developer.todoist.com/api/v1/) token (Bearer). For completed tasks, searches and task retrieval cover the last 30 days by default (`historyDays`, 1–90), matching the range-based API; `reopen_task` can still try a known older reference. Project collaborator/assignment eligibility is enforced by Todoist. One assignee per task.
- **Planner Basic:** [Microsoft Graph Planner](https://learn.microsoft.com/en-us/graph/api/resources/planner-overview?view=graph-rest-1.0), delegated user context. Obtain consent through the tenant's normal OAuth flow: `Tasks.Read` for reads, `Tasks.ReadWrite` for writes, `User.Read` for the assignment watcher identity check, and appropriate group membership read permission for the optional group member directory. Use `offline_access` for refresh; store the refresh token as `credential`, specify the app and tenant IDs and optionally a `clientSecret` credential ID for a confidential client. Without `tenantId`, the secret is an already-issued delegated access token and must be rotated externally. `accountId` optionally pins the polling identity. `groups` is a list of group IDs for finding plans with no task presently assigned to the connected account. Task details are loaded on `get_task`; changing description and task fields uses separate ETag-conditional writes with explicit warnings on partial success. Plan creation, moving tasks across plans, premium and native comments are not implemented. Buckets are exposed as an action within a plan.
- **Jira Cloud:** [Jira REST API v3](https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/), a standard Jira API token plus account email and Atlassian Cloud site. Configure a default issue-type ID for creation; this is subject to project permissions and required Jira fields. Advanced cross-project bulk moves are not implemented. Assignments are single-user. Optional actions include comments and the currently permitted workflow transitions with representable input fields. Edit/create metadata exposes supported custom string, number, date and single-option fields; complex field types are not advertised as writable. Read-only actions and source ACLs still apply.

On writes a failed HTTP transport is uncertain, not a signal to retry: reconcile with the source. List errors are isolated by connection. Project/task/user references are connection-scoped and must not be constructed by agents. `complete_task` is distinct from choosing a Jira transition or Planner bucket. No automatic task execution or publication is wired to events.

## Assignment events and delivery

Planner polls using `/me/planner/tasks`. A first complete snapshot sets a per-connection, per-account baseline without sending historical assignments. Another account starts a new baseline. A failed poll never replaces a good snapshot. New assignments produce durable event IDs; reassignment after a removal produces a new event. The file retains the most recent 2,000 events. `plugin_work_items_list_assignment_events` returns `next`, `latest` and `truncated` to let a consumer persist a cursor and detect retention gaps. Set `assignmentPollSeconds` to 0 to disable the timer.

For user-visible notifications, configure ordinary Hayate cron delivery for the selected destination (including a Teams route if configured). Call the event tool from the cron, use its retained source checkpoint as the cursor only after processing all events through it, and emit `NO_REPLY` on an empty page. Include event IDs for reconciliation and treat target delivery as a separate outcome from event creation. Do not configure actionable follow-ups for this reporting cron. Core exposes no direct outbound message transport on PluginAPI; this package does not configure or send a notification itself. Delivery semantics, including interruption and replay, belong to the configured cron/gateway, not to the assignment ledger.

## Central Work Items of a Hayate WebUI

A WebUI's central Work Items reach the agent as the MCP server `work-items-webui-<16 hex>`, which the WebUI install step writes with this agent's own grant. When the host provides `api.mcpTools`, this plugin finds every such server and registers it as a native connection with the WebUI's id `webui-<16 hex>` (provider `webui`, `central.mjs`). References are the WebUI's own, so one task has the same `ref` on both sides, and two WebUIs never share a connection.

The connection takes part in the normal backend lifecycle without a browser:

- The assignment poll diffs `list_my_assignments`: the caller `account` reported by the WebUI's `describe_capabilities`, and its open tasks.
- Due dispatch applies the same author groups. The WebUI author keys are `operator` and `agent:<id>`, for example `webui-<hex>:operator`; unknown authors stay `ignore`.

Access is decided by the WebUI's project ACL, through the agent's grant. Discovery is refreshed at most every ten minutes, and before polls and dispatch. A failed discovery keeps the registered connections; a removed server is unregistered. Set `"central": false` in `work-items.json` to turn it off.

## Extend without changing the toolset

Install a new Hayate plugin after Work Items. Use `api.services.get('work-items')`, require `version === 1`, then call `implementation.registerConnection({ id, provider, label, adapter })`. Register the returned unregistration callback with `api.onStop`. IDs match `^[\\w-]{1,80}$` and are stable per agent. Public operation names, shapes and runtime validation are in `contract.mjs`. Adapters receive the same input but with native `task`, `project`, `assignee` and `assignees` IDs and a host abort signal. Return normalized rows with native IDs (`{id,title,...}` for tasks and projects, `{id,name}` for users). Omit unsupported operations; `list_projects` returns `[]` for an adapter without that concept. `describe` can publish scope-specific unavailable reasons and typed extra fields/actions. `invoke_provider_action` receives only a registered action ID and validated arguments; it returns `{ task?, result? }`. The schema subset is the one implemented in `validate` (not arbitrary JSON Schema). Optional `list_my_assignments` enables assignment polling and returns `{account,tasks}`; throw if the snapshot is incomplete.

Agent discovery starts with `plugin_work_items_list_providers` and `plugin_work_items_describe_capabilities`. Agent writes use the common tools; registered provider actions use `plugin_work_items_invoke_provider_action`. No provider skill or model-side authentication is needed.

Verification: `npm test --prefix work-items`. The suite uses temporary state and mock vendor APIs; live account consent, workflow permissions and end-to-end notification delivery are separate deployment checks.

## Due-task dispatch

Assigned tasks that become due are handed to the agent (disabled by default). Configure via `due` in `work-items.json`, at runtime
with `/work-items-due` (TUI menu when run without arguments), or `GET/PUT /api/workspace/work-items/due` (operator session only).
Runtime changes are validated and stored in `work-items/due.json`; they override the file.

- `time` (`HH:MM`) and `timezone`: a date-only due is due from that time of day.
- `mode`: `invisible` (literal channel session `plugin:work-items:<task>`; last reply kept in `due.json`) or `visible` (a workspace chat per task; needs `principal`).
- Authors are `<connection>:<provider user id>`. Order: `deny` > `allow` (full) > `groups[].authors` (`full`/`notify`/`ignore`) > `defaultGroup`.
  `notify` tasks never run: the agent only reports them, always on the literal channel, never in an operator chat.
- Each task keeps one session; a repeated or moved due date is delivered again into the same session.
- Planner uses its own assignment list; Todoist/Jira need `self: { "<connection>": "<your user id>" }` (see limitation below).
