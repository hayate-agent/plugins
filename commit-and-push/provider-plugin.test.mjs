import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProviderPlugin } from './provider-plugin.mjs';
import { createReviewerAdapter } from './reviewer-adapter.mjs';

const script = `let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{let p=require('node:v8').deserialize(Buffer.from(JSON.parse(s).payload,'base64'));process.stdout.write(JSON.stringify({status:'passed',findings:[],reviewedFingerprint:p.fingerprint}))})`;
test('provider plugin registers composed v1 service and guards credential disclosure', async () => {
  const services = new Map();
  const config = { reviewer: { executable: process.execPath, args: ['-e', script] }, credentialMarkers: ['sensitive-marker'],
    authorizeControl: async () => true, authorizePaths: async () => true,
    authorizeEvidence: async () => true, validationCommands: async () => [{ command: 'test', args: [], timeoutMs: 100 }],
    protectedPaths: ['private'] };
  createProviderPlugin(config).activate({ registerService: (name, version, implementation) => services.set(name, { version, implementation }) });
  const { version, implementation: provider } = services.get('commit-and-push-provider');
  assert.equal(version, 1);
  assert.deepEqual(provider.protectedPaths, ['private']);
  assert.equal(await provider.authorizeEvidence({ preparedEvidence: Buffer.from('sensitive-marker') }), false);
  assert.equal(await provider.authorizeEvidence({ preparedEvidence: Buffer.from('safe') }), true);
  const review = createReviewerAdapter((p, signal) => provider.review(p.snapshot, p.target, signal, p.fingerprint, p.commits, p.worktree, p.tree, p.preparedEvidence));
  const receipt = await review({ fingerprint: 'state' }, { commits: [] }, undefined, 'composite', [],
    { staged: Buffer.from(''), unstaged: Buffer.from(''), untracked: [] }, 'tree', Buffer.from('prepared'));
  assert.equal(receipt.reviewedFingerprint, 'composite');
});

test('routes a registered provider review through the PI receipt protocol', async () => {
  const services = new Map();
  const fake = `const fs=require('node:fs');let s='';process.stdin.on('data',x=>s+=x);process.stdin.on('end',()=>{const m=s.match(/write exactly (\\{"token":"[a-f0-9]+","state":"PASS"\\}) to ([^ ]+) only/);if(!m)process.exit(2);fs.writeFileSync(m[2],m[1]);console.log(JSON.stringify({type:'message_end',message:{role:'assistant',stopReason:'stop'}}))})`;
  const dir = await mkdtemp(join(tmpdir(), 'provider-pi-test-'));
  const executable = join(dir, 'fake-pi');
  await writeFile(executable, `#!/usr/bin/env node\n${fake}`, { mode: 0o700 });
  try {
  createProviderPlugin({ piReviewer: { command: executable },
    authorizeControl: async () => true, authorizePaths: async () => true,
    authorizeEvidence: async () => true, validationCommands: async () => [] }).activate({
    registerService: (name, version, implementation) => services.set(name, { version, implementation }),
  });
  const provider = services.get('commit-and-push-provider').implementation;
  const result = await provider.review({ root: process.cwd(), entries: [] }, { commits: [] }, undefined, 'fp', [],
    { staged: Buffer.from('stage'), unstaged: Buffer.alloc(0), untracked: [] }, 'tree', Buffer.from('prepared'));
  assert.equal(result.reviewedFingerprint, 'fp');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('uses PI by default while still requiring disclosure policy', () => {
  assert.throws(() => createProviderPlugin(), /disclosure policy/);
  assert.throws(() => createProviderPlugin({ reviewer: {}, piReviewer: {} }), /one reviewer/);
  assert.throws(() => createProviderPlugin({ reviewer: { executable: process.execPath } }), /disclosure policy/);
});
