import { realpath, stat, readdir, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);
const fail = (status, message) => Object.assign(new Error(message), { status });
const inside = (base, candidate) => { const relative = path.relative(base, candidate); return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative)); };

/** Server-side picker; roots are operator configuration, not arbitrary HTTP paths. */
export class Files {
  #roots = [];
  constructor(roots) { this.configured = Array.isArray(roots) ? [...roots] : roots; }
  async start() {
    if (!Array.isArray(this.configured) || !this.configured.length || this.configured.some(p => typeof p !== 'string' || !path.isAbsolute(p))) throw Error('Configure absolute workspace roots');
    const roots = [...new Set(await Promise.all(this.configured.map(p => realpath(p))))];
    for (const p of roots) if (!(await stat(p)).isDirectory()) throw Error('Workspace root is not a directory');
    this.#roots = roots;
  }
  roots() { return [...this.#roots]; }
  async resolve(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value)) throw fail(400, 'Absolute server directory required');
    let candidate;
    try { candidate = await realpath(value); }
    catch (error) { throw error?.code === 'ENOENT' || error?.code === 'ENOTDIR' ? fail(404, 'Directory not found') : error; }
    if (!this.#roots.some(root => inside(root, candidate))) throw fail(403, 'Directory is outside operator-configured workspace roots');
    if (!(await stat(candidate)).isDirectory()) throw fail(400, 'Directory required');
    return candidate;
  }
  async browse(value) {
    const directory = await this.resolve(value);
    const entries = [];
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try { const resolved = await this.resolve(path.join(directory, entry.name)); entries.push({ name: entry.name, path: resolved }); }
      catch { /* no escape through links, stale or unreadable entries */ }
    }
    return { directory, parent: this.#roots.includes(directory) ? null : path.dirname(directory), entries: entries.sort((a, b) => a.name.localeCompare(b.name)) };
  }
  /** A new folder: ONE plain name inside a folder that is inside the roots. Never a path, never a hidden name, never recursive. */
  async makeDirectory(parentValue, name) {
    if (typeof name !== 'string' || name !== name.trim() || !name.length || name.length > 128 || /[\\/\u0000-\u001f\u007f]/.test(name) || name.startsWith('.')) throw fail(400, 'invalid-name');
    const parent = await this.resolve(parentValue);
    try { await mkdir(path.join(parent, name)); }
    catch (error) { throw fail(error?.code === 'EEXIST' ? 409 : error?.code === 'EACCES' || error?.code === 'EPERM' ? 403 : 400, error?.code === 'EEXIST' ? 'exists' : error?.code === 'EACCES' || error?.code === 'EPERM' ? 'not-allowed' : 'invalid-name'); }
    return { directory: await this.resolve(path.join(parent, name)), parent };
  }
  async repository(value) {
    const cwd = await this.resolve(value);
    const { stdout } = await exec('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: 10000, maxBuffer: 128000 });
    const root = await this.resolve(stdout.trim());
    let origin;
    try {
      origin = (await exec('git', ['-C', root, 'remote', 'get-url', 'origin'], { timeout: 10000, maxBuffer: 128000 })).stdout.trim();
      // Never project credentials accidentally embedded in a configured remote URL.
      if (origin.includes('://')) { const url = new URL(origin); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; origin = url.href; }
    } catch { origin = undefined; }
    return { directory: root, origin };
  }
}
