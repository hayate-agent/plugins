import { open, constants } from 'node:fs/promises';
import { randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { Store } from '../shared/store.mjs';
import { browserAccount, validUsername } from './browser-sign-in.mjs';

const derive = promisify(scrypt);

export const MIN_BROWSER_PASSWORD_LENGTH = 8;
export const MAX_BROWSER_PASSWORD_BYTES = 1024;
export const BROWSER_ACCOUNT_INPUT_ERROR = `Enter a valid username and a password of at least ${MIN_BROWSER_PASSWORD_LENGTH} characters (maximum ${MAX_BROWSER_PASSWORD_BYTES} bytes).`;
export const validBrowserPassword = password => typeof password === 'string'
  && password.length >= MIN_BROWSER_PASSWORD_LENGTH && Buffer.byteLength(password) <= MAX_BROWSER_PASSWORD_BYTES;

export async function loadBrowserAccounts(file, config) {
  const id = config?.oauth?.bundled?.interactive?.accountId;
  if (id === undefined) return undefined;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9._-]{1,128}$/.test(id)) throw Error('Invalid managed browser account');
  const accounts = new BrowserAccountStore(file, id);
  await accounts.load();
  return accounts;
}

/** Internal owner capability, not a public MCP tool or route. Callers must
 * authenticate the gateway owner before passing credentials to set(). */
export class BrowserAccountStore {
  #store; #id; #account = null; #busy = false;
  constructor(file, id) { this.#store = new Store(file, { version: 1, account: null }); this.#id = id; }
  async load() {
    const handle = await open(this.#store.file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!handle) return;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || stat.mode & 0o077 || stat.size > 4096) {
        throw Error('Browser account must be an owner-only regular file');
      }
      const data = JSON.parse(await handle.readFile('utf8'));
      if (data.version !== 1 || data.account?.id !== this.#id || typeof data.account?.revision !== 'string'
        || !/^[a-f0-9-]{36}$/.test(data.account.revision)) throw Error('Invalid saved browser account');
      this.#account = { ...browserAccount(data.account), revision: data.account.revision };
    } finally { await handle.close(); }
  }
  current() { return this.#account; }
  status() { return { configured: this.#account !== null, username: this.#account?.username ?? null }; }
  async set(username, password) {
    if (!validUsername(username) || !validBrowserPassword(password)) {
      throw Error(BROWSER_ACCOUNT_INPUT_ERROR);
    }
    if (this.#busy) throw Error('An account update is in progress');
    this.#busy = true;
    try {
      const salt = randomBytes(16), hash = await derive(password, salt, 32);
      const saved = { id: this.#id, username, salt: salt.toString('hex'), hash: hash.toString('hex'), revision: randomUUID() };
      await this.#store.change(data => { data.account = saved; });
      this.#account = { ...browserAccount(saved), revision: saved.revision };
      return this.status();
    } finally { this.#busy = false; }
  }
}
