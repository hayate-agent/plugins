# openbao

Lets a Hayate agent, or the standalone WebUI administration, read secrets from OpenBao with
**short-lived tokens that renew themselves**. No static token is kept on disk.

- **Login:** uses Kubernetes service-account auth (in pods) or AppRole (on native hosts). The token stays only in memory.
- **Renewal:** the token is renewed (`renew-self`) after ⅔ of its lease. If renewal is refused, or the lease
  can no longer be extended (max TTL), the plugin logs in again and revokes the old token. If OpenBao is
  unreachable, it retries with backoff. An expired token is never used.
- **Reads:** fail closed. Error messages never contain secret values or tokens. On stop the token is revoked.
- **References:** secrets are named, never copied, as `openbao:<kv-v2 mount>/<path>#<field>`, e.g.
  `openbao:kv/hayate/oidc/hayate-webui#client-secret`. Each reference is resolved on every use, so a rotated
  secret takes effect without a restart.

## Agent (native or Kubernetes)

Add `<plugins>/openbao/index.mjs` to the agent's plugin list **before** the plugins that use it, and create
`<agent home>/openbao.json` (operator-owned, not group- or world-writable):

```json
{ "address": "https://secrets.example",
  "auth": { "method": "approle", "roleIdFile": "/path/role-id", "secretIdFile": "/path/secret-id" } }
```

For Kubernetes auth use `{ "method": "kubernetes", "role": "<role>" }` (`jwtFile` defaults to the projected
service-account token). Other plugins call `api.services.get('openbao').implementation.secret(ref)`.

## WebUI administration (standalone)

Set `HAYATE_ADMIN_OPENBAO` to the same JSON. In `identity.json`, `oidc.clientSecret` may then be an
`openbao:` reference. The bootstrap identity's `oidc` block follows the deployment on every start; the
bootstrap password still seeds the account only once.

## Users

- `identity`: `oidc.clientSecret` may be an `openbao:` reference (agent and WebUI).

The plugin registers no model tool and no chat command, so secret values never appear in a transcript.
