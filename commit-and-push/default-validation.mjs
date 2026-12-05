import { readFile } from 'node:fs/promises';
import path from 'node:path';

// Discover, but never execute, a repository-declared npm test script. Absence
// is not success; the caller must report an empty plan as checks unavailable.
export async function discoverValidationCommands(root, { read = readFile } = {}) {
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('Absolute repository root required');
  let raw;
  try { raw = await read(path.join(root, 'package.json'), 'utf8'); }
  catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw new Error('Unable to inspect repository validation configuration');
  }
  let manifest;
  try { manifest = JSON.parse(raw); } catch { throw new Error('Invalid repository package.json'); }
  const script = manifest?.scripts?.test;
  if (script === undefined) return [];
  if (typeof script !== 'string' || !script.trim()) throw new Error('Invalid npm test script');
  return [{ file: 'npm', args: ['test'], timeoutMs: 600_000 }];
}
