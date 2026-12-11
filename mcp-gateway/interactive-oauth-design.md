# Interactive sign-in for MCP gateways

## Scope

Use the same Hayate MCP client with any compatible OAuth issuer. For an installation without an external issuer, extend the gateway’s existing bundled authorization server (`oauth.mjs`) rather than requiring Keycloak or a particular Hayate agent. Keep setup of the bundled server’s user account separate from connecting an MCP client and from Hayate WebUI SSO.

## Existing boundaries

- `McpGateway` exposes OAuth Protected Resource Metadata. It already verifies external JWT access tokens against the configured issuer and MCP audience. No issuer-specific behavior belongs in the Hayate client.
- `BundledOAuth` currently only implements `client_credentials`. Do not replace it or change issuer, audience, scopes, client identity, or ledger ownership for existing machine clients when enabling human sign-in.
- The Hayate WebUI **MCP sign-in…** and `/mcp login <name>` are authorization-code entry points. Neither currently enrolls a bundled-server user. The `identity` plugin consumes external OIDC and manages WebUI accounts; it does not issue the gateway’s MCP tokens.
- The native Hermes Runs listener and gateway ledger remain shared between authentication modes; do not start a parallel Hermes adapter with a second ledger as a workaround.

## Implementation sequence

1. Add an opt-in interactive mode to the bundled issuer. Keep the existing confidential machine clients and add separately registered interactive client IDs with exact redirect URI allowlists. Publish the new authorization endpoint and `S256` only when interactive mode is configured. Require authorization code + PKCE, short-lived one-use codes bound to client, redirect URI and resource, and a confirmed browser session before issuing the code. Give each user a stable subject independent of mutable username and isolate user tokens from machine identities. Pass both through the existing MCP authorization rules. Do not add a resource-owner password grant.
2. Add one account-enrollment/rotation backend for the bundled issuer. Tie management access to the gateway owner, not to an arbitrary MCP caller. Store only a salted, slow password hash; never return it in status/config responses. Apply bounded login throttling, input bounds, CSRF protection, and revocation semantics for password changes. A password must not be a slash argument, chat message, tool-call argument or transcript field.
3. Add a native command and WebUI action to open the same authenticated credential-setup form (or masked input in a native terminal). The operator sets username and password there. Keep **MCP sign-in…** and `/mcp login <name>` as distinct entry points that start normal OAuth. For an external issuer, do not collect or manage its password in Hayate; let the issuer host the login and manage accounts.
4. Install the same solution for Samuel and Miles over LAN HTTPS without exposing the native Runs API or interrupting existing machine authorization. Keep rollout separate from code validation.

## Verification

- Baseline machine-token exchange and authenticated `tools/list` still work unchanged, including with interactive mode enabled.
- Exercise enrollment and rotation from both native entry points. Verify that raw passwords never land in chat history, config, audit logs, or `GET` responses.
- Verify generic client discovery and browser sign-in with both the bundled issuer and an external-issuer fixture. Reject wrong PKCE, reused codes, unregistered redirects, wrong audience, unauthenticated account updates, and invalid credentials.
- Verify LAN TLS and authenticated `tools/list` against both agents; no order needs to be created.
