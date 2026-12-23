const deny = () => Object.assign(Error('Peer request refused'), { status: 403 });
const ORDER_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const CAPABILITIES = ['projects', 'streams', 'messages', 'activity'];

/** Tools of this agent's MCP servers for generated dashboards. Used by the relay/peer protocol AND by the agent's own dashboard. */
export async function dashboardToolsRequest(workspace, input, { inbound = false } = {}) {
  // On for the operator's own dashboard (outbound relay). A directly paired peer (`inbound`) never gets write tools from
  // the default: only if workspace.json says "all" itself. Reading chats gives no authority over this agent's MCP servers.
  const host = workspace.dashboardTools, configured = workspace.dashboardToolsMode ?? (host ? 'all' : 'off');
  const mode = inbound && configured === 'all' && workspace.dashboardToolsExplicit !== true ? 'read' : configured;
  const visible = async () => (await host.list()).map(({ name, kind }) => ({ name, kind: kind === 'read' ? 'read' : 'write' })).filter(tool => mode === 'all' || tool.kind === 'read');
  if (input.op === 'list') {
    const offset = input.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw deny();
    const catalog = host && mode !== 'off' ? await visible() : [];
    const next = offset + 64;
    return { tools: catalog.slice(offset, next), ...(next < catalog.length ? { nextOffset: next } : {}) };
  }
  if (input.op === 'call' && typeof input.tool === 'string' && host && mode !== 'off') {
    const args = input.args ?? {};
    if (!args || typeof args !== 'object' || Array.isArray(args) || JSON.stringify(args).length > 65536) throw deny();
    const tool = (await visible()).find(entry => entry.name === input.tool);
    if (!tool || (input.readOnly === true || mode === 'read') && tool.kind !== 'read') throw deny();
    return { result: await host.call(input.tool, args, { readOnly: input.readOnly === true || mode === 'read' }) };
  }
  throw deny();
}

/** Same target-owned authorization for direct HTTPS and outbound WSS. */
export function teamsReviewVisible(stream, { owner, inbound = false, operatorLocal = false, shareStandalone = false }) {
  return stream.origin !== 'teams' || (owner === 'operator' && !inbound && (operatorLocal || shareStandalone === true));
}

export async function workspaceRequest(workspace, config, owner, capability, input, { inbound = false, operatorLocal = false, workItemsConnect, relay } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw deny();
  const historyOnly = !inbound && !operatorLocal && config.historyOnly === true;
  if (historyOnly && !(
    (capability === 'projects' || capability === 'streams' || capability === 'activity') && input.action === 'list' ||
    capability === 'messages' && ['read', 'outline', 'around', 'image-read'].includes(input.action)
  )) throw deny();
  const versionsAllowed = owner === 'operator' && !inbound && (operatorLocal || config.shareStandalone === true) && typeof workspace.runtimeVersions === 'function';
  if (capability === 'messages' && input.action === 'routing-info') {
    if (inbound || !relay || owner !== 'operator' || !config.shareStandalone || !workspace.agentSettings?.routing) throw deny();
    return workspace.agentSettings.routing();
  }
  if (capability === 'messages' && input.action === 'runtime-versions') {
    if (!versionsAllowed || Object.keys(input).length !== 1) throw deny();
    return workspace.runtimeVersions() ?? { schema: 1, unavailable: true };
  }
  if (capability === 'messages' && input.action === 'work-items-central') {
    // Only the configured outbound dashboard has a locally verifiable WebUI origin.
    if (inbound || !relay || typeof workItemsConnect !== 'function') throw deny();
    return workItemsConnect(input, relay);
  }
  // Credentials belong to the agent operator, not to an inbound peer.
  if (capability === 'messages' && input.action === 'mcp-oauth') {
    if (inbound || (!operatorLocal && config.shareStandalone !== true) || !workspace.mcpOAuth) throw deny();
    const oauth = workspace.mcpOAuth;
    if (input.operation === 'list') {
      const servers = await oauth.list();
      return typeof oauth.accountSetup === 'function' ? { ...servers, accountSetup: true } : servers;
    }
    if (input.operation === 'account-setup' && typeof input.server === 'string' && typeof oauth.accountSetup === 'function') return oauth.accountSetup(input.server);
    if (input.operation === 'start') return oauth.start(owner, input.server);
    if (input.operation === 'status') return oauth.status(owner, input.id);
    if (input.operation === 'submit') return oauth.submit(owner, input.id, input.redirectUrl);
    if (input.operation === 'cancel') return oauth.cancel(owner, input.id);
    throw deny();
  }
  // Agent settings belong to the agent operator, exactly like credentials:
  // never an inbound peer, a relay only with an explicit standalone opt-in.
  if (capability === 'messages' && input.action === 'agent-settings') {
    if (inbound || (!operatorLocal && config.shareStandalone !== true) || !workspace.agentSettings) throw deny();
    const settings = workspace.agentSettings;
    if (input.operation === 'get') return settings.get();
    if (input.operation === 'set') {
      const seconds = input.updateIdleWaitSeconds;
      if (seconds !== null && (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600)) throw deny();
      await settings.setUpdateIdleWaitSeconds(seconds === null ? undefined : seconds);
      return settings.get();
    }
    throw deny();
  }
  // Due-task settings of the Work Items plugin decide which task authors can make this agent act: the same operator-only
  // gate as the agent settings above. The plugin runs on the agent, so a dashboard without it reaches the settings here.
  if (capability === 'messages' && input.action === 'work-items-due') {
    if (inbound || (!operatorLocal && config.shareStandalone !== true) || !workspace.workItemsDue) throw deny();
    const settings = workspace.workItemsDue;
    if (input.operation === 'get') return { settings: settings.get() };
    if (input.operation === 'set') {
      try { return { settings: await settings.set(input.patch) }; }
      catch (error) { throw Object.assign(error, { status: 400 }); }
    }
    throw deny();
  }
  // Inbound peers never see the order ledger. An approved operator relay also
  // needs a target-side opt-in; regular chat sharing is not enough.
  const external = owner === 'operator' && !inbound && (operatorLocal || config.shareExternalMcpOrders === true) ? workspace.externalMcpOrders : undefined;
  const externalEnabled = external && ['list', 'get', 'stop'].every(key => typeof external[key] === 'function');
  const externalTools = external && ['identities', 'setTools'].every(key => typeof external[key] === 'function');
  const agentOsTasks = owner === 'operator' && !inbound && (operatorLocal || config.shareAgentOsTasks === true) ? workspace.agentOsTasks : undefined;
  if (capability === 'streams' && input.action === 'agentos-tasks') {
    if (!agentOsTasks) throw deny();
    return agentOsTasks();
  }
  if (capability === 'streams' && input.action === 'external-mcp-tools') {
    if (!externalTools) throw deny();
    return external.identities();
  }
  if (capability === 'messages' && input.action === 'set-external-mcp-tools') {
    if (!externalTools) throw deny();
    return external.setTools(input.id, input.tools);
  }
  if (capability === 'streams' && input.action === 'external-mcp-orders') {
    if (!externalEnabled) throw deny();
    if (input.id === undefined) return { orders: await external.list() };
    if (typeof input.id !== 'string' || !ORDER_ID.test(input.id)) throw deny();
    return external.get(input.id);
  }
  if (capability === 'messages' && input.action === 'stop-external-mcp-order') {
    if (!externalEnabled || typeof input.id !== 'string' || !ORDER_ID.test(input.id)) throw deny();
    return external.stop(input.id);
  }
  // Retired mutation: older dashboards must get a refusal, not a stream action.
  if (capability === 'messages' && input.action === 'release-external-mcp-result') throw deny();
  const snapshot = workspace.snapshot(owner), allowed = new Set(Object.values(config.projects ?? {}));
  if (config.shareStandalone === true) allowed.add(null);
  // Projects a connected agent created itself (action `create` below) belong to what is shared with it.
  // Only the operator's outbound dashboard owns globally shared projects.
  // Inbound peers remain restricted to explicit configured project mappings.
  if (operatorLocal && inbound) throw deny();
  if (operatorLocal) { allowed.add(null); for (const project of snapshot.projects) allowed.add(project.id); }
  if (!inbound) for (const project of snapshot.projects) if (project.shared === true) allowed.add(project.id);
  // Assignment constraints are trusted only on the configured operator relay.
  // Paired peers and MCP principals retain their existing chat surface, never this stamp.
  const assignments = !inbound && owner === 'operator' && (operatorLocal || !!relay) && workspace.orders?.assignmentVersion === 2;
  const voice = !inbound && owner === 'operator' && workspace.hostFinalReplyIdentity === true && typeof workspace.voiceStatus === 'function' && typeof workspace.voiceAvailable === 'function';
  const features = [...(!inbound && relay && config.shareStandalone && workspace.agentSettings?.routing ? ['routing-v1'] : []), ...(voice ? ['voice-turn-v1'] : []), ...(assignments ? ['assignment-state-v2'] : []), ...(versionsAllowed ? ['runtime-versions-v1'] : []), ...(relay && typeof workItemsConnect === 'function' && config.capabilities.includes('messages') ? ['work-items-central-v1'] : []), ...(agentOsTasks ? ['agentos-tasks-v1'] : []), ...(externalEnabled ? ['external-mcp-orders-v1'] : []), ...(externalTools ? ['external-mcp-tools-v1'] : []), 'read-markers', 'idempotent-stream-create', 'organize-streams', 'rename-streams', 'stream-lifecycle-v1', 'fork-streams', 'fork-from-message-v1', 'fork-at-message-v1', ...(workspace.rewindStream ? ['rewind-from-message-v1'] : []), ...(workspace.reactToMessage ? ['reactions-v1'] : []), 'timeline-outline-v1', 'turn-control-v1', 'work-list-v1', 'work-step-v1', 'order-control-v1', 'orders-list-v1', ...(!inbound && workspace.orders?.backgroundJobs === true ? ['background-jobs-v1'] : []), ...(workspace.cron ? ['cron-list-v1'] : []), ...(!inbound && workspace.mcpOAuth ? ['mcp-oauth-v1'] : []), ...(!inbound && workspace.agentSettings ? ['agent-settings-v1'] : []), ...(!inbound && workspace.workItemsDue ? ['work-items-due-v1'] : []), ...(workspace.hostModels ? ['session-model-v1'] : []), ...(allowed.size > 0 && typeof workspace.hostModels?.defaults === 'function' ? ['new-chat-model-v1'] : []), ...(config.shareStandalone === true ? ['standalone-chats', 'working-directory-v1', 'directory-create-v1', ...(typeof workspace.changeDirectory === 'function' && workspace.contexts?.change ? ['chat-directory-change-v1'] : []), ...(!inbound ? ['project-create-v1', 'project-manage-v1', 'stream-settings-v1', 'stream-convert-v1', 'workspace-settings-v1', ...(workspace.gitCatalog ? ['git-catalog-v1'] : []), ...(workspace.agentHub ? ['project-sync-v1'] : [])] : [])] : [])];
  const historyView = value => ({ ...value, readOnly: true, unread: false, voiceAvailable: false });
  const visibleStream = value => allowed.has(value.projectId) &&
    (value.origin !== 'mcp' || (owner === 'operator' && !inbound && (operatorLocal || config.shareExternalMcpOrders === true))) &&
    (value.origin !== 'agentos' || (owner === 'operator' && !inbound && (operatorLocal || config.shareStandalone === true))) &&
    teamsReviewVisible(value, { owner, inbound, operatorLocal, shareStandalone: config.shareStandalone });
  const stream = id => { const value = workspace.stream(owner, id); if (!visibleStream(value)) throw deny(); return value; };
  if (capability === 'projects') {
    if (input.action === 'sync' && !inbound && config.shareStandalone === true && workspace.agentHub) {
      const project = snapshot.projects.find(value => value.id === input.projectId);
      if (!project || !allowed.has(project.id)) throw deny();
      return { results: await workspace.agentHub.syncProject(owner, { id: project.id, title: project.title, settings: project.settings }) };
    }
    if (input.action === 'catalog' && !inbound && config.shareStandalone === true && workspace.gitCatalog) {
      const catalog = workspace.gitCatalog;
      if (input.operation === 'providers') return { providers: catalog.list() };
      if (input.operation === 'organizations') return catalog.organizations(owner, input.provider, input.page ?? 1);
      if (input.operation === 'repositories') return catalog.repositories(owner, input.provider, input.organization, input.page ?? 1);
      throw deny();
    }
    if (input.action === 'settings' && !inbound && config.shareStandalone === true) {
      await workspace.update(owner, 'global', null, input.settings);
      return { updated: true };
    }
    if (input.action === 'update' && !inbound && config.shareStandalone === true) {
      if (!allowed.has(input.projectId) || input.projectId === null) throw deny();
      const patch = input.patch;
      if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !['title', 'settings', 'archived', 'deleted', 'parentId'].includes(key))) throw deny();
      if (patch.parentId != null && !allowed.has(patch.parentId)) throw deny();
      await workspace.update(owner, 'project', input.projectId, patch);
      return { updated: true };
    }
    if (input.action === 'resolve') {
      const projectId = Object.hasOwn(config.projects ?? {}, input.projectId) ? config.projects[input.projectId] : null;
      return { projectId: typeof projectId === 'string' && allowed.has(projectId) ? projectId : null, features };
    }
    if (input.action === 'list') return { projects: snapshot.projects.filter(project => allowed.has(project.id)) };
    // New project (neutral feature `project-create-v1`): the folder must lie inside the roots this agent offers anyway for new chats
    // (the workspace refuses anything else); the project is shared with the asking peer. Same key, same project.
    if (input.action === 'create' && config.shareStandalone === true && !inbound) {
      if (typeof input.title !== 'string' || !input.title.trim() || input.title.length > 160 || typeof input.cwd !== 'string' || !input.cwd || input.cwd.length > 1024) throw deny();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.idempotencyKey ?? '')) throw deny();
      try {
        if (input.parentId != null && !allowed.has(input.parentId)) throw deny();
        const { id, title, cwd } = await workspace.createProject(owner, { title: input.title, cwd: input.cwd, ...(input.directories !== undefined ? { directories: input.directories } : {}), ...(input.repositories !== undefined ? { repositories: input.repositories } : {}), ...(input.parentId !== undefined ? { parentId: input.parentId } : {}), shared: !operatorLocal, creationKey: input.idempotencyKey });
        return { id, title, cwd };
      } catch (error) { if (error?.status === 400 || error?.status === 403 || error?.status === 404) return { error: 'not-allowed' }; throw error; }
    }
    if (input.action === 'apply') {
      const project = input.project, local = config.projects?.[project?.id];
      if (typeof local !== 'string' || !Object.hasOwn(config.projects, project.id)) throw deny();
      await workspace.update(owner, 'project', local, { title: project.title, settings: project.settings ?? {} });
      return { projectId: local, applied: true };
    }
  }
  if (capability === 'streams') {
    if (input.action === 'list') {
      const streams = snapshot.streams.filter(value => visibleStream(value) && (input.projectId === undefined || value.projectId === input.projectId));
      if (historyOnly) return { features: ['history-only-v1', 'timeline-outline-v1'], streams: streams.map(historyView) };
      return { features, ...(features.includes('routing-v1') && owner==='operator' ? {routing:workspace.agentSettings.routing()} : {}), ...(snapshot.lifecycle ? { lifecycle: snapshot.lifecycle } : {}), ...(!inbound && config.shareStandalone === true ? { settings: snapshot.settings } : {}), streams };
    }
    // The open orders of all chats (neutral feature `orders-list-v1`), read-only, same owner scope as the stream list.
    if (input.action === 'orders') { if (!workspace.allOrders) throw deny(); const result = workspace.allOrders(owner); return { orders: result.orders.filter(item => snapshot.streams.some(value => value.id === item.streamId && visibleStream(value))), total: result.total }; }
    if (input.action === 'fork') {
      stream(input.streamId);
      return workspace.forkStream(owner, input.streamId, { idempotencyKey: input.idempotencyKey, title: input.title, ...(input.entryId !== undefined ? { entryId: input.entryId } : {}), ...(input.at !== undefined ? { at: input.at } : {}) });
    }
    if (input.action === 'rewind') {
      if (!workspace.rewindStream) throw deny();
      stream(input.streamId);
      return workspace.rewindStream(owner, input.streamId, { idempotencyKey: input.idempotencyKey, entryId: input.entryId }, { peer: inbound === true });
    }
    if (input.action === 'settings' && !inbound && config.shareStandalone === true) {
      stream(input.streamId);
      await workspace.update(owner, 'stream', input.streamId, { settings: input.settings });
      return { updated: true };
    }
    if (input.action === 'convert' && !inbound && config.shareStandalone === true) {
      stream(input.streamId);
      const project = await workspace.convert(owner, input.streamId, { shared: !operatorLocal });
      return { id: project.id, title: project.title };
    }
    if (input.action === 'rename') {
      stream(input.streamId);
      await workspace.update(owner, 'stream', input.streamId, { title: input.title });
      return workspace.stream(owner, input.streamId);
    }
    // Archive / delete (both recoverable: only flags, history stays) and restore. Booleans only, at least one.
    if (input.action === 'lifecycle') {
      stream(input.streamId);
      const patch = {};
      for (const key of ['archived', 'deleted']) if (input[key] !== undefined) { if (typeof input[key] !== 'boolean') throw deny(); patch[key] = input[key]; }
      if (!Object.keys(patch).length) throw deny();
      await workspace.update(owner, 'stream', input.streamId, patch);
      const { archived, deleted } = workspace.stream(owner, input.streamId);
      return { archived: archived === true, deleted: deleted === true };
    }
    if (input.action === 'move') {
      stream(input.streamId); if (!allowed.has(input.projectId)) throw deny();
      await workspace.update(owner, 'stream', input.streamId, { projectId: input.projectId }); return { moved: true };
    }
    if (input.action === 'slash-commands') {
      if (input.streamId != null) {
        if (typeof input.streamId !== 'string') throw deny();
        const selected = stream(input.streamId);
        if (input.projectId != null && selected.projectId !== input.projectId) throw deny();
      } else if (!allowed.has(input.projectId ?? null)) throw deny();
      return workspace.slashCommands ? workspace.slashCommands(owner, input, { peer: inbound }) : { commands: [] };
    }
    if (input.action === 'new-chat-models' && allowed.has(input.projectId ?? null) && typeof workspace.hostModels?.defaults === 'function') {
      if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 1024 || (input.cwd && input.projectId != null))) throw deny();
      return workspace.newChatModels(owner, { projectId: input.projectId ?? null, ...(input.cwd ? { cwd: input.cwd } : {}) });
    }
    // Folder choice for a new chat (neutral feature `working-directory-v1`): this agent keeps its own working directories and only
    // lists what the operator configured as roots. Without a choice a new chat uses the agent's own default.
    if (input.action === 'directories' && allowed.has(null)) {
      if (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 1024)) throw deny();
      return input.path === undefined ? { roots: workspace.files.roots(), ...(typeof workspace.cwd === 'string' && workspace.cwd ? { defaultCwd: workspace.cwd } : {}) } : workspace.files.browse(input.path);
    }
    // Folder change of an existing chat (neutral feature `chat-directory-change-v1`): same roots and standalone scope as the
    // folder choice of a new chat; the host refuses it while the chat has running or queued work.
    if (input.action === 'change-directory' && allowed.has(null) && typeof workspace.changeDirectory === 'function') {
      stream(input.streamId);
      if (typeof input.cwd !== 'string' || !input.cwd || input.cwd.length > 1024) throw deny();
      const { cwd, directories } = await workspace.changeDirectory(owner, input.streamId, { cwd: input.cwd });
      return { cwd, directories };
    }
    // New folder (neutral feature `directory-create-v1`): the same roots as the listing; a refusal is an answer the dialog can show.
    if (input.action === 'make-directory' && allowed.has(null)) {
      if (typeof input.path !== 'string' || input.path.length > 1024 || typeof input.name !== 'string' || input.name.length > 128) throw deny();
      try { return await workspace.files.makeDirectory(input.path, input.name); }
      catch (error) { if (error?.status === 400 || error?.status === 403 || error?.status === 404 || error?.status === 409) return { error: error.message === 'exists' ? 'exists' : error.message === 'invalid-name' ? 'invalid-name' : 'not-allowed' }; throw error; }
    }
    if (input.action === 'create' && allowed.has(input.projectId)) {
      if (input.cwd !== undefined && (typeof input.cwd !== 'string' || input.cwd.length > 1024 || (input.cwd && input.projectId !== null))) throw deny();
      return workspace.createStream(owner, { projectId: input.projectId, title: input.title, idempotencyKey: input.idempotencyKey, ...(input.cwd ? { cwd: input.cwd } : {}) });
    }
  }
  if (capability === 'messages') {
    stream(input.streamId);
    // Same bounded page as the PI connector (newest first, `before` cursor).
    if (input.action === 'read') {
      const page = workspace.page ? workspace.page(owner, input.streamId, { before: typeof input.before === 'string' ? input.before : undefined }) : workspace.stream(owner, input.streamId);
      return historyOnly ? historyView(page) : voice ? { ...page, voiceAvailable: workspace.voiceAvailable(owner, input.streamId) } : page;
    }
    // The whole chat's sent messages, and a window around one message (for the timeline rail): same owner scope as `read`.
    // What this agent is doing in the chat (neutral feature `work-list-v1`): the same record shape as the PI gateway.
    if (input.action === 'work') return workspace.work ? workspace.work(owner, input.streamId,{operatorQuestions:!inbound && !historyOnly && owner==='operator' && !!(operatorLocal||relay)}) : { records: [], total: 0 };
    // What ONE step asked and answered (`work-step-v1`): read-only, same owner scope; a step that is gone is a refusal with a fixed reason.
    if (input.action === 'work-step') { const step = typeof input.runId === 'string' && input.runId.length <= 60 && typeof input.callId === 'string' && input.callId.length <= 80 && workspace.step ? workspace.step(owner, input.streamId, input.runId, input.callId) : undefined; if (!step) throw deny(); return step; }
    if (input.action === 'outline') return workspace.outline ? workspace.outline(owner, input.streamId) : { marks: [], total: 0, truncated: false };
    if (input.action === 'around') { if (!workspace.around || typeof input.messageId !== 'string') throw deny(); return workspace.around(owner, input.streamId, input.messageId); }
    if (input.action === 'submission-status') {
      if (typeof input.id !== 'string') throw deny();
      if (input.voice === true) return voice && input.runId === input.id ? workspace.voiceStatus(owner, input.streamId, input.id) : { status: 'unavailable' };
      const prior = workspace.stream(owner, input.streamId).messages?.find(item => item.id === input.id && item.role === 'user');
      if (!prior?.accepted) return {status:'unknown'};
      if (input.expectedAssignment!==undefined && (!assignments || !workspace.matchesAssignment?.(owner,input.streamId,input.id,input.expectedAssignment))) return {status:'unknown'};
      if (assignments && input.answerReceipt === true) {
        const phase = workspace.orders.answerReceipt?.('plugin:workspaces:'+input.streamId,input.id);
        if (['ready','running','completed','paused','blocked','cancelled'].includes(phase)) return {status:'accepted',answerPhase:phase};
      }
      if (assignments && input.assignmentState === 2) {
        const state = workspace.orders.assignmentState('plugin:workspaces:'+input.streamId,input.id,2);
        if (state?.version === 2) return {status:'accepted',assignmentState:state};
      }
      if (input.assignmentState === 1 && workspace.orders?.assignmentState) {
        const state = workspace.orders.assignmentState('plugin:workspaces:'+input.streamId, input.id);
        if (state) return {status:'accepted',assignmentState:state};
      }
      return {status:'accepted'};
    }
    // stream-delta-v1 fallback. Workspace streams publish no delta log yet, so a
    // client always resynchronizes by loading one bounded page (never a replay).
    if (input.action === 'changes') return workspace.changes ? workspace.changes(owner, input.streamId, { since: input.since, epoch: typeof input.epoch === 'string' ? input.epoch : undefined }) : { epoch: null, session: input.streamId, seq: 0, reset: true, events: [] };
    if (input.action === 'image-read') return workspace.imageChunk ? workspace.imageChunk(owner, input.streamId, typeof input.messageId === 'string' ? input.messageId : '', input.index, input.offset ?? 0) : (() => { throw deny(); })();
    if (input.action === 'media-chunk') return workspace.uploadMedia(owner, input.streamId, input.chunk);
    // Generated dashboards (WebUI docs/DASHBOARD-TOOLS.md): the tools of the operator's enabled MCP servers.
    // `readOnly: true` (sent by the browser for polling reads) is enforced HERE: the agent refuses it for anything
    // the MCP server did not declare read-only, so a read-path request can never write.
    // Available on every agent; workspace.json `dashboardTools` ("read" | "off") can only narrow it. Messages access alone grants no more than that.
    if (input.action === 'dashboard-tools') return dashboardToolsRequest(workspace, input, { inbound });
    if (input.action === 'mark-read') { await workspace.update(owner, 'stream', input.streamId, { read: true }); return { read: true }; }
    // Directly paired peers (inbound) are not operator input: distinct sender, no operator commands. The outbound
    // relay serves the operator's own dashboard and stays the operator (as for dashboard tools above).
    // Turn control (neutral feature `turn-control-v1`): stop the running turn; the delivery mode of a message is `steer` or `followUp`.
    if (input.action === 'react') {
      if (!workspace.reactToMessage || typeof input.emoji !== 'string') throw deny();
      return workspace.reactToMessage(owner, input.streamId, { messageId: input.messageId, emoji: input.emoji, remove: input.remove === true }, { peer: inbound === true });
    }
    if(input.action==='dispatch-answer') {
      if(inbound||owner!=='operator'||(!operatorLocal&&!relay)||!workspace.answerDispatch)throw deny();
      return workspace.answerDispatch(owner,input.streamId,input.dispatchId,input.ref,input.text,input.interaction);
    }
    if (input.action === 'stop') return workspace.stopTurn(owner, input.streamId, { peer: inbound === true });
    // Order control (neutral feature `order-control-v1`): start or stop one order of this chat that the work list offers it for.
    if (input.action === 'order') {
      if (!workspace.controlOrder || typeof input.orderId !== 'string' || !['start', 'stop', 'done'].includes(input.op)) throw deny();
      return workspace.controlOrder(owner, input.streamId, input.orderId, input.op, { peer: inbound === true });
    }
    // Model and reasoning of this chat (neutral feature `session-model-v1`): `models` lists what the agent offers (read), `model` chooses for this chat.
    // The scheduled jobs of this chat and of the agent (neutral feature `cron-list-v1`), read-only.
    if (input.action === 'schedule') {
      if (!workspace.cron) throw deny();
      const result = workspace.schedule(owner, input.streamId);
      // A paired peer owns only its authorized chat, never the agent's jobs.
      return inbound ? { jobs: result.jobs.filter(job => job.scope === 'chat') } : result;
    }
    if (input.action === 'models') { if (!workspace.hostModels) throw deny(); return workspace.models(owner, input.streamId); }
    if (input.action === 'model') {
      const only = value => value === undefined || typeof value === 'string' && value.length <= 200;
      if (!workspace.chooseModel || !workspace.hostModels || !only(input.model) || !only(input.thinking) || Object.keys(input).some(key => !['action', 'streamId', 'model', 'thinking'].includes(key))) throw deny();
      return workspace.chooseModel(owner, input.streamId, { model: input.model, thinking: input.thinking }, { peer: inbound === true });
    }
    if (input.action === 'send') {
      if (input.assignment !== undefined && !assignments) throw deny();
      if (input.mode !== undefined && !['steer', 'followUp', 'idle'].includes(input.mode)) throw deny();
      if (input.responseStyle !== undefined && (!voice || input.controlRef !== undefined || input.replyTo !== undefined)) throw deny();
      try {
        return await workspace.submit(owner, input.streamId, { id: input.id, text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.mode ? { mode: input.mode } : {}), ...(input.responseStyle !== undefined ? { responseStyle: input.responseStyle } : {}) }, { peer: inbound === true, classifyDelivery: true, ...(!inbound && relay && owner === 'operator' && config.shareStandalone && workspace.agentSettings?.routing && input.routing ? {routing:input.routing} : {}), ...(input.assignment !== undefined ? {assignment:input.assignment} : {}) });
      } catch (error) {
        if (error?.code === 'PRE_DELIVERY_REJECTED' || error?.code === 'MESSAGE_IDENTITY_CONFLICT') throw error;
        throw Object.assign(Error('Send outcome unknown', { cause: error }), { code: 'SEND_OUTCOME_UNKNOWN' });
      }
    }
  }
  if (capability === 'activity' && input.action === 'list') return { streams: snapshot.streams.filter(visibleStream).map(({ id, projectId, activity, unread }) => ({ id, projectId, activity, unread: historyOnly ? false : unread })) };
  throw deny();
}
