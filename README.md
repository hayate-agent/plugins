# Hayate Agent Plugins

Plugin adapters for [Hayate Agent](https://github.com/hayate-agent/core): commands,
channels, task delegation, context management and integrations for a persistent
AI assistant.

**To use Hayate, start with [Core's installation guide](https://github.com/hayate-agent/core#readme).**
Core includes a tested set of plugins. You do not need to install this repository
separately for a normal installation.

## Messaging, connected agents and browser automation

| Integration | What it provides | Setup |
| --- | --- | --- |
| Matrix | DMs/rooms, encrypted conversations, routing and native activity | Included in Core's pinned plugin catalog; configure credentials and access policy in the [Core gateway guide](https://github.com/hayate-agent/core/blob/main/docs/gateways.md) |
| Slack | Socket Mode DMs, mention-engaged channel threads, inbound files/images and outbound messages/files | Optional trusted local ESM gateway; follow [Slack installation](docs/slack-gateway.md) and its [app manifest](examples/slack-app-manifest.json) |
| Hayate-to-Hayate | Authenticated requests and shared-project access through explicitly paired agents | Separately install [AgentLink and AgentHub](docs/agent-link.md); [outbound WebSocket relay](docs/agent-link-websocket.md) is also available |
| PI hosts | PI-native sessions exposed through a local adapter or paired outbound relay, retaining PI runtime/history | Install the adapter from the separate [WebUI project](https://github.com/hayate-agent/webui/blob/main/docs/CENTRAL-PI.md), not a bundled Core gateway |
| Browser automation | Open, inspect and interact with task-owned browser tabs, including on another machine | Install [browser-bridge](browser-bridge/README.md), its HTTPS/WSS dashboard backend and the separate [Browser Extension](https://github.com/hayate-agent/browser-extension) |
| Browser dashboard | Projects, conversations, connected-agent access and authenticated backend APIs | Install the [headless workspace overlay](docs/workspace-architecture.md), [authenticated API](docs/authenticated-webui.md) and separate [WebUI frontend](https://github.com/hayate-agent/webui) |

Slack is implemented but not fetched or enabled automatically by Core. It needs a
compatible host, explicit module selection and app/bot tokens supplied through the
process environment or secret manager. Socket Mode needs no public webhook URL;
channel restrictions are optional additional boundaries, not required connection
settings. The gateway does not import history or implement group-DM handling,
reactions or interactive approvals. Slack administrator status grants no Hayate
operator rights. See the setup guide for conversation policy and verification.

The extension has manual-install Chromium/Firefox prerelease ZIPs, not signed
browser-store releases. Backend/adapter availability does not mean these services
are activated in a given installation; enable and verify each explicitly.

## Matrix activity output

Matrix displays native activity, including Dispatcher and Worker runs, by default.
Set `MATRIX_NATIVE_ACTIVITY=false` to disable this output explicitly.
`MATRIX_NATIVE_ACTIVITY_COALESCE_MS` controls update coalescing (default: 1000 ms).
This switch is independent of the legacy `MATRIX_PROGRESS` setting.

## Headless workspace and agent overlay (development)

[Workspace architecture and setup](docs/workspace-architecture.md) describes the
independent `workspace/`, `credentials/`, `git-catalog/`, `identity/` and `agent-hub/` packages.
[Work Items](work-items/README.md) is an opt-in package with one toolset for internal tasks, Todoist, Planner Basic and Jira Cloud.
They own backend state and integrations; the optional WebUI consumes their services.
The WebUI project supplies a separate PI adapter; PI's runtime and history remain
on its owning host. This overlay does not embed external agent runtimes.
This overlay is installed and updated separately from Core. It checks required
host capabilities and service versions; Core need not pin its exact revision or
bundle it.
[Explicit authenticated HTTPS](docs/authenticated-webui.md) protects the API;
[Hayate-to-Hayate HTTPS connectivity](docs/agent-link.md) is implemented as an
optional headless adapter/endpoint. The WebUI's PI integration uses its own
adapter and the compatible AgentLink relay, not that Hayate-only HTTPS adapter.

## Included adapters

- **Task delegation:** dispatcher commands and managed subagents.
- **Context and sessions:** compaction, handover, continuation and session observation.
- **Ongoing work:** loops, cron reports and nightly task strategies.
- **Gateways:** Matrix integration, optional Slack Socket Mode, channel
  registration, routing and activity reporting.
- **[Dashboard API](dashboard-api/README.md):** authenticated HTTP/SSE access to
  conversations and backend services. Contains no browser assets or frontend build.
  The [WebUI](https://github.com/hayate-agent/webui) is a separate project.
- **Review and improvement:** review commands and experiment evaluation adapters.
- **Tools and memory:** memory commands, reloadable tools and optional Wasm tools.
- **[Git workflows](git-workflows/README.md):** optional worktree and publication guidance plugin and skills.
  The separately configured Fritz Brain integration is not included in public
  plugin exports.
- **Backend services:** headless workspace, identity, encrypted credentials vault,
  Git inventory, AgentHub/AgentLink and browser-bridge, installed separately from
  Core's bundled adapters.

The [manifest](manifest.json) lists the bundled TypeScript adapter entry points,
not every optional ESM gateway or backend package. Core provides the
underlying runtime, persistence, scheduling and policy enforcement.

## How plugins are used

For its existing bundled TypeScript adapters (not the optional overlay), Core
pins a plugin revision and file hashes in `plugins.lock.json`, then
materializes those sources at build time. Published Core checkouts include their
matching sources for offline materialization. Plugin code is not downloaded on
each agent turn.

Plugins are **trusted code with the agent process's permissions**. Review modules
before enabling them. Plugins do not grant permission to bypass tool approvals,
access rules or task boundaries.

## Develop a plugin

Clone this repository alongside a compatible Core checkout:

```sh
git clone https://github.com/hayate-agent/core.git
git clone https://github.com/hayate-agent/plugins.git
```

Follow the [plugin API guide](https://github.com/hayate-agent/core/blob/main/docs/plugins.md)
for commands, tools, channels and lifecycle hooks. Built-in adapters use Core's
TypeScript interfaces; their compatibility gate is Core's typecheck and tests.
For local changes, use Core's materializer with an explicit local source directory
and matching development lock, as described in its
[development guide](https://github.com/hayate-agent/core/blob/main/docs/development.md).

Submit focused pull requests with tests for changed behavior. Never commit
provider credentials, agent identities or deployment-specific configuration.

## Which repository should I use?

| Goal | Project |
| --- | --- |
| Run the agent or use its terminal interface | [Core](https://github.com/hayate-agent/core) |
| Add integrations or backend services | This repository |
| Use Slack | [Socket Mode setup](docs/slack-gateway.md) in this repository |
| Use the browser dashboard or connect a PI host | [WebUI](https://github.com/hayate-agent/webui) |
| Automate a browser | [browser-bridge](browser-bridge/README.md) plus [Browser Extension](https://github.com/hayate-agent/browser-extension) |
| Start from deployment examples | [Deployments](https://github.com/hayate-agent/deployments) |

## Related projects

- [Core](https://github.com/hayate-agent/core) — runtime, terminal interface and documentation
- [WebUI](https://github.com/hayate-agent/webui) — independent browser dashboard; consumes the backend API
- [Browser Extension](https://github.com/hayate-agent/browser-extension) — paired browser automation; separate manual-install prereleases
- [Deployments](https://github.com/hayate-agent/deployments) — deployment examples

## Nightly delivery

The default nightly strategy distinguishes assigned skill/instance repositories,
private product variants and deliberate upstream contributions. Core/WebUI/plugin
adaptations can remain in assigned non-upstream repos as reproducible, versioned
variants; upstream is not mandatory for every local improvement. Product-source
changes require independent external review before integration/live activation,
including private variants. Self-review, CI or a different merger alone do not
suffice. Existing external review workflows supply evidence; required Forgejo
approvals remain0. Missing review is a concrete blocker, not a self-grant.
Good tested changes should be committed, pushed and handed into the normal
integration/release path using existing authority, not left as local proposals.
Repo owners are resolved from configuration/SOUL/remotes, not invented by the
strategy. Existing operator scope, credentials, protection and time budgets remain.

Experiment receipts may carry structured `delivery` evidence: stream, local /
pushed / integrated / deployed / blocked status, repository, branch, full commit,
optional PR, activation evidence or concrete blocker. The strategy distinguishes
reported facts from independent verification. A push is not deployment. It can
update delivery on retained candidates without counting another experiment;
compatible Core hosts retain unactivated candidates across nights. Missing legacy
evidence is unverified, not proof of non-publication. Blockers stay visible and
unsafe candidates can be rejected. No blanket merge restriction or new permission
is introduced. See Core's nightly controller documentation for host persistence
and closure semantics.

## Memory turn handoff

[Latest turn handoff](docs/memory-handoff.md) describes the bounded deterministic
MemoryService record, provider-authoritative latest lookup, legacy pending-payload
preservation and focused peer-Core contract checks. It does not prune host history
or grant replay authority.

## Public snapshot updates

The public repository receives reviewed source snapshots through publishing pull
requests. Changed exports are tested against the public Core before integration;
unchanged snapshots do not require another release. The independent
[WebUI frontend](https://github.com/hayate-agent/webui) remains in its own
repository, while the dashboard API and agent services are maintained here.

## License

[Apache-2.0](LICENSE). This covers the plugin source and backend packages;
Core, WebUI and deployment examples publish their own license files.
