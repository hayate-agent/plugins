# MCP gateway

External MCP clients (Codex, Claude Code, Hermes, or any other MCP client) **submit orders**
to this Hayate agent and **poll status and results**. The agent never calls them.

| Tool | Purpose |
|---|---|
| `hayate_submit {text, title?}` | Creates an order and returns at once with its `id` (`queued`). |
| `hayate_get {id}` | Returns status (`queued`, `running`, `done`, `failed`, `cancelled`), progress and result. |
| `hayate_list {active?}` | Lists your own orders, newest first. |
| `hayate_stop {id}` | Stops a queued or running order of your own. |

- **Clients are never the operator.** The channel is literal-input (Core ≥ #1289): no `/sudo`,
  `/orders`, `/mcp` or any other command, no budget phrase, no operator authority, whatever the
  text says. Each order is its own turn and is never merged into or interrupting another.
- **Per-client identity, budget and conversation.** Each configured client has its own
  conversation (`plugin:mcp:<client>`), at most `maxActive` open orders and `maxPerDay` orders per
  24 hours. A client sees and stops only its own orders; foreign ids answer "No such order".
- **The operator sees and controls everything:** `/mcp-clients list`, `/mcp-clients stop <id>`.
  The WebUI shows the client conversations (`plugin:mcp:*`).

## Separate listener: the operator decides about exposure

The gateway runs its own HTTP listener (MCP Streamable HTTP, JSON responses), independent of the
WebUI. It listens on `127.0.0.1:3213` by default. To expose it beyond loopback, configure TLS for
the listener itself, or put a reverse proxy or ingress in front. Domain, certificate and exposure
are the operator's decision and are not set by the plugin.

## OAuth 2 / OpenID Connect (Keycloak or any provider)

Every request needs `Authorization: Bearer <access token>` from the configured issuer.

- Verified: signature (JWKS, RS/PS/ES), `iss`, `exp`/`nbf`, and `aud` = `oauth.audience` (default:
  `resource`, per RFC 8707). If `oauth.scopes` is set, those scopes are also required.
- Without a token the gateway answers `401` with
  `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`
  (RFC 9728), and the metadata names the issuer. MCP clients with OAuth support use it to find the
  login on their own.
- A token whose identity does not match any configured client gets `403`.
- Browser requests with a foreign `Origin` get `403` (DNS rebinding); exceptions go in
  `allowedOrigins`.

`<agent home>/mcp-gateway.json` must be private (`0600`) and owned by the operator:

```json
{
  "listen": { "host": "127.0.0.1", "port": 3213 },
  "resource": "https://mcp.example.org/mcp",
  "oauth": { "issuer": "https://sso.example.org/realms/hayate", "audience": "hayate-mcp", "scopes": ["hayate:orders"] },
  "clients": [
    { "id": "codex",  "title": "Codex",       "match": { "clientIds": ["codex"] },       "maxActive": 2, "maxPerDay": 50 },
    { "id": "claude", "title": "Claude Code", "match": { "clientIds": ["claude-code"] }, "maxActive": 2 },
    { "id": "hermes", "title": "Hermes",      "match": { "groups": ["mcp-hermes"] } }
  ]
}
```

A `match` rule can use `subjects` (token `sub`), `clientIds` (`azp`/`client_id`), `emails` (verified
only) or `groups` (`groups` or Keycloak `realm_access.roles`). The first matching client wins. A
client without a rule is refused.

**Keycloak:** for each MCP client, create a client in the realm. For machine access, use a
confidential client with "Service accounts" (client credentials); for interactive clients,
"Standard flow" with PKCE. Add an audience mapper (Client scopes → Mappers → "Audience") with the
value of `oauth.audience`. Optionally create a client scope `hayate:orders`.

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

Clients that support MCP OAuth discovery can sign in through the provider by themselves, using
the protected-resource metadata.

## Tests

```sh
node --test mcp-gateway/test/*.test.mjs
node --import <core>/node_modules/tsx/dist/loader.mjs mcp-gateway/test/host.mjs <core>   # against the real host
```

## Client bridge with OpenBao (no secret on the client host)

`client.mjs` is a stdio MCP server for Codex, Claude Code, Hermes or any client that starts local
MCP servers. It forwards each message to the gateway with a short-lived OAuth access token from the
client-credentials grant. It reads the client secret from OpenBao (`shared/openbao.mjs`: AppRole or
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
