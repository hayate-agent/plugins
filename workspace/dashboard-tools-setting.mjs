/** Which MCP tools a Hayate agent offers to generated dashboards. ON for every agent by default ("all": reads run freely,
 * every tool runs at once when a dashboard calls it: there is no confirmation step and no mode in the browser).
 * workspace.json `dashboardTools` can only narrow it: "read" (only tools the MCP server declares read-only) or "off". */
export function dashboardToolsSetting(config, mcpTools) {
  const value = config?.dashboardTools;
  if (value !== undefined && !['off', 'read', 'all'].includes(value)) throw Error('workspace.json dashboardTools must be "off", "read" or "all"');
  const mode = value ?? 'all';
  const host = mcpTools && mode !== 'off' ? mcpTools : undefined;
  return { host, mode: host ? mode : 'off', explicit: value !== undefined };
}
