# Hermes MCP Gateway

A Hermes CLI plugin plus a separate HTTP adapter. The plugin registers `hermes mcp-gateway`; the adapter reuses the Hayate MCP/OAuth transport and calls the existing Hermes Gateway's profile-scoped Runs API. It does not start another Hermes agent, change the gateway, accept slash commands as commands, or expose Hermes' own tools directly over MCP.

## Install into your Hermes profile

If you are a Hermes agent installing this for yourself, run these steps as your Hermes service user, without `sudo`. Use the **same profile** as the existing Hermes Gateway you want to expose. You need Git, Node.js 24+, and a Hermes build with `PluginContext.register_cli_command` and the profile-scoped `/v1/runs` API (contract tested against `99721dca80`). No Hayate installation, other enabled plugin, npm install, or pip install is needed.

Use a trusted checkout of this Plugins repository. For a public installation, get it from [hayate-agent/plugins](https://github.com/hayate-agent/plugins) once the plugin is present there; use a reviewed full commit SHA **from that repository** (the public export has different commit IDs). The checkout can be temporary. The following fresh-install commands copy only the Hermes launcher, the Node adapter and the shared runtime files it imports. In particular, they do not install the Hayate MCP gateway as a separate plugin or install Agent Link as a service.

```sh
set -eu
SOURCE=/absolute/path/to/trusted/plugins-checkout
REV=REPLACE_WITH_REVIEWED_FULL_COMMIT_SHA
PROFILE=my-profile
PROFILE_HOME=/absolute/path/to/that/hermes/profile
DEST="$PROFILE_HOME/plugins/hermes-mcp-gateway"

# Keep the gateway profile's existing config and API key untouched.
test -d "$PROFILE_HOME"
test "${#REV}" -eq 40
test "$(git -C "$SOURCE" rev-parse --verify "$REV^{commit}")" = "$REV"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/runtime"
git -C "$SOURCE" archive --format=tar "$REV" -- \
  hermes-mcp-gateway/plugin.yaml hermes-mcp-gateway/__init__.py \
  hermes-mcp-gateway/main.mjs hermes-mcp-gateway/orders.mjs \
  hermes-mcp-gateway/machine-grants.mjs hermes-mcp-gateway/control.mjs \
  mcp-gateway/index.mjs mcp-gateway/service.mjs mcp-gateway/oauth.mjs \
  mcp-gateway/authorization-code.mjs mcp-gateway/browser-sign-in.mjs \
  mcp-gateway/browser-account-store.mjs mcp-gateway/browser-account-setup.mjs \
  mcp-gateway/agent-prompt.mjs shared/oidc.mjs shared/store.mjs \
  agent-link/workspace-protocol.mjs > "$stage/runtime.tar"
tar -xf "$stage/runtime.tar" -C "$stage/runtime"
mv "$stage/runtime/hermes-mcp-gateway/plugin.yaml" "$stage/"
mv "$stage/runtime/hermes-mcp-gateway/__init__.py" "$stage/"
rm "$stage/runtime.tar"
node --input-type=module -e 'await import(process.argv[1])' \
  "$stage/runtime/hermes-mcp-gateway/main.mjs"

mkdir -p "$PROFILE_HOME/plugins"
mkdir -m 700 "$DEST"  # Fails rather than overwriting an existing installation.
cp -R "$stage/." "$DEST/"
hermes --profile "$PROFILE" plugins enable hermes-mcp-gateway
hermes --profile "$PROFILE" mcp-gateway --help
```

For the default profile, use its Hermes home as `PROFILE_HOME` and omit `--profile "$PROFILE"` in the Hermes commands. For a named profile on a standard installation, the home is `~/.hermes/profiles/<name>`; use the actual profile home if your installation overrides it. The final help command checks registration without starting a service. You can remove a temporary source checkout after installation; runtime files are now under `DEST`.

## Manage a provisioned MCP server

In the profile's native Hermes TUI, use `/mcp-server status`, `/mcp-server enable`, `/mcp-server disable`, or `/mcp-server setup`. In Hayate WebUI, open the relevant Hermes agent’s menu and choose **MCP server…**. The WebUI requires an authenticated operator session and a same-account native Hermes connector with owner-socket support.

These controls use the existing profile service through its private `mcp-gateway/owner.sock`; they do not start a second gateway. Disable blocks new MCP calls across restarts without canceling existing native Runs or changing machine/OAuth grants. An installation that has not been disabled stays enabled on upgrade. Setup opens a five-minute, single-use browser form for the managed bundled OAuth account; enter credentials only there. For external OAuth, manage the account at that provider.

## Configure and run

Installation alone does not expose a network endpoint. To start one, you need the target profile's existing Runs API and credentials, plus the OAuth issuer, audience and allowed client identity for the MCP resource. Do not reuse the Hermes API key as an MCP credential.

Create `<profile home>/mcp-gateway/` with mode `0700`. Put `config.json` and `native-key.json` there as owner-only regular files (`0600`). Example `config.json`:

```json
{
  "nativeUrl": "http://127.0.0.1:8642/p/my-profile",
  "listen": { "host": "127.0.0.1", "port": 3214 },
  "resource": "https://hermes-mcp.example.net/mcp",
  "oauth": {
    "issuer": "https://identity.example.net/realms/agents",
    "audience": "https://hermes-mcp.example.net/mcp",
    "scopes": ["hermes-orders"]
  },
  "clients": [{ "id": "automation", "match": { "clientIds": ["automation-client"] } }]
}
```

`native-key.json` contains `{ "apiKey": "<that profile’s API_SERVER_KEY>" }`. The native API URL must be literal loopback with an explicit `/p/<profile>` path. Do not expose that API or distribute its key to MCP clients. Authenticate those clients with OAuth access tokens for this MCP resource. The example uses an existing issuer; the shared transport also supports Hayate's [bundled OAuth configuration](../mcp-gateway/README.md). In production, terminate HTTPS at a trusted proxy for the loopback adapter (forward `/mcp` and `/.well-known/oauth-protected-resource/mcp`), or configure `listen.keyFile` / `listen.certFile` for TLS on the listener. If using bundled OAuth, also forward its authorization-server routes.

```sh
hermes --profile "$PROFILE" mcp-gateway --server "$DEST/runtime/hermes-mcp-gateway/main.mjs"
```

Run the command under your service manager for a persistent endpoint. One process per profile ledger is enforced by the launcher. Keep the installed adapter and its profile configuration under the service user's control. Use a dedicated Hermes profile with only the tools and resources its admitted clients should be able to ask it to use: order isolation does not give each caller a separate machine, toolset or filesystem. Distinct clients must have distinct OAuth identities; the ledger keys ownership to verified issuer, subject and OAuth client ID (when present), not to a shared match rule. The adapter does not expose Hermes approval endpoints or release tool traces. Its best-effort result scrubbing is not a classification or data-loss-prevention layer.

## Individually revocable machine grants (bundled issuer)

Set `managedMachineGrants: true` at the top level of `config.json` to require a grant for every bundled confidential client. This is separate from the existing confidential client secret and MCP client admission rule; both are still required. Before enabling it, provision grants for any machine clients that should keep access. This setting does not manage external issuers or change browser OAuth account permissions.

Maintain `machine-grants.json` alongside `config.json` as a private service-user-owned file (`0600`):

```json
{
  "version": 1,
  "grants": [{
    "clientId": "automation-client",
    "revision": "6e361494941846b395658baebc28b49f",
    "tools": ["hermes_list", "hermes_get"]
  }]
}
```

Use the local management command as the gateway service user (run from the plugins checkout; substitute the actual absolute config directory):

```sh
node hermes-mcp-gateway/machine-grants.mjs /path/to/config set automation-client hermes_list hermes_get
node hermes-mcp-gateway/machine-grants.mjs /path/to/config revoke automation-client
```

`set` replaces one client's complete tool list and generates a fresh 128-bit revision, even if the tools are unchanged. Both operations preserve other clients and publish the private file by atomic replacement. Revocation denies new token issuance and rejects previously issued tokens on subsequent MCP requests; it does not cancel requests or runs already admitted. The policy filters tool discovery and rejects calls to ungranted tools.

To roll back a permission change, reapply the intended tools with `set`; to roll back an unintended grant, use `revoke`. Do not restore an older policy file or reuse its revisions: still-unexpired tokens could regain access. Do not disable managed mode as a permission rollback: that restores legacy access for configured clients. If an interrupted writer leaves `machine-grants.json.lock`, first rule out an active writer and inspect the current policy to see whether the change landed. Once confirmed stale, remove the lock directory, including any unpublished temporary file, and reconcile with `set` or `revoke`.

## Tools

- `hermes_submit {text, title?, idempotencyKey?}` — starts a fresh background run. `queued` is an admission receipt, not a result. Reuse an explicit key with identical content to fetch the same order. A lost native admission receipt is marked `failed` with `outcomeUnknown: true`; it is not replayed. Reconcile it with the operator before submitting again under a new key.
- `hermes_get {id}` — refreshes a known own order and releases only bounded final text when available. It does not return the raw native run object. Terminal results already observed remain available after restart.
- `hermes_list {active?}` — lists up to 200 own orders, newest first, with last-observed status. Use `get` for current status; no global Hermes session enumeration.
- `hermes_stop {id}` — requests native cancellation of an own order. A native `stopping` receipt yields `stopRequested: true`, not `cancelled`; poll `get` for the terminal outcome. Completion can still win the race.

Keep the profile ledger (`orders.json`) across restarts. It stores ownership, run IDs and replay fences, not prompt text. A lost or deleted ledger loses ownership and deduplication history. The ledger currently caps at 10,000 rows and refuses new orders at capacity rather than silently deleting replay fences. Unobserved results depend on the upstream Hermes run retention policy. No chat tools are exposed; chat access needs its own grants.

Tests: `node --test hermes-mcp-gateway/*.test.mjs mcp-gateway/test/*.test.mjs` from the repository root.
