import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiReviewer } from './pi-reviewer.mjs';

const payload = root => ({ snapshot: { root, entries: [] }, target: { commits: [] },
  fingerprint: 'fp', tree: 'tree', commits: [], worktree: { staged: Buffer.from('stage'),
    unstaged: Buffer.alloc(0), untracked: [] }, preparedEvidence: Buffer.from('prepared') });
const script = `import {writeFileSync} from 'node:fs';
let s=''; for await (const c of process.stdin) s+=c;
const m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/);
if (!m) process.exit(2);
const r=JSON.parse(m[1]); const mode=process.env.TEST_REVIEW_MODE;
if (mode==='model' && !process.argv.some((arg, i) => arg === '--model' && process.argv[i + 1] === 'provider/example')) process.exit(3);
if (mode==='hang') await new Promise(() => setInterval(() => {}, 1000));
if (mode==='wrong') r.token='wrong';
if (mode==='blocked') r.state='BLOCKED';
if (mode!=='missing') writeFileSync(m[2], JSON.stringify(r));
if (mode==='badexit') process.exit(1);
if (mode!=='noevent') console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:mode==='error'?'error':'stop'}}));
`;

test('requires a clean completed child and matching PASS receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-review-test-'));
  const previous = process.env.TEST_REVIEW_MODE;
  try {
    const fake = join(dir, 'fake.mjs'); await writeFile(fake, script);
    const reviewer = createPiReviewer({ command: process.execPath, spawnArgs: [fake], timeoutMs: 2000 });
    delete process.env.TEST_REVIEW_MODE;
    await assert.rejects(reviewer(payload('relative/repository')), /Invalid review root/);
    // The native temporary path is a drive/UNC absolute path on Windows.
    assert.deepEqual(await reviewer(payload(dir)), { status: 'passed', findings: [], reviewedFingerprint: 'fp' });
    process.env.TEST_REVIEW_MODE = 'model';
    const selectedModelReviewer = createPiReviewer({ command: process.execPath, spawnArgs: [fake], model: 'provider/example', timeoutMs: 2000 });
    assert.equal((await selectedModelReviewer(payload(dir))).reviewedFingerprint, 'fp');
    await assert.rejects(reviewer(payload(dir)), /review/i);
    for (const mode of ['wrong', 'blocked', 'missing', 'badexit', 'noevent', 'error']) {
      process.env.TEST_REVIEW_MODE = mode;
      await assert.rejects(reviewer(payload(dir)), /review/i, mode);
    }
    const cancelled = new AbortController(); cancelled.abort();
    await assert.rejects(reviewer(payload(dir), cancelled.signal), /aborted/);
    process.env.TEST_REVIEW_MODE = 'hang';
    const shortReviewer = createPiReviewer({ command: process.execPath, spawnArgs: [fake], timeoutMs: 200 });
    await assert.rejects(shortReviewer(payload(dir)), /timed out/);
    const running = new AbortController();
    const result = reviewer(payload(dir), running.signal);
    const timer = setTimeout(() => running.abort(), 200);
    try { await assert.rejects(result, /aborted/); } finally { clearTimeout(timer); }
  } finally {
    if (previous === undefined) delete process.env.TEST_REVIEW_MODE; else process.env.TEST_REVIEW_MODE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
