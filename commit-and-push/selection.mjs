// A caller-provided manifest limits the files this workflow may stage. It does
// not establish ownership of a worktree or prove authorship of file contents.
export function selectOwnedChanges(entries, paths) {
  if (!Array.isArray(entries) || !Array.isArray(paths) || !paths.length) {
    throw new Error('An explicit nonempty path manifest is required');
  }
  const valid = p => typeof p === 'string' && p.length > 0 && !p.includes('\0') &&
    !p.startsWith('/') && p.split('/').every(part => part && part !== '.' && part !== '..');
  if (!paths.every(valid) || new Set(paths).size !== paths.length) throw new Error('Invalid path manifest');
  const allowed = new Set(paths);
  const selected = new Set();
  for (const entry of entries) {
    if (!entry || typeof entry.status !== 'string' || entry.status.length !== 2 ||
        !Array.isArray(entry.paths) || !entry.paths.length || !entry.paths.every(valid)) {
      throw new Error('Invalid change entry');
    }
    if (entry.status.includes('U') || ['AA', 'DD'].includes(entry.status)) throw new Error('Unmerged changes are not supported');
    if (!entry.paths.every(p => allowed.has(p))) throw new Error('Change outside explicit path manifest');
    for (const p of entry.paths) selected.add(p);
  }
  if (!selected.size) throw new Error('No changes selected');
  for (const p of allowed) if (!selected.has(p)) throw new Error('Manifest includes unchanged path');
  return [...selected];
}
