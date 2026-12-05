/** The one thing an operator pastes into a target agent: everything the agent needs, nothing to fill in. */
export const INVITATION_LIFETIME_MS = 60 * 60 * 1000;
export const AGENT_TYPES = Object.freeze(['hayate', 'pi', 'hermes']);

export function enrollmentPrompt({ name, endpoint, code, expiresAt, agentType = 'hayate' }) {
  if (!AGENT_TYPES.includes(agentType)) throw Error('Unsupported agent type');
  const until = new Date(expiresAt).toISOString();
  if (agentType !== 'hayate') return connectorPrompt({ name, endpoint, code, until, agentType });
  return `Connect this agent to the central Hayate dashboard "${endpoint}" as "${name}".

This is a task for you, not a shell command and not a slash command. Do it yourself, step by step, and report each step briefly.

Connection data (single use, valid until ${until}):
- Dashboard (HTTPS origin): ${endpoint}
- Invitation code: ${code}

Rules: never print the invitation code again, never write it to a file, memory, log or commit, and never open the dashboard in a browser. Your own connection token is created for you and kept in your credential vault.

1. If you have the tool \`plugin_agent_link_connect\`, skip to step 3.
2. Otherwise this agent still needs the outbound AgentLink component. Do not edit plugin configuration files yourself, do not download or install anything yourself, and do not run slash commands yourself: installing code is reserved to the operator. Stop here and tell the operator exactly this (copy it verbatim):
   "This agent does not have the WebUI connection component yet. Please send these commands in this chat, one message each:
   /sudo <your current sudo code>   (skip this line if this agent has no /sudo configured)
   /component install agent-link latest relay=${endpoint}
   /restart
   Then paste the connection prompt from the dashboard again. If /component is unknown, update this agent first (/update) and try again; if it reports that component installation is disabled, the installation itself has to add the agent-link plugins."
   No inbound port is needed: this agent only connects outward over HTTPS.
3. Call \`plugin_agent_link_connect\` with action "enroll", endpoint "${endpoint}" and the invitation code above. Then call it with action "status" and check that it is connected.
4. Tell the operator: "Connected, waiting for approval in the dashboard under Agents → incoming connections." Approval happens centrally; do not try to approve it yourself.

If the code is rejected or has expired, stop and ask the operator for a new prompt. Do not retry with other codes or other endpoints.`;
}

function connectorPrompt({ name, endpoint, code, until, agentType }) {
  const hermes = agentType === 'hermes';
  return `Connect this ${hermes ? 'Hermes' : 'Pi'} agent to the central Hayate WebUI as ${JSON.stringify(name)}.

This is an executable setup task for YOU, not manual configuration homework for the operator. Inspect your own host, install/configure the matching connector and establish the outbound connection yourself. Do not ask the operator to assemble JSON, run pairing commands or provide an endpoint: everything central is already below.

Connection data (single use, valid until ${until}):
- Dashboard HTTPS origin: ${endpoint}
- Invitation code: ${code}
- Agent type: ${agentType}

Security: the invitation is already in this native conversation; do not make extra copies in files, shell history, command-line arguments, environment variables, logs, commits or memory, and never print it in your answer. Supply it only through the pairing process input channel, never a shell command/heredoc or echo command. Pairing disables terminal echo. Native tool-call history can contain the supplied input just as it contains this prompt; do not export that history. Do not open the dashboard in a browser. Native API credentials and enrollment tokens stay private on this host. Never disable TLS verification or expose a new inbound port. ${hermes ? 'Do not upgrade or replace Hermes, change models, replay a prompt or approve your own registration. Enabling your own native API and restarting your own gateway gracefully (step 2) is part of this setup and allowed.' : 'Do not restart, upgrade or replace Pi itself, change models, replay a prompt or approve your own registration.'}

1. Locate a trusted existing Hayate WebUI checkout supporting this agent type, or clone https://github.com/hayate-agent/webui.git into a new dedicated user-owned directory (never overwrite local work). Inspect package.json and docs/${hermes ? 'HERMES-ADAPTER' : 'CENTRAL-PI'}.md. Require Node >=22.19. Run npm ci --ignore-scripts and npm run build in that checkout. If required commands/files are missing in the published source, stop and report a version mismatch; do not invent commands or substitute another agent type.
${hermes ? hermesSetup(endpoint) : piSetup(endpoint)}

6. Report only the connector status and: "Waiting for your approval under Agents → incoming connections." The operator approves in the existing WebUI and then creates/selects a chat. No code/token output. If admission was uncertain, rejected or expired, stop and reconcile; never silently enroll again or delete enrollment/lock files. Do not call Hayate plugin tools from ${hermes ? 'Hermes' : 'Pi'}.`;
}
function hermesSetup(endpoint) {
  return `2. Discover THIS agent's active native Hermes profile, home and running gateway from local CLI/runtime identity, not from its display name. Check gateway attach support. Prefer canonical gateway mode when available; otherwise use the running profile-scoped /api/sessions + /v1/runs native API. Probe read-only identity/status only, submit no test prompts. Read API_SERVER_KEY only locally from this profile's private .env. Do not copy its value anywhere. Do not use another profile as a fallback. If identity is ambiguous, ask only the missing profile question.
   If canonical attach is unsupported AND the native API is disabled or has no API_SERVER_KEY, enable it yourself; this is the expected path, not a blocker, and needs no extra approval: in THIS profile's private .env (keep mode 0600, change nothing else) set API_SERVER_ENABLED=true, API_SERVER_HOST=127.0.0.1 (loopback only) and, if missing, API_SERVER_KEY to a new random value of at least 32 bytes generated locally (for example python3 -c "import secrets;print(secrets.token_urlsafe(32))" written directly into the file, never printed). Keep an existing API_SERVER_PORT, otherwise use 8642. The setting takes effect after a graceful restart of your own gateway, which drains the current turn first; the restart therefore happens after this setup turn, so continue with steps 3–5 now and schedule it last (step 5). Then use native-runs mode with nativeUrl http://127.0.0.1:<port>/p/<profile>.
3. Create a dedicated mode-0700 connector state directory under this profile's home and a mode-0600 JSON config there, with endpoint ${JSON.stringify(endpoint)}, absolute directory, and profile set to the discovered native profile. Do not overwrite or reuse an existing enrollment. In native-runs mode set transport "native-runs", nativeUrl to the discovered profile-scoped URL and nativeKeyFile to its private .env path. Prefer loopback; only if the existing gateway binds this same host's LAN address, allowInsecureNativeHost may be true for that same-host address. Never target a remote plaintext gateway. Do not set roots/startGateway/executable in native-runs mode. In canonical mode set transport "canonical", roots to this agent's actual working directories, profile, and startGateway false. Do not export existing history automatically; omit sharedSessions.
4. From the checkout, run npm run hermes:pair -- /absolute/config.json --code-stdin. With Hermes terminal/process tools, use terminal with pty=true and background=true, wait with process read/poll until it reports "Ready for invitation input", then process(action="submit") the invitation as process input, not as shell code. The reader disables echo and accepts one line without requiring EOF. If your execution tool supports stdin directly, use that instead. Pair once only. Existing registration or lost ACK means stop/reconcile, not repeat. The connector writes only its issued enrollment credentials privately; do not display them.
5. Run npm run hermes:service -- install /absolute/config.json to install/start this profile's connector as a per-user launchd/systemd service. This does not restart Hermes. Check npm run hermes:service -- status /absolute/config.json. If no supported user service manager is available, start npm run hermes:start -- /absolute/config.json with your host's supported persistent process manager and report the exact lifecycle arrangement; do not claim a foreground process will survive logout. Keep the checkout in place. The connector waits for the native API by itself, so it is fine that it is not reachable yet.
   If you enabled the native API in step 2, now request the graceful restart of YOUR OWN gateway as the very last action: use your gateway's own restart mechanism (the /restart gateway command, or the host's documented graceful restart such as the profile's restart.request/.env watcher or systemctl --user reload of your gateway unit, which drains active turns first). Never kill the process, never restart other profiles or the whole host. Tell the operator in your final report that you will be back after the restart and that the connection appears once the gateway is up again.`;
}
function piSetup(endpoint) {
  return `2. Discover this Pi host's existing ~/.pi/webui.json, installed connector and user service. Preserve existing settings, roots, sessionRoots and enrollment; never overwrite another relay registration or expose all history. If missing, create the version-1 config yourself using docs/PI-ADAPTER.md and docs/CENTRAL-PI.md: choose unused loopback adapter/dashboard ports, this agent's actual working roots, sessionRoots [], and private absolute bridgeDir. Set hayateUrl to the existing Hayate API upstream (the central origin ${JSON.stringify(endpoint)} is available); this is an upstream, not the local dashboard port. Preserve a working existing upstream. Keep native Pi execution and settings unchanged.
3. Add relay.endpoint ${JSON.stringify(endpoint)} and relay.stateFile pointing to a dedicated private enrollment file. Run npm run pi:install-connector (or its documented --update only for a generated existing bundle from this checkout). Native terminal discovery may require /reload at an idle boundary: do not restart an active turn to force attachment.
4. Run npm run pi:pair -- /absolute/config.json --code-stdin and supply the code through process stdin (one line). For a PTY wait for "Ready for invitation input" before sending the line: echo is disabled. If no process input mechanism exists, report that concrete limitation rather than asking for manual JSON configuration. Pair exactly once; uncertain results need reconciliation, never blind retries.
5. Install/start the Pi WebUI user service using npm run service -- install /absolute/config.json if absent, or restart only its existing WebUI connector service using npm run service -- restart /absolute/config.json. Do not restart Pi itself. Check npm run service -- status /absolute/config.json. Keep the checkout available; report any native terminal reload still needed honestly.`;
}
