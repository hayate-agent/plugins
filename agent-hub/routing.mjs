// Values are closed role names, never URLs, credentials, instructions or tool grants.
const choices = {
  strategy: ['adaptive', 'full'],
  simple: ['none', 'medium', 'dispatcher'],
  medium: ['medium', 'dispatcher'],
  simpleValidator: ['medium', 'validator'],
  classifier: ['openjev-latest', 'vllm-sr/d3-mini', 'Cloudflare/clef'],
  simpleWorker: ['simple', 'medium', 'high'],
  mediumWorker: ['medium', 'high'],
};
const fail = (status, message) => Object.assign(Error(message), { status });
export function routingView(data, owner) {
  if (owner !== 'operator') throw fail(403, 'Operator required');
  const agents = data.agents.filter(a => a.owner === owner && !a.authorizationRevoked && a.adapter === 'hayate-wss');
  return { revision: data.routing?.revision ?? 0, defaults: data.routing?.defaults ?? {}, agents: Object.fromEntries(agents.map(a => [a.id, data.routing?.agents?.[a.id] ?? {}])) };
}
export function changeRouting(data, owner, input) {
  const current = routingView(data, owner);
  if (!input || input.revision !== current.revision) throw fail(409, 'Reload routing settings before saving');
  const { agent, values } = input;
  if (agent !== null && (typeof agent !== 'string' || !Object.hasOwn(current.agents, agent))) throw fail(404, 'Unknown agent');
  if (!values || typeof values !== 'object' || Array.isArray(values) || Object.entries(values).some(([k,v]) => !Object.hasOwn(choices,k) || !choices[k].includes(v))) throw fail(400,'Invalid routing option');
  if (agent === null) current.defaults = structuredClone(values);
  else current.agents[agent] = structuredClone(values);
  current.revision++;
  data.routing = current;
  return current;
}
export function routingInput(data, owner, agent, capability, input) {
  if (capability !== 'messages' || input?.action !== 'send') return input;
  const { routing: ignored, ...clean } = input;
  if (owner !== 'operator' || agent.adapter !== 'hayate-wss') return clean;
  const defaults = data.routing?.defaults ?? {}, overrides = data.routing?.agents?.[agent.id] ?? {};
  const values = { ...defaults, ...overrides };
  if (Object.keys(values).length) clean.routing = values;
  return clean;
}
