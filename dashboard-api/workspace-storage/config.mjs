/**
 * Backend configuration for the WebUI workspace read model. Parses the
 * `storage:` section into a validated, provider-specific options object.
 * No database driver is loaded here; secrets are never copied into the parsed
 * config (PostgreSQL receives only the NAME of the environment variable and
 * resolves it at connect time).
 *
 *   storage:                      storage:
 *     provider: sqlite              provider: postgres
 *     sqlite:                       postgres:
 *       path: ./data/workspace.db     connectionStringEnv: HAYATE_DATABASE_URL
 *                                     pool: { min: 2, max: 10 }
 */
import path from 'node:path';
import { WorkspaceStorageError } from './contract.mjs';

export const DEFAULT_PROVIDER = 'sqlite';
export const DEFAULT_SQLITE_FILE = 'workspace.db';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PROVIDER = /^[a-z][a-z0-9-]{0,63}$/;
const bad = (message, details) => new WorkspaceStorageError('CONFIG_INVALID', message, details);

/**
 * @param {object|undefined} input   the `storage` section (missing = local SQLite default)
 * @param {{ baseDir?: string, env?: object }} context  baseDir resolves relative SQLite paths
 */
export function parseStorageConfig(input, { baseDir = process.cwd(), env = process.env } = {}) {
  if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) throw bad('storage must be an object');
  const section = input ?? {};
  const provider = section.provider ?? DEFAULT_PROVIDER;
  if (typeof provider !== 'string' || !PROVIDER.test(provider)) throw bad('storage.provider must be a lowercase provider name', { field: 'storage.provider' });
  const options = section[provider] ?? {};
  if (typeof options !== 'object' || options === null || Array.isArray(options)) throw bad(`storage.${provider} must be an object`, { field: `storage.${provider}` });
  switch (provider) {
    case 'memory': return { provider, memory: {} };
    case 'sqlite': {
      const file = options.path ?? path.join('data', DEFAULT_SQLITE_FILE);
      if (typeof file !== 'string' || !file || file.includes('\0')) throw bad('storage.sqlite.path must be a file path', { field: 'storage.sqlite.path' });
      return { provider, sqlite: { path: path.resolve(baseDir, file) } };
    }
    case 'postgres': {
      const name = options.connectionStringEnv ?? 'HAYATE_DATABASE_URL';
      if (typeof name !== 'string' || !ENV_NAME.test(name)) throw bad('storage.postgres.connectionStringEnv must be an environment variable name', { field: 'storage.postgres.connectionStringEnv' });
      if (options.connectionString !== undefined) throw bad('storage.postgres.connectionString is not supported; use connectionStringEnv', { field: 'storage.postgres.connectionString' });
      const pool = options.pool ?? {};
      const min = pool.min ?? 2, max = pool.max ?? 10;
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < 1 || min > max || max > 1000) throw bad('storage.postgres.pool needs 0 <= min <= max, 1 <= max <= 1000', { field: 'storage.postgres.pool' });
      const schema = options.schema ?? 'public';
      if (typeof schema !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw bad('storage.postgres.schema must be a lowercase identifier', { field: 'storage.postgres.schema' });
      // Presence is checked now so a misconfiguration fails at startup, not on first use.
      if (!env[name]) throw bad(`environment variable ${name} for storage.postgres is not set`, { field: 'storage.postgres.connectionStringEnv', env: name });
      return { provider, postgres: { connectionStringEnv: name, pool: { min, max }, schema } };
    }
    default:
      // Third-party providers receive their own section unchanged; the registry decides whether they exist.
      return { provider, [provider]: structuredClone(options) };
  }
}
