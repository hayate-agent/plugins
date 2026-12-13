import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const sourceRevision = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
export const releaseLines = value => Array.isArray(value) && value.length > 0 && value.length <= 8 && value.every(line => typeof line === 'string' && line.length <= 220 && line.trim() && !/[\x00-\x1f\x7f]/.test(line)) ? value : undefined;

async function text(name, limit) {
  const file = await open(new URL(name, import.meta.url), constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > limit) throw Error('Invalid release metadata');
    const { buffer, bytesRead } = await file.read(Buffer.alloc(limit + 1), 0, limit + 1, 0);
    if (bytesRead > limit) throw Error('Invalid release metadata');
    return buffer.toString('utf8', 0, bytesRead);
  } finally { await file.close(); }
}

/** Read only metadata shipped with this executing bundle. No Git, remote API or mutable desired config. */
export async function activeDashboardPlugins() {
  try {
    const revision = (await text('./plugin-source-revision.txt', 128)).trim();
    if (!sourceRevision(revision)) return undefined;
    const active = { component: 'plugins-gateway', revision };
    try {
      const built = JSON.parse(await text('./plugin-runtime-build.json', 8192));
      if (built.schema === 1 && built.revision === revision && typeof built.variant === 'string' && /^[a-f0-9]{64}$/.test(built.variant)) active.variant = built.variant;
    } catch { /* Standard archive builds do not need a variant receipt. */ }
    try {
      const notes = JSON.parse(await text('./plugin-release-notes.json', 8192));
      if (notes.schema === 1 && notes.component === 'plugins' && notes.revision === revision && notes.variant === active.variant) {
        const lines = releaseLines(notes.notes);
        if (lines) active.notes = lines;
        if (lines && sourceRevision(notes.fromRevision)) active.fromRevision = notes.fromRevision;
      }
    } catch { /* Older source has a revision but no matching notes. */ }
    return active;
  } catch { return undefined; }
}
