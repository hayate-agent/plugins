import { runOperation } from './pr-operations.mjs';

// Existing PRs must be explicitly identified. Creation is never retried after
// an ambiguous response: a later invocation must first reconcile forge state.
export function createForgeAdapters(run = runOperation) {
  const target = input => ({ provider: input.provider, repo: input.repo, login: input.login, expectedHost: input.expectedHost });
  return {
    async findOrCreate(input, { signal } = {}) {
      if (input.number !== undefined) {
        if (!Number.isSafeInteger(input.number) || input.number < 1) throw Error('Invalid PR number');
        return { number: input.number, existing: true };
      }
      const output = await run({ ...target(input), operation: 'create', title: input.title, body: input.body, head: input.push.branch, base: input.base }, { signal });
      // Both CLIs normally return a PR URL; do not guess from other numbers.
      const urls = String(output).match(/https?:\/\/[^\s<>"']+\/(?:pull|pulls)\/\d+\/?/g) || [];
      if (urls.length !== 1) throw Error('PR created or creation uncertain; reconcile its number before retrying');
      const url = urls[0]; const number = Number(url.match(/\/(\d+)\/?$/)[1]);
      if (!Number.isSafeInteger(number) || number < 1) throw Error('Invalid PR number in forge response');
      return { number, url, existing: false };
    },
    async verifyMerged(input, { signal } = {}) {
      const raw = await run({ ...target(input), operation: 'inspect', number: input.number }, { signal });
      let pr;
      try { pr = JSON.parse(raw); } catch { throw Error('Cannot parse merged PR inspection'); }
      if (Array.isArray(pr)) {
        if (pr.length !== 1) throw Error('Ambiguous PR inspection');
        [pr] = pr;
      }
      const number = pr?.number ?? pr?.index;
      const head = input.provider === 'github' ? pr?.headRefOid : pr?.head?.sha;
      const merged = input.provider === 'github' ? pr?.state === 'MERGED' : pr?.merged === true;
      if (number !== input.number || !merged || typeof head !== 'string' || head.toLowerCase() !== input.head.toLowerCase()) throw Error('Forge did not confirm the intended merged PR and head');
      return { merged: true, number, head: input.head, url: pr.url ?? pr.html_url };
    },
  };
}
