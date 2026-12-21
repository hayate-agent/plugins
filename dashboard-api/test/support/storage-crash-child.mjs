// Child process for the crash tests: commits one change set, then starts a
// second one and announces IN-TRANSACTION from inside the transaction (after
// all writes, before COMMIT). The parent kills it with SIGKILL at that moment.
// argv: <sqlite|postgres> <file|schema>   (postgres URL via WORKSPACE_STORAGE_CHILD_URL)
const [provider, target] = process.argv.slice(2);
const hooks = { beforeCommit: async ({ changeSet }) => { if (changeSet.id === 'second') { process.stdout.write('IN-TRANSACTION\n'); await new Promise(() => {}); } } };
let storage;
if (provider === 'sqlite') storage = (await import('../../workspace-storage/sqlite.mjs')).createSqliteWorkspaceStorage({ path: target }, { hooks });
else storage = (await import('../../workspace-storage/postgres.mjs')).createPostgresWorkspaceStorage(
  { connectionStringEnv: 'WORKSPACE_STORAGE_CHILD_URL', pool: { min: 0, max: 2 }, schema: target }, { hooks });
await storage.initialize();
const message = (id, n) => ({ type: 'message.upsert', message: { id, chatId: 'c1', role: 'user', content: id, createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString() } });
await storage.applyChanges('a1', { id: 'first', operations: [message('m1', 1)] }, { epoch: 'e1', seq: 1, positions: {} });
await storage.applyChanges('a1', { id: 'second', operations: [message('m2', 2), { type: 'message.delete', chatId: 'c1', id: 'm1' }] }, { epoch: 'e1', seq: 2, positions: {} });
