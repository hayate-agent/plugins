# Dashboard API

API-only native gateway for the independently deployed
[Hayate WebUI](https://git.vanillacore.net/harness/webui). This package contains no
HTML, CSS, browser JavaScript, frontend dependencies or browser build.

It owns HTTP/SSE projection of agent-owned conversations and delegates workspace,
identity, credentials and peer operations to their respective backend services.
It does not execute another agent runtime.

## Install

Configure the gateway module as `dashboard-api/index.mjs` in your separately
installed plugin overlay. Keep the existing gateway/channel name `webui`:

```yaml
gatewayPlugins:
  webui:
    module: /absolute/path/to/plugins/dashboard-api/index.mjs
```

The gateway name, host session keys `webui:<id>`, retained
`<agent home>/webui/conversations.json` and configuration files
`webui-network.json` / `webui/ui.json` are stable data/configuration identifiers.
Changing the package directory must not rename them or duplicate existing chats.

The optional settings tool remains an API/backend presentation contract for
operator-controlled declarative settings and trusted module lifecycle; there are
no browser renderers in this package.

## Workspace read model

With the `agent-hub` service installed, the gateway keeps a persistent read model
of every registered agent (projects, chat summaries, messages) in a
[WorkspaceStorage](workspace-storage/README.md) backend. The backend synchronizes it
independently of any browser:

- initial snapshot after start or registration, then a state comparison of the
  live `streams list` / `projects list` answers with the stored copy; only changed
  chats are re-read (`messages read`, bounded pages, at most 16 per round);
- relay events: `entry.appended` is stored at once (deduplicated by stream
  epoch/seq, also across restarts), gaps, `history.reset`, `message.status` and
  unknown kinds re-read that chat; `changed`/`roster` trigger a reconciliation;
- slow agents time out (20 s) and retry with exponential backoff; a disconnected
  relay agent is not contacted and stays `offline` with its stored view intact;
- removing an agent purges its partition; a re-registration starts with a fresh
  snapshot. Live-only state (`activity`, busy spinners) is never persisted.

The browser reads the stored view only through this API (capability
`workspace-store-v1`); stored routes never contact an agent:

| Route | Answer |
| --- | --- |
| `GET /api/workspace/stored/agents` | principal's agents with `stored`, `status`, `error`, `syncedAt`, `connected` |
| `GET /api/workspace/stored/agents/:id` | stored `projects`, `streams`, `features` |
| `GET /api/workspace/stored/agents/:id/messages?streamId&before&limit` | newest stored page (oldest first), `hasOlder`, `olderCursor` |

Access follows the live grants: an agent of another principal answers 404, a
revoked agent or one without the `messages` capability serves nothing stored.

Configuration (optional) is `<agent home>/webui-storage.json`:

```json
{ "storage": { "provider": "sqlite", "sqlite": { "path": "data/workspace.db" } } }
```

Paths are relative to `<agent home>/webui`; the default is SQLite at
`<agent home>/webui/data/workspace.db`. `postgres` (`connectionStringEnv`) and
`memory` are the other providers; `{ "enabled": false }` turns the feature off.
A provider that fails to open is logged, reported as
`workspace-store-error` in the capabilities and disables only this feature; there
is no fallback to another provider.

## MCP management

With a Core version that provides native MCP user management, type `/mcp` in the
conversation UI. The gateway delivers it as an authenticated channel command;
it is not an agent instruction or a `/v1/runs` model request. Status, server
configuration and OAuth authorization links/results use the same conversation.
`/mcp help` lists the operations. Enroll the actual WebUI actor in the Core
administrator configuration when privileged user commands are restricted.
OAuth browser approval remains with the user; do not paste access/refresh tokens.

## Network

Absent explicit network configuration, bind to loopback. Network access requires
native TLS, exact canonical Host/Origin and a configured identity service.
Authentication sessions and peer tokens remain backend-owned. Unknown routes and
all former static asset paths return 404.

Deploy the standalone dashboard against this API before upgrading an installation
that previously depended on embedded assets. Update the module path through its
configuration owner and use fresh host update admission before runtime replacement.
Do not remove retained history, credentials, approvals or execution contexts.

## Tests

```sh
npm test --prefix dashboard-api
# incl. the browser-free read-model integration tests (test/workspace-read-model.test.mjs)
node --import ./core/node_modules/tsx/dist/loader.mjs dashboard-api/test/host.mjs ./core
```

Frontend builds and browser tests belong to the WebUI repository.
