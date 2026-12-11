import { randomBytes } from 'node:crypto';
import { mkdir, open, rename, rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readPrivateJson } from '../mcp-gateway/index.mjs';

const clientIdPattern = /^[a-zA-Z0-9._-]{1,128}$/;
const revisionPattern = /^[a-f0-9]{32}$/;
const machineTools = new Set(['hermes_submit', 'hermes_get', 'hermes_list', 'hermes_stop']);
const validTools = tools => Array.isArray(tools) && tools.length > 0 && new Set(tools).size === tools.length &&
  tools.every(tool => machineTools.has(tool));
const validGrant = grant => typeof grant?.clientId === 'string' && clientIdPattern.test(grant.clientId) &&
  typeof grant.revision === 'string' && revisionPattern.test(grant.revision) && validTools(grant.tools);
const grantsFile = dir => path.join(dir, 'machine-grants.json');

async function readPolicy(dir) {
  const policy = await readPrivateJson(grantsFile(dir));
  if (policy?.version !== 1 || !Array.isArray(policy.grants)) throw Error('Invalid machine-grants.json policy');
  return policy;
}

// Read fresh each time. A malformed policy or invalid/duplicated client grant is not usable.
export async function readMachineGrant(dir, id) {
  try {
    const { grants } = await readPolicy(dir);
    const matches = grants.filter(grant => grant?.clientId === id);
    return matches.length === 1 && validGrant(matches[0]) ? matches[0] : null;
  } catch { return null; }
}

export async function updateMachineGrant(dir, action, id, tools = []) {
  if (typeof id !== 'string' || !clientIdPattern.test(id) ||
      !(action === 'set' ? validTools(tools) : action === 'revoke' && tools.length === 0)) {
    throw Error('Invalid action, client ID or tool list');
  }
  const file = grantsFile(dir), lock = `${file}.lock`;
  // Serialize all CLI writers. An interrupted writer may leave the lock for operator reconciliation.
  try { await mkdir(lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') throw Error('Machine grant policy is locked; check for an active or interrupted writer');
    throw error;
  }
  try {
    const policy = await readPolicy(dir).catch(error => {
      if (error.code === 'ENOENT') return { version: 1, grants: [] };
      throw error;
    });
    if (!policy.grants.every(validGrant) || new Set(policy.grants.map(grant => grant.clientId)).size !== policy.grants.length) {
      throw Error('Invalid or duplicate machine grant; policy left unchanged');
    }
    const next = policy.grants.filter(grant => grant.clientId !== id);
    if (action === 'revoke' && next.length === policy.grants.length) return false;
    if (action === 'set') next.push({ clientId: id, revision: randomBytes(16).toString('hex'), tools });
    const pending = path.join(lock, 'policy.new');
    try {
      const handle = await open(pending, 'wx', 0o600);
      try {
        await handle.writeFile(`${JSON.stringify({ version: 1, grants: next }, null, 2)}\n`, 'utf8');
        await handle.sync();
      } finally { await handle.close(); }
      await rename(pending, file);
    } finally { await rm(pending, { force: true }); }
    return true;
  } finally { await rmdir(lock); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, action, id, ...tools] = process.argv.slice(2);
  try {
    if (!dir || !path.isAbsolute(dir)) throw Error('Usage: node machine-grants.mjs <absolute-config-dir> set <client-id> <tool> ... | revoke <client-id>');
    const changed = await updateMachineGrant(dir, action, id, tools);
    console.log(changed ? 'Machine grant policy updated.' : 'No grant to revoke.');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
