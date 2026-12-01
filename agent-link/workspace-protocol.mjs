const deny = () => Object.assign(Error('Peer request refused'), { status: 403 });
export const CAPABILITIES = ['projects', 'streams', 'messages', 'activity'];

/** Tools of this agent's MCP servers for generated dashboards. Used by the relay/peer protocol AND by the agent's own dashboard. */
export async function dashboardToolsRequest(workspace, input, { inbound = false } = {}) {
  // On for the operator's own dashboard (outbound relay). A directly paired peer (`inbound`) never gets write tools from
  // the default: only if workspace.json says "all" itself. Reading chats gives no authority over this agent's MCP servers.
  const host = workspace.dashboardTools, configured = workspace.dashboardToolsMode ?? (host ? 'all' : 'off');
  const mode = inbound && configured === 'all' && workspace.dashboardToolsExplicit !== true ? 'read' : configured;
  const visible = async () => (await host.list()).slice(0, 64).map(({ name, kind }) => ({ name, kind: kind === 'read' ? 'read' : 'write' })).filter(tool => mode === 'all' || tool.kind === 'read');
  if (input.op === 'list') return { tools: host && mode !== 'off' ? await visible() : [] };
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
export async function workspaceRequest(workspace, config, owner, capability, input, { inbound = false } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw deny();
  const snapshot = workspace.snapshot(owner), allowed = new Set(Object.values(config.projects ?? {}));
  if (config.shareStandalone === true) allowed.add(null);
  const features = ['read-markers', 'idempotent-stream-create', 'organize-streams', 'rename-streams', 'stream-lifecycle-v1', 'fork-streams', 'fork-from-message-v1', 'timeline-outline-v1', 'turn-control-v1', ...(config.shareStandalone === true ? ['standalone-chats', 'working-directory-v1', 'directory-create-v1'] : [])];
  const stream = id => { const value = workspace.stream(owner, id); if (!allowed.has(value.projectId)) throw deny(); return value; };
  if (capability === 'projects') {
    if (input.action === 'resolve') {
      const projectId = Object.hasOwn(config.projects ?? {}, input.projectId) ? config.projects[input.projectId] : null;
      return { projectId: typeof projectId === 'string' && allowed.has(projectId) ? projectId : null, features };
    }
    if (input.action === 'list') return { projects: snapshot.projects.filter(project => allowed.has(project.id)) };
    if (input.action === 'apply') {
      const project = input.project, local = config.projects?.[project?.id];
      if (typeof local !== 'string' || !Object.hasOwn(config.projects, project.id)) throw deny();
      await workspace.update(owner, 'project', local, { title: project.title, settings: project.settings ?? {} });
      return { projectId: local, applied: true };
    }
  }
  if (capability === 'streams') {
    if (input.action === 'list') return { features, streams: snapshot.streams.filter(value => allowed.has(value.projectId) && (input.projectId === undefined || value.projectId === input.projectId)) };
    if (input.action === 'fork') {
      stream(input.streamId);
      return workspace.forkStream(owner, input.streamId, { idempotencyKey: input.idempotencyKey, title: input.title, ...(input.entryId !== undefined ? { entryId: input.entryId } : {}) });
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
    // Folder choice for a new chat (neutral feature `working-directory-v1`): this agent keeps its own working directories and only
    // lists what the operator configured as roots. Without a choice a new chat uses the agent's own default.
    if (input.action === 'directories' && allowed.has(null)) {
      if (input.path !== undefined && (typeof input.path !== 'string' || input.path.length > 1024)) throw deny();
      return input.path === undefined ? { roots: workspace.files.roots() } : workspace.files.browse(input.path);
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
    if (input.action === 'read') return workspace.page ? workspace.page(owner, input.streamId, { before: typeof input.before === 'string' ? input.before : undefined }) : workspace.stream(owner, input.streamId);
    // The whole chat's sent messages, and a window around one message (for the timeline rail): same owner scope as `read`.
    if (input.action === 'outline') return workspace.outline ? workspace.outline(owner, input.streamId) : { marks: [], total: 0, truncated: false };
    if (input.action === 'around') { if (!workspace.around || typeof input.messageId !== 'string') throw deny(); return workspace.around(owner, input.streamId, input.messageId); }
    if (input.action === 'submission-status') {
      if (typeof input.id !== 'string') throw deny();
      const prior = workspace.stream(owner, input.streamId).messages?.find(item => item.id === input.id && item.role === 'user');
      return { status: prior ? (prior.accepted ? 'accepted' : 'unknown') : 'unknown' };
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
    if (input.action === 'stop') return workspace.stopTurn(owner, input.streamId, { peer: inbound === true });
    if (input.action === 'send') {
      if (input.mode !== undefined && !['steer', 'followUp'].includes(input.mode)) throw deny();
      return workspace.submit(owner, input.streamId, { id: input.id, text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.mode ? { mode: input.mode } : {}) }, { peer: inbound === true });
    }
  }
  if (capability === 'activity' && input.action === 'list') return { streams: snapshot.streams.filter(value => allowed.has(value.projectId)).map(({ id, projectId, activity, unread }) => ({ id, projectId, activity, unread })) };
  throw deny();
}
