/** Explicit operator configuration binds host session keys to hub principals.
 * Neither the model nor a session-name prefix can select a principal. */
export function hubModelTool(hub, principals) {
  if (!principals || typeof principals !== 'object' || Array.isArray(principals) ||
      Object.entries(principals).some(([session, owner]) => !session || typeof owner !== 'string' || !owner.trim())) {
    throw Error('agent-hub modelToolPrincipals must map exact session keys to principals');
  }
  const bindings = new Map(Object.entries(principals));
  return {
    name: 'plugin_agent_hub',
    description: 'List registered participants or request an existing participant capability. Uses the configured principal for this exact host session. Never retry an interrupted request automatically: its outcome may be unknown. Read the participant state before deciding how to continue.',
    parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
      action: { type: 'string', enum: ['list', 'request'] },
      agentId: { type: 'string' }, capability: { type: 'string' },
      input: { type: 'object' },
    } },
    async execute(input, { sessionKey, signal } = {}) {
      const owner = bindings.get(sessionKey);
      if (!owner) throw Error('Agent hub is not enabled for this session');
      signal?.throwIfAborted();
      if (input.action === 'list') return JSON.stringify({ agents: hub.list(owner) });
      if (input.action !== 'request' || typeof input.agentId !== 'string' || !input.agentId ||
          typeof input.capability !== 'string' || !input.capability || !input.input ||
          typeof input.input !== 'object' || Array.isArray(input.input)) throw Error('Invalid participant request');
      try {
        return JSON.stringify(await hub.request(owner, input.agentId, input.capability, input.input, signal));
      } catch {
        // Adapters can include authentication material in transport diagnostics.
        throw Error('Participant request failed or was interrupted; outcome may be unknown. Reconcile participant state before retrying.');
      }
    },
  };
}
