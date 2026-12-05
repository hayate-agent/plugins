import fs from 'node:fs';
import path from 'node:path';

// Only the tools explicitly exposed to the child are admitted. The guard also
// denies unknown tools rather than relying solely on the launcher's tool list.
export function guardChildTool(event, { root, receipt }) {
  const deny = reason => ({ block: true, reason });
  if (!event || !['read', 'ls', 'write'].includes(event.toolName)) return deny('Tool unavailable to review child');
  if (!root || !receipt || !event.input || typeof event.input !== 'object') return deny('Review child is not configured');
  const candidate = event.input.path;
  if (typeof candidate !== 'string' || !candidate) return deny('Explicit path required');
  if (event.toolName === 'write') {
    if (path.resolve(root, candidate) !== path.resolve(receipt)) return deny('Only the review receipt may be written');
    event.input.path = path.resolve(receipt);
    return;
  }
  try {
    const canonicalRoot = fs.realpathSync(root);
    const resolved = path.resolve(canonicalRoot, candidate);
    const lexical = path.relative(canonicalRoot, resolved);
    const forbidden = p => p.split(/[\\/]/).some(c => c.toLowerCase() === '.git');
    if (forbidden(candidate) || forbidden(lexical)) return deny('Repository control path unavailable');
    const canonical = fs.realpathSync(resolved);
    const relative = path.relative(canonicalRoot, canonical);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || forbidden(relative)) {
      return deny('Path outside review root or in repository control state');
    }
    event.input.path = canonical;
  } catch {
    return deny('Review path cannot be resolved');
  }
}

export default function childGuard(pi) {
  pi.on('tool_call', event => guardChildTool(event, {
    root: process.env.PI_WORKFLOW_CHILD_ROOT,
    receipt: process.env.PI_WORKFLOW_CHILD_RECEIPT,
  }));
}
