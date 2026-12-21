// Public entry point of the WebUI workspace read-model storage. Workspace
// logic imports from here only; adapters and drivers stay behind the factory.
export { CONTRACT_VERSION, STORAGE_METHODS, OPERATION_TYPES, LIMITS, WorkspaceStorageError, assertWorkspaceStorage } from './contract.mjs';
export { parseStorageConfig, DEFAULT_PROVIDER } from './config.mjs';
export { createWorkspaceStorage, createProviderRegistry, defaultRegistry } from './factory.mjs';
export { createWorkspaceSync, changeSetId } from './sync.mjs';
