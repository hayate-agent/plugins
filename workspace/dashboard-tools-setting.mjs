/** Which MCP tools a Hayate agent offers to generated dashboards. ON for every agent by default ("all": reads run freely,
 * writes need the operator's confirmation in the browser while the dashboard server is in strict mode, its default).
 * workspace.json `dashboardTools` can only narrow it: "read" (only tools the MCP server declares read-only) or "off". */
export function dashboardToolsSetting(config, mcpTools) {
  const value = config?.dashboardTools;
  if (value !== undefined && !['off', 'read', 'all'].includes(value)) throw Error('workspace.json dashboardTools must be "off", "read" or "all"');
  const mode = value ?? 'all';
  const host = mcpTools && mode !== 'off' ? mcpTools : undefined;
  return { host, mode: host ? mode : 'off', explicit: value !== undefined };
}
