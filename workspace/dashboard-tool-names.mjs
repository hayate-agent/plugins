/** The dashboard tool names an agent must copy exactly into `Query("<tool>")` / `Mutation("<tool>")`.
 * A tool whose server or tool name is not a plain word (e.g. a `-` in `mail-imap`) gets a stable `mcph_<hash>_…` name
 * on the dashboard, while the model's own tool list shows it as `mcp__mail_imap__…`. Copying the name from the tool
 * list then renders "tool not found". Only those differing names are listed, so the note stays empty and costs nothing
 * for agents whose names already match. Best effort and bounded: a slow or failing MCP server never delays a turn. */
export const NOTE_TIMEOUT_MS = 1500;
export const NOTE_TTL_MS = 60_000;
export const NOTE_MAX_TOOLS = 64;

export function dashboardToolNote(tools) {
  const hashed = (Array.isArray(tools) ? tools : [])
    .filter(tool => tool && typeof tool.name === 'string' && /^mcph_[A-Za-z0-9_]{1,120}$/.test(tool.name))
    .slice(0, NOTE_MAX_TOOLS);
  if (!hashed.length) return undefined;
  const lines = hashed.map(tool => `- ${tool.name} (${tool.kind === 'read' ? 'read' : 'write'})`);
  return ['These dashboard tools have a name that differs from your own tool list. In `Query`/`Mutation` use exactly these names (the readable end is <server>_<tool>):', ...lines].join('\n');
}

/** Cached `host.list()` for the note, filtered by the same mode the dashboard uses. */
export function createDashboardToolNotes({ timeoutMs = NOTE_TIMEOUT_MS, ttlMs = NOTE_TTL_MS, now = Date.now } = {}) {
  let cached, pending;
  return async function note(host, mode) {
    if (!host || typeof host.list !== 'function' || mode === 'off') return undefined;
    if (cached && cached.host === host && cached.mode === mode && now() - cached.at < ttlMs) return cached.text;
    pending ??= (async () => {
      let timer;
      try {
        const tools = await Promise.race([host.list(), new Promise((_, reject) => { timer = setTimeout(() => reject(Error('timeout')), timeoutMs); })]);
        const text = dashboardToolNote((tools ?? []).filter(tool => mode !== 'read' || tool?.kind === 'read'));
        cached = { host, mode, at: now(), text };
        return text;
      } catch { return cached?.host === host && cached.mode === mode ? cached.text : undefined; }
      finally { clearTimeout(timer); pending = undefined; }
    })();
    return pending;
  };
}
