import { open, constants } from 'node:fs/promises';
import path from 'node:path';
import { Identity } from './service.mjs';
import { Store } from '../shared/store.mjs';

export const SESSION_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

export default {
  apiVersion: 1, updateAdmission: 'foreground-owned',
  async activate(api) {
    if (!api.foregroundWork) throw Error('Identity requires foreground-work admission');
    const file = await open(path.join(api.home, 'identity.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    let config;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077) throw Error('Identity config must be a private operator-owned regular file');
      config = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
    const accountFile = path.join(api.home, 'identity/account.json');
    try {
      const file = await open(accountFile, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077) throw Error('Account config must be a private operator-owned regular file');
      } finally { await file.close(); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    // The OpenID Connect provider is operator configuration (identity.json), never account state:
    // editing identity.json takes effect on restart even after the password account was changed.
    const { oidc, ...passwordConfig } = config;
    const store = new Store(accountFile, { version: 1, account: passwordConfig }); await store.load();
    // SSO only (identity.json has oidc and no password): a password account persisted earlier is disabled and
    // its sessions revoked. Re-adding a password to identity.json starts from that bootstrap account again.
    const ssoOnly = !!oidc && passwordConfig.password === undefined;
    // Only the switch revokes: sessions created by SSO afterwards survive restarts as usual.
    if (ssoOnly && store.read().account.password !== undefined) await store.change(data => { data.account = {}; data.sessions = []; });
    // Back from SSO only to a password: the bootstrap account of identity.json becomes the account again.
    if (!ssoOnly && store.read().account.password === undefined) await store.change(data => { data.account = passwordConfig; data.sessions = []; });
    const { oidc: _stale, ...account } = ssoOnly ? {} : store.read().account; void _stale;
    // `openbao:` client secrets resolve through the openbao plugin's renewing session, looked up per use.
    const secrets = { secret: ref => { const entry = api.services?.get('openbao'); if (entry?.version !== 1) throw Error('openbao plugin required for openbao: secrets'); return entry.implementation.secret(ref); } };
    const identity = new Identity({ ...account, oidc, secrets, sessions: store.read().sessions ?? [],
      persist: next => store.change(data => { data.account = next; data.sessions = []; }),
      persistSessions: (sessions, current) => store.change(data => {
        if (data.account.username !== current.username || data.account.password?.hash !== current.password?.hash) throw Error('Account changed; sign in again');
        data.sessions = sessions;
      }),
    });
    // Cleanup is maintenance, not a condition for serving existing valid sessions.
    const prune = async () => {
      try { await identity.pruneExpiredSessions(); }
      catch { /* Retry at the next interval; authentication independently rejects expired tokens. */ }
    };
    await prune();
    const pending = new Set();
    const owned = work => {
      const operation = api.foregroundWork(work); pending.add(operation);
      void operation.then(() => pending.delete(operation), () => pending.delete(operation)); return operation;
    };
    const service = Object.freeze({
      login: (...args) => owned(() => identity.login(...args)),
      account: (...args) => identity.account(...args),
      changeCredentials: (...args) => owned(() => identity.changeCredentials(...args)),
      authenticate: (...args) => identity.authenticate(...args),
      beginPairing: (...args) => identity.beginPairing(...args),
      redeemPairing: (...args) => owned(() => identity.redeemPairing(...args)),
      devices: (...args) => identity.devices(...args),
      revokeDevice: (...args) => owned(() => identity.revokeDevice(...args)),
      renew: (...args) => owned(() => identity.renew(...args)),
      revoke: (...args) => owned(() => identity.revoke(...args)),
      methods: () => identity.methods(),
      oidcStart: (...args) => owned(() => identity.oidcStart(...args)),
      oidcComplete: (...args) => owned(() => identity.oidcComplete(...args)),
      nativeOidc: () => identity.nativeOidc(),
      nativeExchange: (...args) => owned(() => identity.nativeExchange(...args)),
    });
    let pruning = false;
    api.onStop(async () => { clearInterval(timer); identity.stop(); await Promise.allSettled([...pending]); await store.stop(); });
    const timer = setInterval(async () => {
      if (pruning) return;
      pruning = true;
      try { await owned(prune); }
      catch { /* Host admission can refuse during an update or shutdown. */ }
      finally { pruning = false; }
    }, SESSION_PRUNE_INTERVAL_MS);
    timer.unref();
    api.registerService('identity', 1, service);
  },
};
