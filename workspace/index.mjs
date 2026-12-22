import { readFile } from 'node:fs/promises';
import { dashboardToolsSetting } from './dashboard-tools-setting.mjs';
import path from 'node:path';
import { teamsClassifier } from './teams-intake.mjs';
import { Workspace } from './service.mjs';
import { agentOsTasks } from './agentos-tasks.mjs';
export { Workspace };

/** Headless agent overlay. WebUI, TUI and messaging are consumers of the same service. */
export default {
  apiVersion: 1,
  updateAdmission: 'foreground-owned',
  async activate(api) {
    if (!api.services || !api.registerService || !api.executionContexts) throw Error('Workspace plugin requires the host service/execution-context capabilities');
    let config = {};
    try { config = JSON.parse(await readFile(path.join(api.home, 'workspace.json'), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (config.roots !== undefined && (!Array.isArray(config.roots) || config.roots.some(p => typeof p !== 'string' || !path.isAbsolute(p)))) throw Error('workspace.json roots must be absolute directories');
    const workspace = new Workspace({ home: api.home, cwd: api.cwd, agent: api.agent, roots: config.roots, executionContexts: api.executionContexts });
    // Uploads need the Core attachment channel and the optional pixel decoder.
    workspace.imageUploads = api.channelAttachments === 1;
    if (config.agentOsTasks === true) workspace.agentOsTasks = agentOsTasks({ url: process.env.AGENTOS_URL, credentialFile: process.env.AGENTOS_AGENT_CREDENTIAL_FILE });
    workspace.deliveryModes = api.channelDeliveryModes === 1;
    workspace.hostInputStatus = api.channelInputStatus === 1;
    workspace.hostFinalReplyIdentity = api.channelFinalReplyIdentity === 1;
    // Tools for generated dashboards (MCP servers of this agent); absent on a Core that does not offer them.
    // On for every agent by default; workspace.json "dashboardTools": "read" | "off" narrows it (see dashboard-tools-setting.mjs).
    const dashboard = dashboardToolsSetting(config, api.mcpTools);
    // The operator's orders of a chat (todos), read-only; absent on a Core that does not offer them.
    workspace.orders = api.orders;
    // The scheduled jobs (cron) of this chat and of the whole agent, read-only; absent on a Core that does not offer them.
    workspace.cron = api.cron;
    // The usable models with their reasoning levels, read-only (model picker); absent on a Core that does not offer them.
    workspace.hostModels = api.models;
    workspace.classifyTeams = teamsClassifier(api.home, api.models);
    workspace.hostSlashCommands = api.slashCommands;
    const lifecycle = api.services.get('agent-lifecycle');
    if (lifecycle?.version === 1 && typeof lifecycle.implementation.snapshot === 'function') workspace.lifecycle = () => lifecycle.implementation.snapshot();
    // Resolve lazily: plugin activation order must not decide whether the same
    // operator sees their configured repository catalog locally or over AgentLink.
    Object.defineProperty(workspace, 'gitCatalog', { get: () => api.services.get('git-catalog')?.implementation });
    Object.defineProperty(workspace, 'mcpGateway', { get: () => { const s = api.services.get('mcp-gateway'); return s?.version === 1 ? s.implementation : undefined; } });
    // Resolved lazily like the services above: the work-items plugin may activate after this one. Absent while it is missing or too old.
    Object.defineProperty(workspace, 'workItemsDue', { get: () => { const s = api.services.get('work-items'); return s?.version === 1 ? s.implementation?.dueSettings : undefined; } });
    Object.defineProperty(workspace, 'agentHub', { get: () => api.services.get('agent-hub')?.implementation });
    workspace.dashboardTools = dashboard.host; workspace.dashboardToolsMode = dashboard.mode; workspace.dashboardToolsExplicit = dashboard.explicit;
    workspace.mcpOAuth = api.mcpOAuth;
    // Operator agent settings (host-validated); version 1 = update idle wait.
    workspace.agentSettings = api.agentSettings?.version === 1 ? api.agentSettings : undefined;
    workspace.runtimeVersions = api.runtimeVersions?.version === 1 ? api.runtimeVersions.read : undefined;
    Object.defineProperty(workspace, 'externalMcpOrders', { get: () => {
      const service = api.services.get('mcp-gateway');
      return service?.version === 1 ? service.implementation : undefined;
    } });
    await workspace.open();
    api.onStop(() => workspace.stop());
    api.registerService('workspaces', 1, workspace);
    // In-process integration only, never a browser or AgentLink action.
    api.registerService('workspace-teams-review', 1, {
      prepare: workspace.prepareTeamsThread.bind(workspace),
      receive: workspace.receiveTeamsMessage.bind(workspace),
    });
    api.registerService('workspace-teams-task-status', 1, {
      choices: workspace.teamsTaskChoices.bind(workspace),
      accept: workspace.acceptTeamsTask.bind(workspace),
      report: workspace.reportTeamsTask.bind(workspace),
      reactionJobs: workspace.teamsReactionJobs.bind(workspace),
      reactionReceipt: workspace.teamsReactionReceipt.bind(workspace),
    });
    api.registerChannel(workspace.channel);
    api.registerCommand({ name: 'workspace', admin: true,
      help: 'Headless projects: list | browse <path> | project <JSON> | stream <JSON> | send <JSON> | read <id> | update <JSON> | convert <id>',
      async run(args) {
        const [operation, ...rest] = args.trim().split(/\s+/); const raw = rest.join(' ');
        // This command is protected by the host administrator check. Operator is
        // the local workspace domain principal, not an impersonated host admin.
        const principal = 'operator';
        if (!operation || operation === 'list') return JSON.stringify(workspace.snapshot(principal));
        if (operation === 'browse') return JSON.stringify(await workspace.files.browse(raw));
        if (operation === 'read') return JSON.stringify(workspace.stream(principal, raw));
        if (operation === 'convert') return JSON.stringify(await workspace.convert(principal, raw));
        const input = JSON.parse(raw);
        if (operation === 'project') return JSON.stringify(await workspace.createProject(principal, input));
        if (operation === 'stream') return JSON.stringify(await workspace.createStream(principal, input));
        if (operation === 'send') return JSON.stringify(await workspace.submit(principal, input.streamId, { id: input.id, text: input.text }));
        if (operation === 'update') { await workspace.update(principal, input.kind, input.id, input.patch); return 'Workspace saved'; }
        throw Error('Unknown workspace operation');
      },
    });
    api.registerPanel({ name: 'workspace', render() {
      const value = workspace.snapshot('operator');
      const projects = value.projects.filter(p => !p.deleted && !p.archived);
      const streams = value.streams.filter(s => !s.deleted && !s.archived);
      return [`Projects ${projects.length} · Streams ${streams.length} · Unread ${streams.filter(s => s.unread).length}`];
    } });
  },
};
