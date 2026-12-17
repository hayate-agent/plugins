# Commit-and-push: integration in progress

## Operator slash command

With this plugin installed, an authenticated operator can request the same
decision preview as the tool, then run the guarded workflow in that session:

    /commit-and-push --preview {"paths":["file.ts"],"remote":"origin","ref":"refs/heads/topic","message":"Change file"}
    /commit_push_decision show <request-id>

Inspect the preview and only if authorized use the existing decision command
to approve that exact state. Then run the same JSON without `--preview`.
The preview does not authorize or execute a commit. Set `"noPush":true` in
both requests for commit only. An unknown outcome requires inspecting Git
before retrying. No workflow is launched for missing or invalid arguments.

## Protected branches and reviewed destinations

When starting on `main`, `master`, `trunk`, `develop`, `development`,
`release[/...]`, or `hotfix[/...]` (case-insensitive), select a non-protected
`refs/heads/...` destination before requesting a push preview. Use that same
`ref` in the subsequent decision and workflow: the remote destination and all
reachable commits to be pushed are reviewed before the local feature branch is
created. The finalizer creates a local branch with that exact name and refuses
existing local names rather than switching to them. It does not silently change
a reviewed destination. For `noPush`, a unique feature name is generated and
no remote is contacted. If the branch-switch command is interrupted or its
verification fails, inspect Git state before retrying; it may have taken effect.
This differs from Pi's automatic naming for a push because this API requires an
explicit destination for preview and review.

`index.mjs` registers the v1 inspect and commit-and-push tools. If no
`commit-and-push-provider` service is registered, the workflow uses a default
provider with the PI reviewer and discovered validation commands. This default
consults the version 1 `commit-and-push-decisions` service for control, path and
review-evidence disclosure decisions; missing, incompatible or negative decisions
deny the operation. When no decision service is already registered and the host
provides command and service registration, activation registers a session-bound
decision service and an admin decision command. An explicitly registered
incompatible provider also fails closed. The decision command uses the host's v1
command/service interface and binds its decisions to the requesting session; this
has been exercised against an isolated instance of the installed v1 PluginHost,
not activated or verified in the running agent.
API-run inputs do not execute slash commands on the inspected host. For an API
session, relay the request ID to an authenticated admin on a command-capable
surface: `/commit_push_decision show-request <id>` displays the preview, and
`/commit_push_decision approve-request <id>` records the decision against the
original requesting session, not the command session. Request IDs are opaque and
single-use; only disclose them to the operator. This cross-session command path
is covered by local tests against the installed host module, not yet verified in the running agent. The same-session
`show`, `approve`, and `revoke` commands remain available.

The inspected Hayate host's `plugin_review` reviews its own current changeset and
fingerprint; it does not expose a documented plugin service accepting this
workflow's prepared tree, remote commits and composite fingerprint. Its review
result therefore cannot be substituted for this workflow's evidence-bound review.
The default instead runs the separate PI reviewer subprocess; it is not Hayate's
native review service and its live model/provider operation has not been verified.
A host-provided v1 `commit-and-push-provider` may supply a compatible reviewer;
review failures and unavailable dependencies do not count as a pass. The local
`host-adaptation.test.mjs` exercises the installed v1 registration host and the
actual subprocess adapter with a fake reviewer; it does not call a live model.
Run it with `HAYATE_PLUGIN_HOST_MODULE=/absolute/path/to/core/dist/plugins.js node
--test commit-and-push/host-adaptation.test.mjs` from this repository root; the
test is skipped when the variable is unset.

The default reviewer optionally reads the effective host configuration file
`commit-and-push.json`, for example `{"reviewer":{"model":"provider/model",
"fallbackModels":["provider/backup"]}}`. With no file it uses PI's default
model and no fallback. Fallbacks apply only to the availability cases described
in `pi-reviewer.mjs`; this configuration does not import PI workflow-agent routes,
per-repository trust, thinking levels, or gateway extensions. Host config changes
are read on the next review. Invalid configuration fails the review.

`plugin_commit_and_push_request_decision` can forward a freshly computed preview
and the host session key to an optional v1 decision service method
`requestDecision(preview, { sessionKey, signal })`. The service must actually
obtain and retain any decisions, and its authorization methods must independently
bind them to current state; neither the request nor its response authorizes the
workflow. The bundled decision service records requests for the admin command;
it binds authorization to the approved session and preview state.

The provider must implement `authorizeControl(root, sessionKey, signal)`,
`authorizePaths(snapshot, paths, signal)`, `authorizeEvidence(payload, signal)`,
`review(snapshot, target, signal, fingerprint, commits, worktree, tree, preparedEvidence)`, and
`validationCommands({sessionKey, signal})`. The first three must return true to
allow their respective operation. The review must independently examine the
complete provided evidence and return a structured result binding the supplied
composite fingerprint; a tool-input PASS is never used. The evidence policy
must account for credentials and protected content before review disclosure, including `preparedEvidence`, the binary-safe diff from HEAD to the prepared tree. This diff exposes content changed by staging filters that may not be visible in raw worktree diffs.
An optional provider-owned `protectedPaths` array blocks exact repository-relative
paths and descendants in selected working changes and each unpushed commit's
first-parent changes; it is not tool input and cannot be overridden by
`authorizePaths`. Merge commits are inspected against their first parent, and
rename detection is disabled to include both names. The provider's evidence
policy must still account for protected content before review disclosure. These contracts are not themselves a provider or
proof of independent review. `reviewer-adapter.mjs` wraps the provider review,
cloning the complete evidence and rejecting mutation, cancellation, and mismatched
receipts; it does not itself supply an independent backend. The PI backend is
available through the configured provider, but actual independent review and
host integration have not been verified. Control, path and disclosure decisions
must still be supplied through the bundled admin command or a trusted provider.

## Independent reviewer process transport

`reviewer-process.mjs` provides an optional transport to a trusted, separately
configured reviewer executable (no shell). It sends one JSON line on stdin with
`version: 1`, `encoding: "v8-base64"`, and the complete V8-serialized review
payload as base64. The process must return a JSON review receipt on stdout;
the existing reviewer adapter checks the fingerprint and result. The transport
has output and time limits and supports cancellation. It does not configure or
implement a reviewer, decide whether evidence may be disclosed, or register a
provider. A configured executable receives the full evidence and may disclose
it; the provider's evidence authorization must precede that invocation. V8
serialization requires a compatible Node runtime on the receiving side.

`evidence-credentials.mjs` optionally wraps a mandatory disclosure policy and
blocks explicitly configured literal credential values in evidence, including
binary buffers, before invoking that policy. It is not a general secret scanner:
unknown, encoded, transformed or split credentials are not reliably detected.
This helper is not automatically configured or registered.

`configured-plugin.mjs` exports `createConfiguredPlugin(configuration)`, which
registers the provider and workflow tools together during a single v1 activation.
A host-owned module may default-export that result; it must supply the trusted
configuration described below. Unless overridden, it uses the PI reviewer and
discovers an npm test script from the bound worktree; it does not provide the
control, path or disclosure decisions. The second and third factory arguments
exist for isolated tests only.

`provider-plugin.mjs` composes these helpers into a v1 provider plugin: a
host-owned plugin module can export `createProviderPlugin({...})` with its
control, path and disclosure decisions, validation plan, protected paths and
optional known credential markers. It defaults to the PI reviewer; an external
reviewer process can instead be explicitly configured. Load it alongside this
workflow plugin; configuration is not accepted from workflow tool arguments.
No host-owned decision configuration is included or automatically activated here.
The PI backend's tests use a fake process, not a live model review.

## Integration gaps

The bundled `src/review-plugin.ts` wraps a harness-owned review service and
exposes `plugin_review` for the current Git changeset; it does not register a
service accepting this workflow's prepared tree and unpushed commit evidence.
The `credentials` service in `credentials/index.mjs` stores and supplies named
secrets; its v1 interface is not an evidence scanner or disclosure decision.
Session execution-context directories constrain the session but do not alone
prove worktree control (`context.mjs`). None of these interfaces can simply be
substituted for the required provider methods. A provider must integrate actual
independent review and disclosure/control capabilities without treating model
input or a caller-supplied PASS as their authorization. These are source-code
observations, not assertions about which plugins are active on a running host.

The prepared tree, remote target, existing unpushed commit range and worktree
are rechecked; these checks do not provide an atomic transaction against
concurrent local or remote changes. Git failures can leave effects uncertain;
inspect state before retrying. Do not equate a build or commit with deployment.

Run the focused tests with `node --test commit-and-push/*.test.mjs`.
