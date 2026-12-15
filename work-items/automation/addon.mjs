import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { automation } from './engine.mjs';
import { feed, forgejo } from './providers.mjs';

export async function activate({ directory, board, config, providers }) {
  const { bindings, secretDirectory } = JSON.parse(await readFile(config, 'utf8'));
  async function secret(ref) {
    if (typeof ref !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(ref))
      throw Error('Invalid secret reference');
    const value = (await readFile(join(secretDirectory, ref), 'utf8')).trim();
    if (!value) throw Error('Missing credential');
    return value;
  }
  async function request(b, credential, path, body) {
    const target = new URL((b.provider === 'forgejo' ? '/api/v1/' : '/') + path, b.origin);
    if (target.origin !== b.origin || target.protocol !== 'https:' || target.username || target.password)
      throw Error('Invalid destination');
    const headers = {
      'User-Agent': 'Hayate-Agent/1.0',
      'Content-Type': 'application/json',
      Authorization: (b.provider === 'forgejo' ? 'token ' : 'Bearer ') + (await secret(credential)),
    };
    const res = await fetch(target, {
      method: body ? 'POST' : 'GET',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw Error('Provider request failed');
    if (body) return true;
    let size = 0;
    const chunks = [];
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) throw Error('Provider response too large');
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  const io = { secret, request };
  if (
    !Array.isArray(bindings) ||
    bindings.length > 100 ||
    new Set(bindings.map((b) => b.webhook)).size !== bindings.length
  )
    throw Error('Unique webhook credentials required');
  const engine = automation({
    database: join(directory, 'project-automation.sqlite'),
    bindings,
    board,
    providers:
      providers ??
      new Map([
        ['forgejo', forgejo(io)],
        ['feed', feed(io)],
      ]),
  });
  engine.start();
  return { version: 1, settings: engine.settings, webhook: engine.webhook, stop: engine.stop };
}
