/**
 * Provider registry and factory. The workspace backend obtains its storage
 * only through `createWorkspaceStorage(config)`; it never imports an adapter
 * or a driver. Adapters are loaded lazily, so a provider's driver is required
 * only when that provider is configured.
 *
 * There is NO fallback: if the configured provider is unknown, missing or
 * cannot initialize (e.g. PostgreSQL unreachable), creation fails with a typed
 * error. In particular nothing ever silently switches to SQLite or memory.
 */
import { WorkspaceStorageError, assertWorkspaceStorage } from './contract.mjs';
import { parseStorageConfig } from './config.mjs';

/** provider -> async (providerOptions, context) => WorkspaceStorage */
const builtins = new Map([
  ['memory', async (_options, context) => (await import('./memory.mjs')).createMemoryWorkspaceStorage(context)],
  ['sqlite', async (options, context) => (await importAdapter('sqlite', './sqlite.mjs')).createSqliteWorkspaceStorage(options, context)],
  ['postgres', async (options, context) => (await importAdapter('postgres', './postgres.mjs')).createPostgresWorkspaceStorage(options, context)],
]);

async function importAdapter(provider, specifier) {
  try { return await import(specifier); }
  catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error.message).includes(specifier.slice(2)))
      throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `workspace storage provider "${provider}" is not installed`, { provider });
    throw error;
  }
}

export function createProviderRegistry(extra = {}) {
  const providers = new Map(builtins);
  for (const [name, create] of Object.entries(extra)) providers.set(name, create);
  return {
    has: name => providers.has(name),
    names: () => [...providers.keys()].sort(),
    /** Adds a provider without touching workspace logic (e.g. MariaDB). */
    register(name, create) {
      if (typeof create !== 'function') throw new TypeError('provider factory must be a function');
      providers.set(name, create);
    },
    get: name => providers.get(name),
  };
}
export const defaultRegistry = createProviderRegistry();

/**
 * Creates and initializes the configured storage.
 * @param {object|undefined} storageSection  raw `storage:` configuration
 * @param {{ registry?: ReturnType<typeof createProviderRegistry>, baseDir?: string, env?: object, context?: object }} options
 */
export async function createWorkspaceStorage(storageSection, { registry = defaultRegistry, baseDir, env = process.env, context = {} } = {}) {
  const config = parseStorageConfig(storageSection, { baseDir, env });
  const create = registry.get(config.provider);
  if (!create) throw new WorkspaceStorageError('PROVIDER_UNKNOWN', `unknown workspace storage provider "${config.provider}"`, { provider: config.provider, available: registry.names() });
  const storage = assertWorkspaceStorage(await create(config[config.provider], { ...context, env }), config.provider);
  try { await storage.initialize(); }
  catch (error) {
    await storage.close().catch(() => {});
    if (error instanceof WorkspaceStorageError) throw error;
    throw new WorkspaceStorageError('PROVIDER_UNAVAILABLE', `workspace storage provider "${config.provider}" failed to initialize: ${error?.message ?? error}`, { provider: config.provider, cause: error?.code });
  }
  return storage;
}
