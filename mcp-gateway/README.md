# MCP gateway

External MCP clients (Codex, Claude Code, Hermes, or any other MCP client) **submit orders**
to this Hayate agent and **poll status and results**. The agent never calls them.

| Tool | Purpose |
|---|---|
| `hayate_submit {text, title?, idempotencyKey?}` | Creates an order and returns at once with its `id` (`queued`). |
| `hayate_get {id}` | Returns status (`queued`, `running`, `done`, `failed`, `cancelled`) and the ordinary final answer as `result` when available. `resultStatus` is `pending`, `unavailable`, or `released` (available automatically). With a Core that advertises `finalReplies`, successful orders stay `running` until the durable reply is stored; an empty reply settles with `unavailable`. Older hosts may return only the terminal status. |
| `hayate_list {active?}` | Lists your own orders, newest first. |
| `hayate_stop {id}` | Stops a queued or running order of your own. |

- **Clients are never the operator.** The channel is literal-input (Core ≥ #1289): no `/sudo`,
  `/orders`, `/mcp` or any other command, no budget phrase, no operator authority, whatever the
  text says. Each order is its own turn and is never merged into or interrupting another.
- **Per-principal identity and conversation.** Order ownership and conversation are scoped to
  the verified issuer, subject and OAuth client ID (when present), not to a gateway rule or group.
  Foreign ids answer "No such order". Register each agent with its own OAuth identity and
  credentials; agents using the exact same credentials cannot be distinguished.
- **Optional `idempotencyKey`** (1–128 printable ASCII characters) makes a retry safe: the same
  principal, key and trimmed `text`/`title` return the existing order's current view, with no second
  delivery and no second order; the same key with different content fails with `409`. Keys are per
  principal. The key is stored on the order record (content only as a hash), so it lives exactly as
  long as that record: open orders always, finished orders until they fall out of the newest 200
  finished orders of the principal (pruned when a later order is submitted). After that the key is
  forgotten and the same key creates a new order. If the delivery throws, the order is marked
  `failed` with an unknown-outcome result (the agent may have accepted it before the error) and
  **keeps its key**: repeating the same key returns that stored record and never delivers again,
  also after a restart. There is no automatic retry; to run the work again use a new key. This is retry
  de-duplication, not an exactly-once guarantee: an order
  interrupted by a restart is not delivered again automatically, and a replay never redelivers it.
- **No active-order or daily submission quota.** The host still schedules turns; acceptance does
  not mean a turn has started. List and finished-history bounds do not restrict submission.
  The obsolete `maxActive` and `maxPerDay` fields are ignored and can be removed.
- **Operator access:** `/mcp-clients list`, `/mcp-clients stop <id>`. The WebUI shows the MCP
  conversations (`plugin:mcp:*`). Legacy orders recorded against a rule without a verifiable
  owner stay available to the operator, not to an arbitrary new principal.

## Operator dashboard

Open the agent’s sidebar menu and select **Orders…**. MCP submissions are in that list, marked **MCP**.
Use the normal stop action, or open **Details** to inspect internal progress and output. Neither is sent
to external clients. The owning client receives only the ordinary Core-marked final answer with known
credential patterns redacted. There is no operator release step. On older Core builds lacking the final
reply marker or for historical orders without such a reply, the result stays unavailable; raw output is
never substituted. For an agent connected outward to an operator WebUI, set `"shareExternalMcpOrders": true` in its `agent-link-outbound.json` and grant the relay
`streams` and `messages`. Inbound peers cannot use these operations, even when projects are shared.

## Tool access per external identity

In the agent menu, open **MCP tool access…**. Identities appear after their first authenticated
MCP request. Select an identity and enter its allowed tool names, separated by commas. An empty
allowlist permits no tools; **Use instance defaults** removes the override. An override can only
narrow the tools already available in the agent. This controls tool names, not what an allowed
general-purpose tool such as `bash` can do; use the host's normal execution controls for that.

In TerminalUI, `/mcp-clients tools` opens the picker. From any operator command surface, use
`/mcp-clients tools` to list identities and `/mcp-clients tools <id> inherit|none|tool1,tool2` to
change one. All surfaces use the same local operator settings and Core execution guard. Core must advertise that guard before these controls are exposed; a Core downgrade cannot start this gateway with saved restrictions it cannot enforce.

## Separate listener: the operator decides about exposure

The gateway runs its own HTTP listener (MCP Streamable HTTP, JSON responses), independent of the
WebUI. It listens on `127.0.0.1:3213` by default. To expose it beyond loopback, configure TLS for
the listener itself, or put a reverse proxy or ingress in front. Domain, certificate and exposure
are the operator's decision and are not set by the plugin.

## OAuth 2 (required)

Every MCP POST, including initialization and prompt retrieval, needs
`Authorization: Bearer <access token>` from the selected issuer. Without it the gateway returns
`401` with a `WWW-Authenticate` challenge linking to RFC 9728 protected resource metadata. That
metadata, OAuth discovery and JWKS are public; they don't grant MCP access.

The gateway verifies signature (JWKS, RS/PS/ES), issuer, expiry/not-before and audience
(`oauth.audience`, default: the MCP resource URL). Configured scopes are required. A valid token
without an enabled MCP identity gets `403`. Browser MCP requests with a foreign `Origin` get
`403`; exceptions go in `allowedOrigins`.

### Bundled default: confidential machine clients

No separate service or package is needed. The plugin serves a small OAuth 2 authorization server
on the MCP listener. It supports `client_credentials`, using `client_secret_basic` or
`client_secret_post`. It does not offer browser login, dynamic registration or refresh tokens.
Use an external issuer if interactive login is needed.

Register one OAuth client per agent and generate a distinct random secret for each. Store the secret in the client credential
store (e.g. OpenBao), and put only its SHA-256 digest in the private gateway config:

```sh
node --input-type=module -e 'import { randomBytes, createHash } from "node:crypto"; const s = randomBytes(32).toString("base64url"); console.log("client secret (store securely):", s); console.log("secretSha256:", createHash("sha256").update(s).digest("hex"));'
```

Create `<agent home>/mcp-gateway.json` (operator-owned, `0600`):

```json
{
  "listen": { "host": "127.0.0.1", "port": 3213 },
  "resource": "http://127.0.0.1:3213/mcp",
  "oauth": { "bundled": { "clients": [{ "id": "codex-cli", "secretSha256": "<64 lowercase hex characters>" }] } },
  "clients": [{ "id": "codex", "title": "Codex", "match": { "clientIds": ["codex-cli"] } }]
}
```

For this example the issuer is `http://127.0.0.1:3213/hayate-oauth`, the token endpoint is
`/hayate-oauth/token`, and RFC 8414 discovery is `/.well-known/oauth-authorization-server/hayate-oauth`.
For HTTPS behind a reverse proxy, set `resource` to the actual HTTPS MCP URL and route those paths,
`/hayate-oauth/jwks` and the protected-resource metadata path in addition to the MCP endpoint.
Don't log Authorization headers or token request bodies at the proxy. The origin of `resource`
sets the public OAuth origin; the plugin doesn't infer it from incoming requests.

Tokens last five minutes and become invalid on restart (the signing key is not stored on disk).
The default scope is `hayate:orders`. When configuring the bridge below, use the bundled issuer URL
and the same registered client ID and secret. Alternatively exchange the client credentials for
an access token at the token endpoint, then pass only that access token to the MCP client.

### Replace the bundled issuer with Keycloak, Okta or another compatible provider

On operator request, change the `oauth` block in the same private configuration and restart the
agent. Remove `bundled` entirely: use one mode, not both. The issuer must expose RFC 8414 or OIDC
discovery and issue signed JWT **access** tokens for the configured audience. Opaque tokens are
not supported. Use an audience reserved for MCP access tokens (not an OIDC application's ID-token
audience). Update each `match` rule to use the new token's claims. An issuer change starts new
external ownership scopes; operators retain access to old orders, but the new issuer does not
inherit access to them.

```json
{
  "listen": { "host": "127.0.0.1", "port": 3213 },
  "resource": "https://mcp.example.org/mcp",
  "oauth": { "issuer": "https://sso.example.org/realms/hayate", "audience": "hayate-mcp", "scopes": ["hayate:orders"] },
  "clients": [
    { "id": "codex",  "title": "Codex",       "match": { "clientIds": ["codex"] } },
    { "id": "claude", "title": "Claude Code", "match": { "clientIds": ["claude-code"] } },
    { "id": "hermes", "title": "Hermes",      "match": { "groups": ["mcp-hermes"] } }
  ]
}
```

A `match` rule can use `subjects` (token `sub`), `clientIds` (`azp`/`client_id`/Okta `cid`), `emails`
(verified only) or `groups` (`groups` or Keycloak `realm_access.roles`). The first matching client
wins and admits the principal without joining its orders with those of other principals. A
client without a rule or a token without a subject is refused.

**Keycloak:** for each MCP client, create a client in the realm. For machine access, use a
confidential client with "Service accounts" (client credentials); for interactive clients,
"Standard flow" with PKCE. Add an audience mapper (Client scopes → Mappers → "Audience") with the
value of `oauth.audience`. Optionally create a client scope `hayate:orders`.

**Okta:** use a custom authorization server (e.g. issuer `https://example.okta.com/oauth2/default`),
not the org authorization server. Configure its audience, scope and an access policy that permits
the desired grant for the client. The gateway accepts Okta's `scp` array and `cid` client claim.

After switching, previously issued bundled tokens are no longer trusted. Update the clients' issuer
and credentials, then check that a fresh token initializes MCP and a request without a token gets
`401`. For the stdio bridge, the replacement issuer must support `client_secret_basic` or
`client_secret_post` with `client_credentials`.

### Enable the plugin

Load the plugin like any other plugin in the agent configuration:

```yaml
plugins:
  - /opt/hayate-plugins/mcp-gateway/index.mjs
```

## Connecting clients

**Codex** (`~/.codex/config.toml`):

```toml
[mcp_servers.hayate]
url = "https://mcp.example.org/mcp"
bearer_token_env_var = "HAYATE_MCP_TOKEN"
```

**Claude Code:**

```sh
claude mcp add --transport http hayate https://mcp.example.org/mcp \
  --header "Authorization: Bearer $HAYATE_MCP_TOKEN"
```

**Hermes** (`~/.hermes/config.yaml`):

```yaml
mcp_servers:
  hayate:
    url: "https://mcp.example.org/mcp"
    headers:
      Authorization: "Bearer ${HAYATE_MCP_TOKEN}"
```

Get the token from the provider, for example Keycloak client credentials:

```sh
curl -s -d grant_type=client_credentials -d client_id=codex -d client_secret=… \
  https://sso.example.org/realms/hayate/protocol/openid-connect/token | jq -r .access_token
```

Clients that support interactive MCP OAuth can sign in themselves through a compatible external
provider. For a machine client, use a short-lived access token or the renewing stdio bridge below.

## Ready-made prompt for third-party agents

Select **`hayate_delegate_order`** in the MCP client's prompt picker, or fetch it with
`prompts/get` (`{"name":"hayate_delegate_order"}`). The same [versioned prompt](agent-prompt.mjs)
is sent in `initialize.instructions` and can be copied into clients without MCP prompt support.
It covers writing a complete authorized order, checking status by ID, reporting results and
cancelling without assuming operator authority. The calling agent chooses when and how often
to check status.

## Tests

```sh
node --test mcp-gateway/test/*.test.mjs
node --import <core>/node_modules/tsx/dist/loader.mjs mcp-gateway/test/host.mjs <core>   # against the real host
```

## Client bridge with OpenBao (no secret on the client host)

`client.mjs` is a stdio MCP server for Codex, Claude Code, Hermes or any client that starts local
MCP servers. It forwards each message to the gateway with a short-lived OAuth access token from the
client-credentials grant at the discovered token endpoint (bundled or external issuer). It reads
the client secret from OpenBao (`shared/openbao.mjs`: AppRole or
Kubernetes login, short-lived token renewed at ⅔ of its lease) at every token request. The bridge
caches no secret and a rotation needs no restart. If OpenBao or the provider refuses, the client
gets a JSON-RPC error, never an unauthenticated call.

Config (operator-owned, `0600`):

```json
{ "gateway": "http://127.0.0.1:3213/mcp", "issuer": "https://sso.example.org/realms/hayate",
  "clientId": "hayate-mcp-codex", "secret": "openbao:kv/hayate/oidc/hayate-mcp-codex#client-secret",
  "scope": "hayate:orders",
  "openbao": { "address": "https://secrets.example.org",
    "auth": { "method": "approle", "roleIdFile": "/path/role-id", "secretIdFile": "/path/secret-id" } } }
```

Registration, e.g. Codex `~/.codex/config.toml`:

```toml
[mcp_servers.hayate]
command = "node"
args = ["<plugins>/mcp-gateway/client.mjs", "/path/mcp-client-codex.json"]
```

Claude Code: `claude mcp add hayate -- node <plugins>/mcp-gateway/client.mjs /path/mcp-client-claude-code.json`.
