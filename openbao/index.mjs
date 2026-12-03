import { open, constants } from 'node:fs/promises';
import path from 'node:path';
import { OpenBaoSession, parseSecretRef } from '../shared/openbao.mjs';
export { OpenBaoSession, parseSecretRef };

/**
 * Registers the `openbao` service: `secret("openbao:<mount>/<path>#<field>")` resolves a secret
 * through a short-lived OpenBao token that this plugin obtains (Kubernetes or AppRole login) and
 * renews before it expires. Configuration: `<home>/openbao.json` = { address, auth }.
 * No model tool or command exposes secret values.
 */
export default {
  apiVersion: 1, updateAdmission: 'foreground-owned',
  async activate(api) {
    const file = await open(path.join(api.home, 'openbao.json'), constants.O_RDONLY | constants.O_NOFOLLOW);
    let config;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw Error('openbao.json must be an operator-owned regular file, not group/world writable');
      config = JSON.parse(await file.readFile('utf8'));
    } finally { await file.close(); }
    const session = new OpenBaoSession({ ...config, log: message => console.error(`[openbao] ${message}`) });
    // Log in now so a broken configuration is visible at start; reads retry on demand.
    await session.token().catch(error => console.error(`[openbao] initial login failed: ${error.message}`));
    const service = Object.freeze({ secret: ref => session.secret(ref), status: () => session.status() });
    api.registerService('openbao', 1, service);
    api.onStop(() => session.stop());
  },
};
